# Porch Radar: notes for Claude

A live dashboard of the planes flying over your house, shipped as a Windows app. `PRODUCT.md` says what it is for and who uses it. `README.md` has the features and data sources.

## Layout
- `server.js`: the whole back end. No npm dependencies; keep it that way.
- `index.html`: the whole front end, in one file.
- `lib/`: Leaflet, unchanged, so the page opens with no internet. A new file there also goes in `LIB` in `server.js` and in `sea-config.json`.
- `tray/Tray.cs`: the Windows tray icon. `installer/`: the Inno Setup installer.

## Run and check
- `node server.js`, then open `http://localhost:8090`.
- `node test/smoke.js` before pushing a code change. Its browser checks look for Edge or Chrome on Windows; elsewhere set `BROWSER_EXE` to a Chromium.
- `test/overhead.js` (run by the smoke test) flies pretend planes over a pretend receiver. `checks.yml` runs everything on Windows after each push to main, without releasing.
- Every input, select, textarea and button needs a tooltip or title, or the release checks fail.

## Git and releases
- Commit straight to `main`: no branches, no pull requests. Pull first.
- **Pushing a change to `version.json` publishes a release, and installed apps update themselves to it.** Leave that file alone unless you mean to release.
- Build numbers go by day: the first release of a day adds 1 to `build` and sets `patch` to 0; later ones that day add 1 to `patch`. Set `date` to today. The commit message, `Build 82: what changed`, becomes the release note.

## Rules
- This repo is public. Never commit keys, passwords, home addresses, or details of private servers and networks.
- User settings and keys belong only in each install's `settings.json`, which git ignores.
- When the app contacts a new service or sends something new, update `PRIVACY.md` and the README's credits and privacy sections.
- Write app text in friendly, plain words.
