# Development

Start with [getting started](getting-started.md) to configure PostgreSQL, secrets and the initial account. Read the [UI guidelines](dev-guidelines-ui.md) and [backend guidelines](dev-guidelines-backend.md) before changing code. Follow the closest existing implementation and shared utilities.

## Workspace

| Path                        | Role                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| `apps/web`                  | Next.js App Router, TanStack Query and library UI.                         |
| `apps/server`               | Hono API, Drizzle/PostgreSQL, provider adapters and persistent job worker. |
| `packages/schemas`          | Zod request/response contracts and shared helpers.                         |
| `packages/media-plugin-sdk` | Local provider plugin contracts.                                           |
| `packages/ui`               | Shared components and styles.                                              |

`corepack pnpm dev` runs the apps and shared build watchers. To run a single app, use `corepack pnpm --filter web dev` or `corepack pnpm --filter @repo/server dev:server`. The root environment is loaded automatically. Restart after environment/plugin changes.

## Worktrees

Set a new Git worktree up from inside it:

```sh
corepack pnpm worktree:setup
```

It needs Node 22 or later and is safe to run again. It:

1. Finds the main checkout through `git rev-parse --git-common-dir` and refuses to run in the main checkout itself.
2. Links the main checkout's ignored working files into the worktree, so there is one shared copy of each: `.cloudflare`, `.local-plugins`, `.neon` and `.claude/launch.json` (the list is `sharedPaths` in the script). It skips a path the main checkout does not have and never replaces a file or folder the worktree already has. It then checks that Git ignores each link: an ignore pattern ending in `/` matches a folder but not a link to one. Data, backups, legacy inputs, `.playwright-mcp` and per-chat or per-worker state are not linked.
3. Installs dependencies from the shared pnpm store (`pnpm install --frozen-lockfile --prefer-offline`).
4. Builds `@repo/schemas`, `@repo/media-plugin-sdk` and the `@repo/server` types, which the typechecks need.
5. Makes the main checkout's `.env` and `.env.local` visible to the workspace env loader. A worktree under `.claude/worktrees/` needs nothing, because the loader walks up to the main checkout. Elsewhere, such as Codex worktrees, the command links each file to the main checkout's, so they cannot drift. It never writes an env file of its own and never prints a setting. `packages/local-worker/.env` is not linked, so a worktree cannot start the local worker against the real library by accident.
6. Checks that the local PostgreSQL server named in the settings answers. If it does not, the command says how to start it, for example the `docker start` command for the container that publishes the port. It never starts or changes a container or database itself.
7. Prints what it did and what is still missing, and exits non-zero if the worktree is not ready.

A worktree must not get its own `.env.local`. The loader finds it first, and it replaces the main checkout's file instead of merging with it. Because it is loaded with override, a test suite or migration then reaches whatever database it names, or fails to find one. For a separate database, use `corepack pnpm preview`, which passes its own settings file through `MEDIA_MANAGER_ENV_FILE` and writes nothing in the checkout. The set-up command reports a worktree `.env.local` as missing work and does not remove it. Where it has linked `.env.local`, a tool that writes to that path writes to the main checkout's file.

In a new Claude Code session, the committed `.claude/settings.json` adds a note to the session when `apps/server/node_modules` is missing, so the agent runs the command first. `.worktreeinclude` is not used because it copies files. A `WorktreeCreate` hook is not used because it replaces how Claude Code creates worktrees. Codex has no committed hook for this, so run the command by hand there.

## Checks

```sh
corepack pnpm --filter @repo/schemas build
corepack pnpm --filter @repo/media-plugin-sdk build
corepack pnpm --filter @repo/server build:types
corepack pnpm --filter @repo/server typecheck
corepack pnpm --filter web typecheck
corepack pnpm --filter @repo/schemas test:unit
corepack pnpm --filter @repo/server test:unit
apps/server/node_modules/.bin/tsx --tsconfig apps/web/tsconfig.test.json --test apps/web/components/*.test.ts apps/web/components/*.test.tsx apps/web/hooks/*.test.ts apps/web/hooks/*.test.tsx apps/web/utils/*.test.ts
corepack pnpm --filter @repo/server test:integration
corepack pnpm --filter @repo/ui check:design
```

Integration tests create and drop uniquely named temporary databases on the configured PostgreSQL server. The test database role needs `CREATEDB`. Provider requests are mocked and outbound fetches are blocked. CI runs five integration shards concurrently, each with its own disposable PostgreSQL service. The `checks` job succeeds only after every integration shard and the unit tests and typechecks pass.

`check:design` runs the design-system checks, which the unit tests and typechecks job runs first. They read the source only, need no build and take under a second:

