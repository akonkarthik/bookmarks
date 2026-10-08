# Bookmarks

A private bookmark manager. Folders, search, drag-and-drop, and import/export of browser bookmark files, behind a password.

- **Frontend:** HTML, CSS and JavaScript (`public/`)
- **Backend:** Python and Flask (`app.py`)
- **Database:** Upstash Redis, over its REST API
- **Hosting:** Vercel, deployed from this GitHub repository

```
app.py            Flask API: login, folders, bookmarks, search, import, export
requirements.txt  Python packages
vercel.json       Function timeout and security headers
public/           index.html, style.css, app.js, favicon.svg (served by Vercel's CDN)
.env.example      The four settings the app needs
```

## What it does

- Starts with these folders: Anime, Mixed, Home, Celeb, Japan, Famous, Link, English, Rap, Mainstream, Misc.
- Add, edit, open, move and delete bookmarks. **Rename** changes only the name; the saved web address is never touched.
- Create, rename and delete folders. Deleting a folder lets you move its bookmarks elsewhere first.
- Select many bookmarks to move or delete them together, or drag them onto a folder in the sidebar.
- Search every folder by name or web address.
- **Import** the HTML file exported by Chrome, Edge, Firefox or Safari. Folders are matched by name (case-insensitive), links already in the same folder are skipped, and `javascript:` and other unsupported links are ignored.
- **Export** everything as a standard bookmarks HTML file that any browser can import.

---

## Setup, step by step

You need three free accounts: GitHub, Upstash and Vercel. Do them in this order.

### 1. Upstash (the database)

1. Sign up at [upstash.com](https://upstash.com) and open the console.
2. Go to **Redis** and choose **Create Database**.
3. Name it `bookmarks`. For the primary region, pick one close to where your Vercel functions run (Vercel's default is Washington, D.C.; you can change it later under your Vercel project's **Settings → Functions**). Choose the **Free** plan and create it.
4. On the database page, find the **REST API** section and copy two values:
   - `UPSTASH_REDIS_REST_URL` (starts with `https://`)
   - `UPSTASH_REDIS_REST_TOKEN` (use the normal token, not the read-only one)

Keep this tab open; you need both values in step 3.

The free plan includes 500K commands a month and 256 MB of storage, which is far more than a personal bookmark list uses.

### 2. GitHub (the code)

1. Create a new repository at [github.com/new](https://github.com/new). Choose **Private**. Leave "Add a README" unticked.
2. Put the project files in it. Pick one way:

   **A. In the browser:** open the new repo, choose **uploading an existing file**, and drag in the *contents* of this folder (`app.py`, `requirements.txt`, `vercel.json`, `.gitignore`, `.env.example`, `README.md` and the `public` folder). Commit the upload.

   **B. With git:** run these in this folder, using your own repo address.

   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin https://github.com/YOUR-NAME/YOUR-REPO.git
   git push -u origin main
   ```

Never upload a file named `.env`. The `.gitignore` already blocks it.

### 3. Vercel (the website)

1. Sign up at [vercel.com](https://vercel.com) with your GitHub account.
2. Choose **Add New → Project**, find your repository, and click **Import**. Allow Vercel access to the repository if it asks.
3. Leave **Root Directory** empty and leave the build settings alone. Vercel finds the Flask app in `app.py` by itself.
4. Open **Environment Variables** and add these four:

   | Name | Value |
   | --- | --- |
   | `APP_PASSWORD` | The password you want to sign in with |
   | `SECRET_KEY` | A long random string. Make one with `python -c "import secrets; print(secrets.token_hex(32))"` |
   | `UPSTASH_REDIS_REST_URL` | The URL from Upstash |
   | `UPSTASH_REDIS_REST_TOKEN` | The token from Upstash |

5. Click **Deploy**. When it finishes, open the address Vercel shows, sign in with `APP_PASSWORD`, and the default folders are there.

From now on, every `git push` to `main` redeploys the site automatically.

If you add or change an environment variable later, open the project's **Deployments** page and redeploy so the change applies.

---

## Using it

**Import from your browser**

1. Export a bookmarks file first.
   - Chrome or Edge: open the bookmark manager (`Ctrl+Shift+O`), open its `⋮` menu, choose **Export bookmarks**.
   - Firefox: `Ctrl+Shift+O`, then **Import and Backup → Export Bookmarks to HTML**.
   - Safari: **File → Export → Bookmarks**.
2. On the site, open the `⋯` menu at the top right and choose **Import bookmarks**.

Imported links that sit outside any folder go into a folder called **Imported**, so you can sort them afterwards. Folders inside folders are flattened: you choose between the innermost name (Rap) or the full path (Music / Rap).

**Export back to your browser**

Open the `⋯` menu and choose **Export bookmarks**. In the browser, import that file from the same bookmark manager menu.

Export regularly. It is your backup.

## Run it on your computer (optional)

```bash
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env             # then fill in the four values
python app.py                    # opens on http://127.0.0.1:3000
```

## Security notes

- Every data route requires a signed, HttpOnly login cookie. Only the empty page shell is public.
- After 8 wrong passwords from one address, that address is locked out for 15 minutes.
- Changing `SECRET_KEY` signs everyone out. Changing `APP_PASSWORD` takes effect on the next deployment.
- Links open with `noopener noreferrer`. Only `http`, `https`, `ftp` and `mailto` links can be saved.

## Troubleshooting

| You see | Fix |
| --- | --- |
| "The server is missing settings…" | One of the four environment variables is missing. Add it in Vercel and redeploy. |
| "Couldn't reach the database…" | Re-copy the Upstash URL and token. The URL must start with `https://`. |
| Import says the file is too large | The limit is 4 MB. Split the export and import the parts one at a time. |
| Login works, then you are signed out | `SECRET_KEY` changed or is different between deployments. Set one fixed value. |

## Limits worth knowing

- Searching reads every folder, so it is the heaviest action. It returns the newest 300 matches.
- Import files up to 4 MB work, which is roughly 15,000 bookmarks.
