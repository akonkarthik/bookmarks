"""Bookmark manager backend.

A small Flask API that stores everything in Upstash Redis (REST API) and
protects it with a single password. Vercel picks up the `app` object below.

Data layout in Redis
  bm:folders        hash   folder id -> {"id", "name", "order"}
  bm:f:<folder id>  hash   bookmark id -> {"id", "t": title, "u": url, "a": added}
  bm:seeded         string set once the default folders were created
  bm:rl:<ip>        string failed-login counter (expires after 15 minutes)
"""
import hmac
import html
import json
import os
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from urllib.parse import urlparse

import requests
from flask import Flask, Response, jsonify, request, send_from_directory, session
from werkzeug.exceptions import HTTPException

try:  # Only used for local development (.env file). Harmless on Vercel.
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:
    pass

ON_VERCEL = bool(os.environ.get("VERCEL"))

app = Flask(__name__, static_folder=None)
app.secret_key = os.environ.get("SECRET_KEY") or None
app.config.update(
    SESSION_COOKIE_NAME="bm_session",
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=ON_VERCEL,
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
    MAX_CONTENT_LENGTH=4 * 1024 * 1024,  # Vercel rejects bodies over 4.5 MB anyway
)

DEFAULT_FOLDERS = [
    "Anime", "Mixed", "Home", "Celeb", "Japan", "Famous",
    "Link", "English", "Rap", "Mainstream", "Misc",
]
FOLDERS_KEY = "bm:folders"
SEED_KEY = "bm:seeded"
SAFE_SCHEMES = {"http", "https", "ftp", "mailto"}
MAX_FAILED_LOGINS = 8
LOGIN_WINDOW_SECONDS = 15 * 60


def items_key(folder_id):
    return f"bm:f:{folder_id}"


# --------------------------------------------------------------------------
# Errors
# --------------------------------------------------------------------------
class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status


class RedisError(Exception):
    pass


@app.errorhandler(ApiError)
def on_api_error(exc):
    return jsonify(error=exc.message), exc.status


@app.errorhandler(RedisError)
def on_redis_error(exc):
    app.logger.error("Upstash error: %s", exc)
    return jsonify(
        error=f"Couldn't reach the database ({exc}). "
        "Check the Upstash URL and token in your environment variables."
    ), 502


@app.errorhandler(Exception)
def on_unexpected(exc):
    if isinstance(exc, HTTPException):
        if request.path.startswith("/api/"):
            message = (
                "That file is too large. The limit is 4 MB."
                if exc.code == 413
                else exc.description
            )
            return jsonify(error=message), exc.code
        return exc
    app.logger.exception("Unhandled error")
    return jsonify(error="Something went wrong on the server. Try again."), 500


# --------------------------------------------------------------------------
# Upstash Redis (REST)
# --------------------------------------------------------------------------
_http = requests.Session()


def _redis_url():
    return (
        os.environ.get("UPSTASH_REDIS_REST_URL")
        or os.environ.get("KV_REST_API_URL")
        or ""
    ).rstrip("/")


def _redis_token():
    return (
        os.environ.get("UPSTASH_REDIS_REST_TOKEN")
        or os.environ.get("KV_REST_API_TOKEN")
        or ""
    )