- **Style check** (`packages/ui/scripts/check-styles.mjs`, or `check:styles`). Outside the design system (`packages/ui/src/design-system`, `components/ds`, `components/ui`, `lib` and `docs/design-system`) it fails on a literal colour, font family, shadow or corner radius, and on a literal size equal to a `--ds-*` token of its kind: a type size in a font size, a space step in a margin, padding, gap or offset, a control, row or layout size in a width or height, a leading in a line height. It reads page stylesheets, CSS modules, inline `style={{…}}` objects, class names (Tailwind colour, radius, shadow, font and spacing classes) and colour strings in components. It also fails on a style file outside `packages/ui/src/design-system` and `packages/ui/src/styles`.
- **Table audit** (`packages/ui/scripts/audit-tables.mjs`, or `audit:tables`). It lists every table the app renders and fails on one that does not use the shared table: `<Table>` from `@repo/ui/components/ui/table`, or `<table className="ds-table">` with that file's `TableHead` and `TableCell`, as the Jobs table does. It also fails on a `<th>`, a `<td>` with content, a `role="table"` or `"grid"` element, and a table without set column widths: one that neither spreads `layout.table` from `useTableWidths` or `useTableColumns` nor sets `data-layout="fixed"` with its own column widths.

Findings that existed when the checks began are allowed by `packages/ui/scripts/style-baseline.json` and `table-baseline.json`, keyed by file and the offending code rather than by line. A check fails only on findings beyond its baseline. Do not add to a baseline to pass a check: use a token or a shared component, or take a new visual element through the approval process in [AGENTS.md](../AGENTS.md#interface). After fixing baselined code, shrink the baseline with `corepack pnpm --filter @repo/ui check:styles --update` or `audit:tables --update`, and check that the diff only removes entries. `check:styles --report` gives the counts by file.

Build the self-hosted Node application with `corepack pnpm build`. The web build writes `apps/web/.next`; stop the development web process before building in the same checkout, or use another checkout. Server runtime uses `corepack pnpm --filter @repo/server start`; the web uses `corepack pnpm --filter web start --port 3000`. See the [hosting notes](getting-started.md#hosting-beyond-your-computer) for origins, TLS and process limits.

Run the configured Prettier formatter on changed files as the final edit step. Do not commit environment files, database dumps, generated output, library data or local provider packages. Reproduce bugs, run relevant tests, review the diff and avoid unrelated refactors.

## Preview for interface checks

```sh
corepack pnpm --filter @repo/schemas build
corepack pnpm --filter @repo/media-plugin-sdk build
corepack pnpm preview
```

`corepack pnpm preview` starts the app on a disposable database filled with the synthetic preview library (`apps/server/scripts/preview/seed.ts`): albums, tracks, artists, films, playlists, scrobbles, subscriptions and jobs with saved provider results. It needs only the local PostgreSQL server from your settings and refuses any other host.

- It creates a database named `media_preview_run_<id>`, writes its own settings file outside the checkout and passes it to every preview process through `MEDIA_MANAGER_ENV_FILE`, which the workspace env loader uses in place of `.env` and `.env.local`. Those files are read only for the PostgreSQL connection and are never changed. Provider keys and plugins are not loaded.
- It runs the migrations, the initial account seed and the preview seed, then the API without the job worker (nothing a click queues is run) and the web app on `127.0.0.1`. Each checkout and worktree gets its own pair of ports, derived from its path (`apps/server/scripts/preview/preview-ports.ts`): the web app on 3710–3809 and the API on 4710–4809, the same offset for both. The command prints them at start. Set `PREVIEW_WEB_PORT` and `PREVIEW_API_PORT` to choose others.
- Every preview step checks first that its settings name a `media_preview_run_<id>` database on a local server, so it cannot migrate or seed the development database.
- Open the sign-in link it prints (`http://127.0.0.1:<API port>/preview/sign-in?next=/tracks`) to sign in as the generated preview account; the password is never shown.
- Ctrl+C stops both servers, drops the database and deletes the settings. A database left by a preview that was killed is dropped the next time the command starts, unless something is still connected to it. A running preview keeps one connection to its own database until it stops, so another preview's start never takes it for a leftover, even when the app has no other connection open.

The preview uses its own Next.js process in the checkout, so stop `corepack pnpm dev` in the same checkout first, or run the preview from a worktree.

### Device store in the preview

The preview API runs no maintenance, so the device feed is not built and the Library copy setting waits for it. Build it once after the preview is ready, from `apps/server`, with the settings file in the preview's Logs folder:

```sh
MEDIA_MANAGER_ENV_FILE=<Logs folder>/preview.env node_modules/.bin/tsx -e "
const { sql } = require('drizzle-orm')
const { db } = require('@/lib/db')
const feed = require('@/services/device-feed')
;(async () => {
  await db.execute(sql\`insert into device_feed_state (epoch, row_version)
    select gen_random_uuid()::text, 0 where not exists (select 1 from device_feed_state)\`)
  await feed.refreshDeviceFeedForMaintenance()
  console.info(await feed.readDeviceFeedState())
  process.exit(0)
})()"
```

The insert restores the feed's state row, which the preview seed removes with the rest of the data. Run the command again after edits to render marks that the `changes` route has not rendered. Then turn on Library copy on the User page. The Worker's requests do not appear in the page's network log; `rowSource` in the `browser.browse` events of the API log says which source answered each Browse sample.

## Replaying catalog discoveries

Run `corepack pnpm --filter @repo/server repair:catalog-artists --dry-run` to check stored artist identities and shadow track details. Use `--apply` to retain the repairs. To run one check, append `exactProfiles`, `librarySpotifyArtists`, `scopedCredits`, `matchedRecordings`, `similarArtists` or `shadowTracks`.

The artist checks use native artist credits on identified recordings and artist profiles. `similarArtists` checks the saved Similar lists and retained successful reads. `matchedRecordings` also checks accepted TIDAL track matches against their Spotify credits. Both compare complete artist billings and can recover uniquely identified collaborators even when their order differs. Automatic merges appear in change history. Conflicting IDs, prior undo decisions and Keep Separate pairs remain available for review. The shadow track check fills missing album links and artwork from stored Spotify evidence. When several tracks identify the same missing Spotify album and agree on its title, the repair creates one outside-library album and records its contributing tracks in Sources. Neither operation contacts a provider.

Run `corepack pnpm --filter @repo/server repair:public-listing-artists` to count the artists that public Spotify listings made for one credit of one track. Older listings made one such artist per track. The repair moves each credit to the library artist with the same exact name, else to one artist per Spotify album and name, and deletes the emptied rows; a name with no library artist that the owner merged into an artist is left to `--merged-names`. It skips tracks in the library and tracks that were merged, aliased or edited. Add `--apply --record FILE` to write; `FILE` must be a new file outside the repository. Before each page commits, it receives every moved credit with the full row of the deleted artist and the album artists the repair made. `--limit` sets the tracks per run (default 500) and `--after` continues from the returned `next` cursor. Run `repair:public-listing-artists --undo FILE` to count what an undo would restore, and add `--apply` to restore the artists and credits and remove the album artists the repair made once nothing credits or refers to them; one that gained a reference stays and is counted. Undo leaves alone, and counts, any credit or artist changed since the repair, and a second undo changes nothing.

For both `repair:public-listing-artists` and `repair:soundcharts-title-matches`, choose a trusted local folder outside the repository that supports hard links. Each completed page updates the owner-only undo file. On POSIX systems the folder must belong to you or root and prevent other users from replacing your files. Leave the record in place until the run finishes.

Add `--musicbrainz` to run a different pass: it moves listing credits still on a provisional artist (one per Spotify album and name, or one per track) to the artist the [local MusicBrainz copy](musicbrainz-local-database.md#public-playlist-pages) names for the track's Spotify album, chosen as a new listing page chooses it: the artist that holds the MusicBrainz artist's Spotify artist ID or MBID, else the library artist with the listed name, else a new outside-library artist for that ID. A credit on any other artist stays, a credit never moves onto an artist its track already credits or another of its credits moves to, and nothing is merged or added to the library. Each credit MusicBrainz chose gets the evidence a new page records, citing the job and response of the track's first stored listing entry; a track whose entries name no job is skipped. Provisional artists that nothing credits or refers to any more are deleted. Each page is looked up before its transaction, with up to 20 seconds (`PUBLIC_LISTING_REPAIR_LOOKUP_TIMEOUT_MS`). When the lookup answers `unavailable`, the pass stops before that page, sets `unavailable` to the reason and exits with status 1; `next` resumes it. A dry run writes each page and rolls it back, so its counts are those of applying. It counts tracks (`paired` by Spotify track or by title, album `unmatched` or in `conflict`, entry `unpaired` or `ambiguous`, `notAsked`) and credits: moved to the artist holding the identity, the same artist the exact name gives or another; to the library artist of the exact name; to a new artist; left provisional; or kept on another artist.

Add `--merged-names` instead to move listing credits still on a provisional artist (one per Spotify album and name, or one per track) whose exact name belongs to artists the owner merged into one artist, to that artist, as a new listing page credits them. A name merged into two different artists stays, and a credit never moves onto an artist its track already credits or another of its credits moves to. Each moved credit gets the evidence a new page records (the listed name, the merged artist and the merge in History), citing the job and response of the track's first stored listing entry; tracks without a Spotify album ID, or whose entries name no job, are skipped. Provisional artists that nothing credits or refers to any more are deleted. A dry run writes each page and rolls it back. It counts `candidates`, moved `toMergedArtist`, `leftProvisional`, `creditsMoved` and `artistsDeleted`.

Add `--album-links` instead to link each listing track that has no album to the one album row, in the library or outside it, that holds its Spotify album ID, with the `spotify-album` strategy. It creates no album and links nothing when two albums hold the ID. Each option takes `--apply --record FILE`, `--limit` and `--after` as above; they cannot be combined. `--undo` also reads their records: it removes the evidence the MusicBrainz and merged-name passes wrote and the artists the MusicBrainz pass created, with the automatic MusicBrainz Core match and the profile that creating such an artist can save, once nothing else credits or refers to them; an artist whose Core match was confirmed, dismissed or replaced since stays with that match and is counted. It restores the provisional artists it deleted, and removes each album link that is as the pass left it, restoring the track's earlier update time.

Run `corepack pnpm --filter @repo/server backfill:music-catalog --dry-run` to inspect recoverable music observations. Use `--apply` for a confirmed replay. For film and subscription evidence, run `corepack pnpm --filter @repo/server exec tsx scripts/backfill-nonmusic-catalog.ts --family responses --limit 1`. This dry run rolls the projection back. Add `--apply` to keep the batch and pass its returned cursor to `--after` for the next one. Other supported families are `film-snapshots`, `subscription-sources`, `subscription-items` and `shorts`.

The music replay includes older saved TIDAL Similar pages. It records their track-to-track relationships so the recommended track can link back to the original track in Appears in.

Both commands read retained inputs. A missing or truncated provider response limits what the replay can recover. A repeated occurrence retains its catalog identity and evidence. Inspect a small batch on a disposable database before selecting a production batch.

### Fill MusicBrainz IDs and series

The [MusicBrainz ID pass](musicbrainz-id-pass.md) and the [MusicBrainz series pass](musicbrainz-series-pass.md) read the [local MusicBrainz database](musicbrainz-local-database.md) and write IDs and series memberships to the application database.

## Browser tests

```sh
corepack pnpm --filter web test:browser
```

Playwright tests in `apps/web/e2e` run against the preview at desktop width and at phone width (375 × 812). A preview already running on the checkout's default ports is reused; otherwise the run starts one and removes it at the end. `tracks-browse.spec.ts` covers Tracks Browse and `metadata-selection.spec.ts` the track Metadata selection: a field filter through the shared search control, selecting rows, and a reload that keeps the filter from the URL. The tests use Playwright's Chromium; if it is missing, run `corepack pnpm --filter web exec playwright install chromium`. They are not part of CI yet.

The Browse range tests need 1,002 ordered synthetic rows in each table. Start a disposable preview with `corepack pnpm preview`. Use the `preview.env` in its printed logs directory for the seed command below. The seed verifies the database is a preview database. Run these commands from the repository root while the preview is running.

```sh
MEDIA_MANAGER_ENV_FILE=/path/to/preview.env corepack pnpm --filter @repo/server exec tsx integration/fixtures/seed-browse-range-preview.ts
BROWSE_RANGE_FIXTURE=1 corepack pnpm --filter web exec playwright test browse-range-selection.spec.ts browse-range-playlist.spec.ts browse-range-merge.spec.ts
```

The browser checks cover range directions, exclusions, the selected IDs, merge review and Undo, and a 1,001-item playlist round trip. The playlist browser test intercepts queue submission. Server integration tests exercise the real queue against a disposable database with mocked providers.

## Provider development

Use the registry and [plugin SDK workflow](local-plugins.md). Validate untrusted inputs at the boundary. Route handlers validate/authenticate, call services and return results. Providers must use the shared request gate; no direct networking, hidden retries or broad automatic runs. The one exception is the [Sonos](sonos.md) Control API, whose calls a listener is waiting on: they use the gate module's `createDirectProviderRequest`, which keeps the provider's halt, cooldown and failure records but skips the durable reservation, pacing and request count. It refuses any provider with a request budget.

Use synthetic test fixtures. Keep live scraping to an explicitly reviewed small selection. The archived application and unused spatial/editor packages have been removed; legacy-data imports are supported by the current server and covered by its tests.
