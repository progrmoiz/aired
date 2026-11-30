# Folders, images and app builds

A single page is one HTML file: everything it needs has to be inside it, or at a full `https://` URL. A folder or `.zip` is published as a multi-file site: every file under one link.

## Publishing a folder or zip (multi-file sites)

```bash
npx aired ./my-project/          # every file in the folder
npx aired site.zip               # a zipped site
aired update <id> ./my-project/  # replace every file at once
aired watch ./my-project/        # update on every save
```

- The folder (or zip) needs an `index.html` at its top; a zip of one folder works too. `https://aired.sh/p/<id>/` opens it, and `https://aired.sh/p/<id>/assets/app.css` serves that file. Other pages work (`about.html`, or `about` without `.html`; `docs/` opens `docs/index.html`).
- Link files with relative paths (`assets/app.css`, `../img/logo.png`). Root paths in HTML and CSS (`/assets/app.css`) that point at the site's own files are made relative when it's published. JavaScript isn't rewritten: build with a relative base (Vite: `base: './'`) if code builds URLs.
- Left out: hidden files and folders (`.git`, `.env`), the node_modules folder, symlinks, what git ignores (every `.gitignore` from the repository root down, and `.git/info/exclude`), and files that look like secrets or project config: keys and certificates (`.pem`, `.key`), names with secret, credential or password in them, service-account JSON, `package.json` and lockfiles, database dumps (`.sql`, `.sqlite`), and source maps unless you add `--include-maps`. A folder git ignores as a whole (a build output like `dist/`) goes up as it is. In a terminal, a folder that isn't a build output lists its files and asks first; without one (agents, CI, `aired update`), such a folder is refused when it has files nothing in index.html links to, unless you pass `--yes`. The files uploaded are always listed (`uploaded` in `--json`). Programs and server code (`.exe`, `.sh`, `.php`, …) refuse the upload; other types that aren't static web files are left out and listed.
- Limits: Free 20 files and 5 MB, Pro 500 files and 50 MB (25 MB a file). A page in the site still has the page limit (2 MB Free, 10 MB Pro).
- PIN, view limit, expiry, only-these-people, opens and recipient links work on the whole site. Updating replaces every file at once; history keeps the previous `index.html`, not the previous files.
- `--bundle` puts the folder's CSS, JS and images inside one page instead (the old behaviour): images become base64 and the page limit applies.
- Over MCP, `publish_site` takes `files` (path → text, or `{ "base64": "…" }`); `id` (and `update_token`) replaces them. The local server's `publish_html` still takes a folder as `file_path` and inlines it.

## Markdown images

`aired notes.md` puts local images (`![](./chart.png)`, up to 1 MB each) into the page. Over MCP, use full `https://` image URLs or `data:` URLs instead.

## Vite, React and other app builds

`npx aired ./my-app --build` runs the project's build and publishes the output folder as a site, every file included, so code splitting and several HTML pages work (see `references/cli.md`). Root paths in the HTML and CSS are fixed for you; for lazy-loaded routes build with `base: './'` (Vite) or `homepage: "."` (Create React App) so the code asks for its chunks relative to the page. Use hash routing: the site lives at `/p/<id>/`, not `/`. Run `aired check <id>` after.

With `--bundle` the build goes inside one page instead, and the CLI warns about code loaded later with `import()` or more than one HTML page, which can't be inlined. For one file:

1. Build one file with `vite-plugin-singlefile`, with `build.assetsInlineLimit` set high, into `dist-single/`.
2. Switch any router to hash routing: the page lives at `/p/<id>`, not `/`.
3. Import large `public/` files from code so they get inlined.
4. Publish `dist-single/index.html`, then run `aired check <id>`.

Toolcraft apps also need their lazy `import("./app-bootstrap")` made static. Full recipe: https://aired.sh/share-vite-app

## Scripts, fonts and charts from a CDN

They load: the page's content policy allows any `https://` source. Pin a version in the URL so the page doesn't change under you, and run `aired check` to catch a blocked or missing file.