def _post(path, payload, timeout):
    try:
        resp = _http.post(
            _redis_url() + path,
            headers={"Authorization": "Bearer " + _redis_token()},
            json=payload,
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise RedisError("network error: " + exc.__class__.__name__) from None
    try:
        data = resp.json()
    except ValueError:
        raise RedisError(f"unexpected response, HTTP {resp.status_code}") from None
    if isinstance(data, dict) and "error" in data:
        raise RedisError(str(data["error"]))
    if resp.status_code != 200:
        raise RedisError(f"HTTP {resp.status_code}")
    return data


def r_cmd(*args):
    """Run one Redis command and return its result."""
    return _post("", list(args), 15)["result"]


def _chunks(commands, limit=700_000):
    chunk, size = [], 0
    for command in commands:
        length = len(json.dumps(command))
        if chunk and size + length > limit:
            yield chunk
            chunk, size = [], 0
        chunk.append(command)
        size += length
    if chunk:
        yield chunk


def r_pipe(commands):
    """Run many commands in order, splitting into several requests if large."""
    results = []
    for chunk in _chunks(commands):
        data = _post("/pipeline", chunk, 30)
        if not isinstance(data, list) or len(data) != len(chunk):
            raise RedisError("unexpected pipeline response")
        for item in data:
            if isinstance(item, dict) and "error" in item:
                raise RedisError(str(item["error"]))
            results.append(item.get("result") if isinstance(item, dict) else None)
    return results


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------
_seed_checked = False


def ensure_seed():
    """Create the default folders the very first time the app is used."""
    global _seed_checked
    if _seed_checked:
        return
    if not r_cmd("GET", SEED_KEY):
        args = ["HSET", FOLDERS_KEY]
        for index, name in enumerate(DEFAULT_FOLDERS):
            folder_id = "d-" + name.lower()
            args += [folder_id, json.dumps({"id": folder_id, "name": name, "order": index})]
        r_cmd(*args)
        r_cmd("SET", SEED_KEY, "1")
    _seed_checked = True


def load_folders():
    ensure_seed()
    flat = r_cmd("HGETALL", FOLDERS_KEY) or []
    folders = [json.loads(value) for value in flat[1::2]]
    folders.sort(key=lambda f: (f.get("order", 0), f["name"].lower()))
    return folders


def folder_exists(folder_id):
    return bool(r_cmd("HEXISTS", FOLDERS_KEY, folder_id))


def require_folder(folder_id):
    if not folder_exists(folder_id):
        raise ApiError("That folder no longer exists.", 404)


def squash(text, limit):
    return re.sub(r"\s+", " ", str(text or "")).strip()[:limit]


def clean_title(text):
    return squash(text, 300)


def validated_folder_name(raw, folders, exclude_id=None):
    name = squash(raw, 1000)
    if not name:
        raise ApiError("Enter a folder name.")
    if len(name) > 80:
        raise ApiError("Folder names can be up to 80 characters.")
    for folder in folders:
        if folder["id"] != exclude_id and folder["name"].lower() == name.lower():
            raise ApiError(f"A folder named “{folder['name']}” already exists.", 409)
    return name


def normalize_url(raw, assume_https=True):
    """Return a safe URL string, or None if it can't be used as a bookmark."""
    url = str(raw or "").strip()
    if not url or len(url) > 4000 or re.search(r"[\x00-\x1f\x7f]", url):
        return None
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://", url):
        pass  # already has a scheme such as https://
    else:
        # "javascript:", "data:", "place:" and friends look like a scheme; a
        # host with a port ("localhost:3000/x") does not.
        scheme = re.match(r"^([A-Za-z][A-Za-z0-9+.-]*):(?!\d+(?:[/?#]|$))", url)
        if scheme:
            if scheme.group(1).lower() != "mailto":
                return None
        elif assume_https:
            url = "https://" + url
        else:
            return None
    url = url.replace(" ", "%20")
    parsed = urlparse(url)
    scheme = parsed.scheme.lower()
    if scheme not in SAFE_SCHEMES:
        return None
    if scheme != "mailto" and not parsed.netloc:
        return None
    return url


def title_from_url(url):
    host = urlparse(url).netloc or url
    return host.removeprefix("www.")[:300]


def make_record(title, url, added=None):
    return {
        "id": uuid.uuid4().hex[:12],
        "t": title,
        "u": url,
        "a": int(added or time.time()),
    }


def public(folder_id, record):
    return {
        "id": record["id"],
        "folder_id": folder_id,
        "title": record["t"],
        "url": record["u"],
        "added": record.get("a", 0),
    }


def json_body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("The request couldn't be read. Refresh the page and try again.")
    return data


def client_ip():
    forwarded = (
        request.headers.get("X-Vercel-Forwarded-For")
        or request.headers.get("X-Forwarded-For")
        or ""
    )
    return (forwarded.split(",")[0].strip() or request.remote_addr or "unknown")[:64]


def missing_settings():
    missing = []
    if not os.environ.get("SECRET_KEY"):
        missing.append("SECRET_KEY")
    if not os.environ.get("APP_PASSWORD"):
        missing.append("APP_PASSWORD")
    if not _redis_url():
        missing.append("UPSTASH_REDIS_REST_URL")
    if not _redis_token():
        missing.append("UPSTASH_REDIS_REST_TOKEN")
    return missing


# --------------------------------------------------------------------------
# Auth guard
# --------------------------------------------------------------------------
PUBLIC_PATHS = {"/api/session", "/api/login", "/api/cron/keepalive"}


@app.before_request
def guard():
    if not request.path.startswith("/api/"):
        return None
    missing = missing_settings()
    if missing:
        return jsonify(
            error="The server is missing settings: "
            + ", ".join(missing)
            + ". Add them under Environment Variables in Vercel, then redeploy."
        ), 500
    if request.path in PUBLIC_PATHS:
        return None
    if not session.get("auth"):
        return jsonify(error="Sign in to continue."), 401
    return None


@app.after_request
def no_store(response):
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/session")
def get_session():
    return jsonify(authenticated=bool(session.get("auth")))


@app.post("/api/login")
def login():
    key = f"bm:rl:{client_ip()}"
    attempts = r_pipe([["INCR", key], ["EXPIRE", key, LOGIN_WINDOW_SECONDS]])[0]
    if attempts > MAX_FAILED_LOGINS:
        raise ApiError("Too many wrong passwords. Try again in 15 minutes.", 429)
    password = str(json_body().get("password") or "")
    expected = os.environ.get("APP_PASSWORD", "")
    if not hmac.compare_digest(password.encode("utf-8"), expected.encode("utf-8")):
        raise ApiError("That password isn't right.", 401)
    r_cmd("DEL", key)
    session.clear()
    session.permanent = True
    session["auth"] = True
    return jsonify(ok=True)


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify(ok=True)


@app.get("/api/cron/keepalive")
def cron_keepalive():
    """Touched by Vercel Cron so the free Upstash database never sits idle
    long enough to be auto-deactivated. Not part of the login flow."""
    cron_secret = os.environ.get("CRON_SECRET")
    if cron_secret:
        auth_header = request.headers.get("Authorization", "")
        if auth_header != f"Bearer {cron_secret}":
            raise ApiError("Unauthorized.", 401)
    r_cmd("SET", "bm:keepalive", str(int(time.time())))
    return jsonify(ok=True)


# --------------------------------------------------------------------------
# Folders
# --------------------------------------------------------------------------
@app.get("/api/folders")
def list_folders():
    folders = load_folders()
    counts = r_pipe([["HLEN", items_key(f["id"])] for f in folders])
    return jsonify(
        [{"id": f["id"], "name": f["name"], "count": c} for f, c in zip(folders, counts)]
    )


@app.post("/api/folders")
def create_folder():
    folders = load_folders()
    name = validated_folder_name(json_body().get("name"), folders)
    folder_id = uuid.uuid4().hex[:10]
    order = max((f.get("order", 0) for f in folders), default=-1) + 1
    record = {"id": folder_id, "name": name, "order": order}
    r_cmd("HSET", FOLDERS_KEY, folder_id, json.dumps(record))
    return jsonify(id=folder_id, name=name, count=0), 201


@app.put("/api/folders/<folder_id>")
def rename_folder(folder_id):
    folders = load_folders()
    current = next((f for f in folders if f["id"] == folder_id), None)
    if current is None:
        raise ApiError("That folder no longer exists.", 404)
    current["name"] = validated_folder_name(
        json_body().get("name"), folders, exclude_id=folder_id
    )
    r_cmd("HSET", FOLDERS_KEY, folder_id, json.dumps(current))
    return jsonify(id=folder_id, name=current["name"])


@app.delete("/api/folders/<folder_id>")
def delete_folder(folder_id):
    require_folder(folder_id)
    move_to = request.args.get("move_to", "")
    moved = 0
    if move_to:
        if move_to == folder_id:
            raise ApiError("Pick a different folder to move the bookmarks into.")
        require_folder(move_to)
        flat = r_cmd("HGETALL", items_key(folder_id)) or []
        for start in range(0, len(flat), 400):
            r_cmd("HSET", items_key(move_to), *flat[start:start + 400])
        moved = len(flat) // 2
    r_pipe([["DEL", items_key(folder_id)], ["HDEL", FOLDERS_KEY, folder_id]])
    return jsonify(ok=True, moved=moved)


# --------------------------------------------------------------------------
# Bookmarks
# --------------------------------------------------------------------------
@app.get("/api/folders/<folder_id>/bookmarks")
def list_bookmarks(folder_id):
    require_folder(folder_id)
    flat = r_cmd("HGETALL", items_key(folder_id)) or []
    return jsonify([public(folder_id, json.loads(v)) for v in flat[1::2]])


@app.post("/api/folders/<folder_id>/bookmarks")
def add_bookmark(folder_id):
    require_folder(folder_id)
    data = json_body()
    url = normalize_url(data.get("url"))
    if not url:
        raise ApiError("Enter a valid web address, like https://example.com.")
    record = make_record(clean_title(data.get("title")) or title_from_url(url), url)
    r_cmd("HSET", items_key(folder_id), record["id"], json.dumps(record))
    return jsonify(public(folder_id, record)), 201


@app.put("/api/folders/<folder_id>/bookmarks/<bookmark_id>")
def update_bookmark(folder_id, bookmark_id):
    raw = r_cmd("HGET", items_key(folder_id), bookmark_id)
    if raw is None:
        raise ApiError("That bookmark no longer exists.", 404)
    record = json.loads(raw)
    data = json_body()

    if "url" in data:
        url = normalize_url(data["url"])
        if not url:
            raise ApiError("Enter a valid web address, like https://example.com.")
        record["u"] = url
    if "title" in data:
        record["t"] = clean_title(data["title"]) or title_from_url(record["u"])

    target = data.get("folder_id") or folder_id
    if target != folder_id:
        require_folder(target)
        r_pipe([
            ["HSET", items_key(target), bookmark_id, json.dumps(record)],
            ["HDEL", items_key(folder_id), bookmark_id],
        ])
    else:
        r_cmd("HSET", items_key(folder_id), bookmark_id, json.dumps(record))
    return jsonify(public(target, record))


@app.delete("/api/folders/<folder_id>/bookmarks/<bookmark_id>")
def delete_bookmark(folder_id, bookmark_id):
    r_cmd("HDEL", items_key(folder_id), bookmark_id)
    return jsonify(ok=True)


def group_selected(data):
    items = data.get("items")
    if not isinstance(items, list) or not items:
        raise ApiError("Select at least one bookmark.")
    if len(items) > 2000:
        raise ApiError("Select up to 2,000 bookmarks at a time.")
    groups = {}
    for item in items:
        if (
            not isinstance(item, dict)
            or not isinstance(item.get("folder_id"), str)
            or not isinstance(item.get("id"), str)
        ):
            raise ApiError("Some selected bookmarks couldn't be read. Refresh and try again.")
        groups.setdefault(item["folder_id"], []).append(item["id"])
    return {fid: list(dict.fromkeys(ids)) for fid, ids in groups.items()}


@app.post("/api/bookmarks/bulk")
def bulk_bookmarks():
    data = json_body()
    action = data.get("action")
    groups = group_selected(data)

    if action == "delete":
        r_pipe([["HDEL", items_key(fid), *ids] for fid, ids in groups.items()])
        return jsonify(ok=True, count=sum(len(ids) for ids in groups.values()))

    if action == "move":
        target = data.get("to")
        if not isinstance(target, str) or not target:
            raise ApiError("Choose a folder to move the bookmarks into.")
        require_folder(target)
        sources = [(fid, ids) for fid, ids in groups.items() if fid != target]
        fetched = r_pipe([["HMGET", items_key(fid), *ids] for fid, ids in sources])
        commands, moved = [], 0
        for (fid, ids), values in zip(sources, fetched):
            found = [(bid, value) for bid, value in zip(ids, values) if value]
            if not found:
                continue
            flat = [part for pair in found for part in pair]
            for start in range(0, len(flat), 400):
                commands.append(["HSET", items_key(target), *flat[start:start + 400]])
            commands.append(["HDEL", items_key(fid), *[bid for bid, _ in found]])
            moved += len(found)
        r_pipe(commands)
        return jsonify(ok=True, count=moved)

    raise ApiError("Unknown action.")


@app.get("/api/search")
def search():
    query = (request.args.get("q") or "").strip().lower()
    if len(query) < 2:
        return jsonify(results=[], total=0)
    terms = query.split()
    folders = load_folders()
    datas = r_pipe([["HGETALL", items_key(f["id"])] for f in folders])
    results = []
    for folder, flat in zip(folders, datas):
        for value in (flat or [])[1::2]:
            record = json.loads(value)
            haystack = (record["t"] + " " + record["u"]).lower()
            if all(term in haystack for term in terms):
                item = public(folder["id"], record)
                item["folder_name"] = folder["name"]
                results.append(item)
    results.sort(key=lambda b: b["added"], reverse=True)
    return jsonify(results=results[:300], total=len(results))


# --------------------------------------------------------------------------
# Import (browser bookmark HTML)
# --------------------------------------------------------------------------
ROOT_FOLDER_NAMES = {
    "bookmarks", "bookmarks bar", "bookmarks toolbar", "bookmarks menu",
    "other bookmarks", "other favorites", "favorites", "favorites bar",
    "favourites bar", "mobile bookmarks", "mobile favorites",
}


def parse_added(value):
    try:
        number = int(value)
    except (TypeError, ValueError):
        return int(time.time())
    if number > 10**14:
        number //= 10**6
    elif number > 10**11:
        number //= 1000
    if number <= 0 or number > time.time() + 365 * 86400:
        return int(time.time())
    return number


class NetscapeParser(HTMLParser):
    """Reads the Netscape bookmark format every browser exports."""

    def __init__(self, nested="leaf"):
        super().__init__(convert_charrefs=True)
        self.nested = nested
        self.stack = []
        self.pending_folder = None
        self.capturing = None
        self.buffer = []
        self.link = {}
        self.items = []  # (folder name or None, title, url, added)
        self.invalid = 0

    def _folder(self):
        names = [n for n in self.stack if n and n.lower() not in ROOT_FOLDER_NAMES]
        if not names:
            return None
        return names[-1] if self.nested == "leaf" else " / ".join(names)

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag == "h3":
            self.capturing, self.buffer = "h3", []
        elif tag == "a":
            self.capturing, self.buffer = "a", []
            self.link = {(k or "").lower(): v for k, v in attrs}
        elif tag == "dl":
            self.stack.append(self.pending_folder)
            self.pending_folder = None

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag == "h3" and self.capturing == "h3":
            self.pending_folder = squash("".join(self.buffer), 1000) or None
            self.capturing = None
        elif tag == "a" and self.capturing == "a":
            self._finish_link()
            self.capturing = None
        elif tag == "dl" and self.stack:
            self.stack.pop()

    def handle_data(self, data):
        if self.capturing:
            self.buffer.append(data)

    def _finish_link(self):
        url = normalize_url(self.link.get("href"), assume_https=False)
        if not url:
            self.invalid += 1
            return
        title = clean_title("".join(self.buffer)) or title_from_url(url)
        self.items.append((self._folder(), title, url, parse_added(self.link.get("add_date"))))


def store_imported(items):
    folders = load_folders()
    by_name = {f["name"].lower(): f for f in folders}
    order = max((f.get("order", 0) for f in folders), default=-1) + 1

    grouped = {}
    for folder_name, title, url, added in items:
        name = squash(folder_name, 80) or "Imported"
        grouped.setdefault(name.lower(), (name, []))[1].append((title, url, added))

    commands, created, existing_keys = [], 0, []
    for key, (name, _) in grouped.items():
        if key in by_name:
            existing_keys.append(key)
            continue
        folder_id = uuid.uuid4().hex[:10]
        record = {"id": folder_id, "name": name, "order": order}
        order += 1
        by_name[key] = record
        created += 1
        commands.append(["HSET", FOLDERS_KEY, folder_id, json.dumps(record)])

    known_urls = {}
    if existing_keys:
        datas = r_pipe([["HGETALL", items_key(by_name[k]["id"])] for k in existing_keys])
        for key, flat in zip(existing_keys, datas):
            known_urls[key] = {json.loads(v)["u"] for v in (flat or [])[1::2]}

    added_total = duplicates = 0
    summary = []
    for key, (name, entries) in grouped.items():
        folder = by_name[key]
        seen = known_urls.get(key, set())
        flat, count = [], 0
        for title, url, added in entries:
            if url in seen:
                duplicates += 1
                continue
            seen.add(url)
            record = make_record(title, url, added)
            flat += [record["id"], json.dumps(record)]
            count += 1
        for start in range(0, len(flat), 400):
            commands.append(["HSET", items_key(folder["id"]), *flat[start:start + 400]])
        added_total += count
        summary.append({"name": folder["name"], "added": count})

    r_pipe(commands)
    return {
        "added": added_total,
        "duplicates": duplicates,
        "folders_created": created,
        "folders": summary,
    }


@app.post("/api/import")
def import_bookmarks():
    raw = request.get_data()
    if not raw:
        raise ApiError("Choose a bookmarks HTML file to import.")
    text = raw.decode("utf-8", errors="replace")
    if "<a" not in text.lower():
        raise ApiError("That file doesn't look like a browser bookmarks export.")
    nested = request.args.get("nested", "leaf")
    parser = NetscapeParser("path" if nested == "path" else "leaf")
    parser.feed(text)
    parser.close()
    if not parser.items:
        raise ApiError("No web bookmarks were found in that file.")
    result = store_imported(parser.items)
    result["skipped_unsupported"] = parser.invalid
    return jsonify(result)


# --------------------------------------------------------------------------
# Export (browser bookmark HTML)
# --------------------------------------------------------------------------
def build_export():
    folders = load_folders()
    datas = r_pipe([["HGETALL", items_key(f["id"])] for f in folders])
    now = int(time.time())
    esc = lambda value: html.escape(str(value), quote=True)  # noqa: E731
    lines = [
        "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
        "<!-- This is an automatically generated file.",
        "     It will be read and overwritten.",
        "     DO NOT EDIT! -->",
        '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
        "<TITLE>Bookmarks</TITLE>",
        "<H1>Bookmarks</H1>",
        "<DL><p>",
    ]
    for folder, flat in zip(folders, datas):
        records = sorted(
            (json.loads(v) for v in (flat or [])[1::2]),
            key=lambda r: (r.get("a", 0), r["t"].lower()),
        )
        lines.append(
            f'    <DT><H3 ADD_DATE="{now}" LAST_MODIFIED="{now}">{esc(folder["name"])}</H3>'
        )
        lines.append("    <DL><p>")
        for record in records:
            lines.append(
                f'        <DT><A HREF="{esc(record["u"])}" ADD_DATE="{record.get("a", now)}">'
                f'{esc(record["t"])}</A>'
            )
        lines.append("    </DL><p>")
    lines.append("</DL><p>")
    return "\n".join(lines) + "\n"


@app.get("/api/export")
def export_bookmarks():
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    return Response(
        build_export(),
        mimetype="text/html",
        headers={"Content-Disposition": f'attachment; filename="bookmarks-{stamp}.html"'},
    )


# --------------------------------------------------------------------------
# Local development only: Vercel serves public/ from its CDN.
# --------------------------------------------------------------------------
if not ON_VERCEL:
    PUBLIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public")

    @app.get("/")
    def local_index():
        return send_from_directory(PUBLIC_DIR, "index.html")

    @app.get("/<path:filename>")
    def local_static(filename):
        return send_from_directory(PUBLIC_DIR, filename)


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=3000, debug=True)
