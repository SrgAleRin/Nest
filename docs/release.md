# Releasing Nest for Windows

A practical runbook: build the NSIS installer, verify the install, publish the generic feed and enable
auto-update.

## 1. Requirements

- Windows 10/11 x64;
- Node.js 24 and pnpm 12.18;
- git on `PATH`;
- Visual Studio is **not** needed: `node-pty` installs from prebuilds, and the config has
  `npmRebuild: false`.

## 2. Build

```powershell
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm check:language
pnpm dist
```

`pnpm dist` runs `electron-vite build`, then `electron-builder` (NSIS x64) and generates `latest.yml`.
The result is in `apps/desktop/release`:

```text
Nest-Setup-<version>.exe
Nest-Setup-<version>.exe.blockmap
latest.yml
win-unpacked/
```

The version comes from `apps/desktop/package.json`. Bump it before a release (to `0.1.1`, for example)
and commit the bump.

If `electron-builder` fails with `EBUSY` on `release\win-unpacked.tmp`, another process holds the
directory (antivirus, an indexer, a file watcher, an open terminal). Close it or restart the process
that holds it; to get around a stale lock, build into a fresh output:
`electron-builder --config.directories.output=%TEMP%\nest-dist-<timestamp>`, then
`node scripts/make-latest-yml.mjs` for that directory.

## 3. CI release (GitHub Actions)

The repository has two workflows:

- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) — on every push to `main` and on a pull
  request: install, typecheck, lint, unit/integration, build and e2e. When e2e fails, `test-results` with
  traces is uploaded as an artifact;
- [`.github/workflows/release.yml`](../.github/workflows/release.yml) — on a `v*` tag or a manual run with
  a tag: version check, typecheck, lint, unit/integration, `pnpm dist`, artifact verification, the
  packaged smoke test and a draft GitHub Release with `Nest-Setup-<version>.exe`, the `.blockmap` and
  `latest.yml`. The full e2e stays blocking in `ci` on `main`; the release does not duplicate it, so that
  the build is not longer and does not depend on UI test timing.

### What is needed once

- a repository on GitHub and an `origin` remote; Actions enabled (by default);
- the workflow listens on the `main` branch;
- optionally: branch protection on `main` with the `windows` job from `ci` required, and tag protection
  for `v*` so that only the owner can push a release tag;
- a **public repository** if the feed is to live on GitHub Releases: assets of a private release are
  served only with a token, which an installed Nest does not have. For a private repository, build the
  artifacts in CI and upload the three files to your own HTTPS host.

### Publishing a version

1. Bump `version` in `apps/desktop/package.json` (and in the root `package.json` for consistency).
   Add [bilingual release notes](releases/README.md) for the tag, commit and push `main`. Wait for a
   green `ci`.
2. Tag exactly that version and push the tag:

   ```powershell
   git tag v0.1.1
   git push origin v0.1.1
   ```

   `release.yml` fails if the tag does not match the version: that is the guard against publishing a
   `latest.yml` with someone else's number.

3. Wait for the `release` job. The installer, the `.blockmap` and `latest.yml` appear in the artifacts and
   in a **draft** Release.
4. Open the draft, check the assets and press **Publish release**. While a release is a draft,
   `releases/latest/download` points at the previous version — the update does not go out early.
5. The feed URL is already built into the app: `https://github.com/SrgAleRin/Nest/releases/latest/download/`.
   A different address can be set in **Settings → Updates**; `NEST_UPDATE_URL` overrides that too. For
   private hosting use your own HTTPS directory with the same three files.

A manual run of `release.yml` (`workflow_dispatch`) produces the same release, but the tag has to be
given in the `tag` input (for example `v0.1.3`): the workflow checks out `refs/tags/<tag>`, not `main`,
so a rerun after a failure builds exactly the tagged commit. Publishing without a tag is impossible —
otherwise `latest.yml` would describe code that is not tagged.

If a tag is pushed but the run fails on tests and the fix arrives later, move the tag to the fixed commit
(`git tag -f v0.1.3 <sha>`, `git push -f origin v0.1.3`) and run the workflow manually with that tag.
Rerunning a failed run is pointless: it checks out the old commit.

## 4. Verifying the installer

A silent install into a separate directory (per-user, no admin):

```powershell
$installer = "$PWD\apps\desktop\release\Nest-Setup-0.1.1.exe"
$dir = "$env:TEMP\nest-install-check"
Start-Process $installer -ArgumentList '/S', "/D=$dir" -Wait
```

Run the smoke test against the installed copy:

```powershell
$env:NEST_E2E_EXE = "$dir\Nest.exe"
pnpm --filter @nest/desktop exec playwright test e2e/packaged.spec.ts
```

