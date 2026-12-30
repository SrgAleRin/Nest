# Wiki source

The user guide that ships as the GitHub Wiki of this repository. `Home.md` is the wiki home page; every
other `*.md` here is one wiki page and its file name becomes the page URL.

Every page is bilingual in one file: English first, then a `## Русский` section with the same structure
(see [language-policy.md](../language-policy.md) §2). `Home.ru.md` is kept as the Russian-only variant of
the home page for anyone who wants a whole wiki in Russian; it is not published by default.

`images/` holds the screenshots. They are captured from the running app, not drawn: the Playwright spec
[`apps/desktop/e2e/wiki-shots.spec.ts`](../../apps/desktop/e2e/wiki-shots.spec.ts) builds a demo
repository and drives the real Electron build through the scenarios on the pages. The Database page
is the one exception on the data side: the demo repository has no server behind it, so the spec points
a demo connection at [`apps/desktop/e2e/fakeMysql.ts`](../../apps/desktop/e2e/fakeMysql.ts), a tiny
in-process MySQL that answers the handshake, the sidebar lookups, `Describe` and one paged `SELECT`;
the driver, the cursor and the grid in front of it are the real ones. To refresh them:

```powershell
pnpm build
$env:NEST_WIKI_SHOT_DIR = "docs/wiki/images"
$env:NEST_WIKI_SHOT_ROOT = "D:/nest-demo"   # short path: it appears in the screenshots
pnpm --filter @nest/desktop exec playwright test e2e/wiki-shots.spec.ts
```

The spec skips itself unless both variables are set, so `pnpm test:e2e` never rewrites the images.

## Publishing to the GitHub Wiki

GitHub keeps the wiki in its own repository, `https://github.com/SrgAleRin/Nest.wiki.git`. That
repository exists only after the wiki has one page:

1. Open <https://github.com/SrgAleRin/Nest/wiki/_new> and create any placeholder page (the publish
   script overwrites it).
2. Run the publisher from the repository root:

   ```powershell
   pnpm wiki:publish
   ```

   It clones the wiki repository, replaces its content with this folder (pages and images), commits and
   pushes to `master`.

3. Check <https://github.com/SrgAleRin/Nest/wiki>: `Home` must be the landing page.

The publisher needs Git credentials; on Windows the Credential Manager entry of `gh` works after
`gh auth setup-git`.

## Adding a page

1. Write the page here, English first, `## Русский` second.
2. Add it to the table in `Home.md` (both halves).
3. Reference it from wherever a reader needs it, keep the screenshots current.
4. Publish.