Uninstall:

```powershell
Start-Process "$dir\Uninstall Nest.exe" -ArgumentList '/S' -Wait
```

The installer creates Start menu and desktop shortcuts, `Uninstall Nest.exe` and an entry in Apps. User
data (`%APPDATA%\Nest`) is preserved on uninstall.

Verified on this machine: a silent install, launching the installed copy (PTY and database), Start menu
and desktop shortcuts, removal of the install directory and the shortcuts, and `e2e/updates.spec.ts`
against a local feed. A clean Windows without Node.js has not been run yet.

## 5. Updates

### Feed

The app uses the `electron-updater` generic feed: a static directory with `latest.yml` and the installer.
The minimal layout:

```text
https://updates.example.com/nest/
  latest.yml
  Nest-Setup-0.1.0.exe
  Nest-Setup-0.1.0.exe.blockmap
```

`latest.yml` is produced by `pnpm dist`; it holds the version, the installer name, the sha512 and the
size. The `.blockmap` is needed for differential downloads. Old installers can be kept for rollbacks, but
`latest.yml` always points at the current one.

The built-in feed is `https://github.com/SrgAleRin/Nest/releases/latest/download/`. An empty
**Settings → Updates → Update feed** field means exactly that: checks go to the built-in address until
another one is saved. `NEST_UPDATE_URL` overrides both the setting and the built-in address — handy for a
local check. **Settings → Updates → Check for updates automatically** is on by default; switching it off
stops checks entirely (the status becomes `disabled`), cancels the current check/download and drops an
already downloaded installer. After a URL is saved or the switch is turned on, a check starts
immediately; after that, 20 seconds after start and every 6 hours.

A public feed must be **HTTPS**: an update executes code, so HTTP is allowed only for
`localhost`/`127.0.0.1` during a local check.

The status, the current check/download and the downloaded installer are bound to the URL that produced
them. If another feed URL is saved or the check switch is turned off, the download from the previous
address is cancelled (or its events are ignored), the old installer is no longer offered for install, and
a check of the new address starts immediately. The **Install and restart** button only works with the
installer of the current feed; installing on app exit does not happen.

After **Install and restart** a full-window indicator says that the update is being installed while the
old process quits. The installer then shows its own progress page with the real percentage; the wizard
pages are skipped for an update (see `apps/desktop/build/installer.nsh`), so it needs no clicks and
exits by itself after relaunching Nest.

### Checking an update locally

1. Build version `0.1.1` and install it.
2. Serve the directory with `latest.yml` statically, for example
   `npx serve apps/desktop/release` (or any HTTP server).
3. Launch the installed Nest with `NEST_UPDATE_URL=http://127.0.0.1:3000/`.
4. Open Settings → Updates → **Check now**. For the same version the status is `Nest is up to date.`
5. For a real update, build `0.1.1`, put its files into the feed directory and check: `Version 0.1.1
   found` → download → **Install and restart**.

`e2e/updates.spec.ts` verifies this path automatically on the packaged app and a local feed:

```powershell
$env:NEST_E2E_EXE = "$env:TEMP\nest-install-check\Nest.exe"
$env:NEST_UPDATE_FEED_DIR = "$PWD\apps\desktop\release"
pnpm --filter @nest/desktop exec playwright test e2e/updates.spec.ts
```

Without `release/win-unpacked` the spec is skipped.

### Limitations

- installing an update ends the PTY sessions: `quitAndInstall` restarts Nest;
- the progress page belongs to the NSIS installer, not to Nest: while the old process is still closing
  the app shows an indeterminate indicator, then the installer window takes over with the real
  percentage;
- an install whose release of sessions, database and watches does not finish in time is refused: the
  artifact stays ready and the message asks for a restart of Nest, because the installer must never
  start while the app still has something to close;
- auto-update does not work in a dev build (`app.isPackaged === false`); `NEST_DISABLE_UPDATES=1` forces
  it off.

## 6. Clean Windows

A checklist for a machine without Node.js and dev tools:

- [ ] install `Nest-Setup-<version>.exe` (not silently, to check the wizard and the directory);
- [ ] launch: the window opens, no `node-pty`/`node:sqlite` errors;
- [ ] add a git repository, open the main checkout, launch a harness;
- [ ] close the window — Nest stays in the tray, the session is alive; Quit ends it;
- [ ] restart Nest — the project and the session are there;
- [ ] install the previous version, publish the new one to the feed, check the update and
      **Install and restart**;
- [ ] uninstall the app, make sure the shortcuts and the install directory are gone;
- [ ] check `%APPDATA%\Nest\nest.db` after the uninstall (the data must survive).

The item stays open in the roadmap until the checklist has been walked on a separate machine.
