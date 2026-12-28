# Web App

Next.js App Router with authenticated pages under `app/(admin)`, TanStack Query and shared UI primitives. The shared `MediaBrowser` owns filter/sort/view state, virtualized browsing and detail overlays. Album and film routes supply their media kind; provider metrics come from the API field descriptors.

Run `pnpm --filter web dev` from the workspace root. The dev launcher uses dotenv and the root `WEB_PORT`; no separate browser JSON configuration is needed. See the [root README](../../README.md), [UI guidelines](../../docs/dev-guidelines-ui.md) and [feature requirements](../../docs/requirements/README.md).

The browser reuses visited page shells for five minutes. In production, visible navigation and section links prefetch their destination. When the Playlists link is available, the signed-in app uses idle time to fetch the current library’s folder tree and first page of playlists if missing. It also prepares the first page of the first top-level folder with playlists directly inside it. Counts, other folders and later pages load as needed.

Stored client queries are fresh for four hours and retained for 24 hours after becoming inactive, including visited browse pages and filter suggestions. Returning to a cached view shows its data immediately. Expired or invalidated data refreshes in the background. **Refresh** in the navigation rail (an icon in the phone header) invalidates the cache and reloads mounted reads without clearing their current results. Reloading the page clears the in-memory cache, and signing out clears query and mutation data. Changes invalidate affected views. Active jobs and imports continue polling, with a lightweight 30-second activity check when idle. Account connection checks remain short-lived. The optional Library copy has its own [storage and sign-out rules](../../docs/requirements/device-store.md).

Item titles open details. Spotify icons open Spotify. The play controls support [in-app playback](../../docs/spotify-playback.md) when connected in Providers, and show why playback is unavailable when disabled. Opening a page, changing a filter or viewing history must never trigger scraping, playback or remote playlist changes.

Jobs, provider jobs and item/artist history use the shared `JobsTable`, with the same columns, saved column preferences, server search/sort/filtering and bounded virtual scrolling. Rows and individual job links open the shared inspector; checkboxes retain bulk selection. Job details provide **Overview**, **Stored JSON** and **Logs** tabs, including existing action reviews and error diagnostics. Each tab is saved in its inspector entry so Back, Forward, copied links and reloads preserve the parent view. Existing `/jobs?jobId=...` links open the panel, and `/jobs/:id` provides a standalone page.

The **Stored JSON** tab reads only that job's stored snapshots, diagnostics and legacy successful item payloads through the schema-validated `/api/v1/scrape/jobs/:id/data` endpoint. It reuses `JsonTree`, polls every three seconds only while the tab is open and the job is queued/running, and reads again on status changes. Switching tabs or closing details stops polling and cancels an in-flight read. Missing historical failed responses are explicitly distinguished from empty search results. Viewing or reloading stored data never queues a retry or calls a provider.

Provider ratings and service icons share a compact group in grid cards, list rows, the table Providers column and Overview. Only explicit field `rating` descriptors identify public ratings. Film cards and rows show IMDb, Metascore, Letterboxd and runtime plugin ratings marked `compact: true`. Overview retains every available rating. Album RYM, Discogs and Metascore use the same alignment. Real zero is preserved, missing scores use linked provider marks, and absent counts say unavailable. Hover, keyboard focus or tap exposes provider, score scale and full vote or review counts. Escape dismisses the tooltip before closing details. Native popovers keep tooltips visible in virtualized cells and dialogs.

The detail rating strip accepts an optional trailer URL and shows a local YouTube logo linking to a validated HTTPS watch page. Film detail reads recover trailers from existing NFO/MDBList/TMDb current-state fields using one projected query, including legacy Kodi YouTube URLs. Cards/rows never show trailers. No video iframe, new scraping request, job, snapshot rewrite or historical backfill is involved. Missing/invalid trailers and non-YouTube links produce no trailer control. Generic YouTube service links are not assumed to be trailers.

The table Providers column reserves room for compact ratings and service icons. Explicitly selected rating columns and card sort metrics remain numeric values.

Public marks are vendored under `public/icons/ratings`, including the original Sonemic and Discogs images from the legacy app; plugin icons must be embedded raster data with a label fallback. No remote icon requests are made while browsing. Ratings are borderless icon-and-score pairs, with a single translucent strip on posters instead of wrapping boxed labels. Poster ratings always stack each icon above its score in a fixed-height translucent strip; absent scores use a dash. Grid density lives under Filters > Views. Metascore squares use movie/music thresholds: red below 40, yellow 40-60, green 61-100.

Run the dependency-free rating helper tests using the workspace's existing TypeScript runner:

```sh
apps/server/node_modules/.bin/tsx --test apps/web/utils/provider-ratings.test.ts
```

## Cloudflare Workers (Next.js 15)

The deployment uses [OpenNext Cloudflare](https://opennext.js.org/cloudflare/get-started), not Pages or the Edge runtime. Keep `next` on the supported 15.5 line. The web Worker is `nfs-media-manager`; `MEDIA_API` binds to the internal `nfs-media-api` Hono Worker. Browser `/api/*` requests and server session lookups both use that binding, never a public backend URL. The API Worker must have `workers_dev: false`, `preview_urls: false`, and no routes/custom domains.

Required package additions (managed at workspace level): `@opennextjs/cloudflare` and `wrangler`. Keep the existing `build` script as `next build`; add these web scripts:

```json
{
  "build:cloudflare": "node ./scripts/build-cloudflare.mjs",
  "preview:cloudflare": "pnpm run build:cloudflare && opennextjs-cloudflare preview",
  "check:cloudflare": "node ./scripts/check-cloudflare-build.mjs",
  "cf-typegen": "wrangler types --env-interface CloudflareEnv cloudflare-env.d.ts"
}
```

From `apps/web`, without deploying:

```sh
pnpm exec wrangler types --env-interface CloudflareEnv cloudflare-env.d.ts
pnpm exec node scripts/build-cloudflare.mjs
pnpm exec wrangler deploy --dry-run
pnpm exec opennextjs-cloudflare preview
```

The Cloudflare build creates an isolated temporary workspace containing web sources, shared packages and copies of installed dependencies. It excludes `public/data`, `public/config.json`, public source maps, env files and old build output without modifying local inputs or the development `.next` directory. Source symlinks are rejected to prevent indirect inclusion of private files. Dependencies are copied rather than linked outside staging so OpenNext can trace and patch them correctly; this needs temporary disk space when filesystem cloning is unavailable. Staging is removed on success or failure. Only verified `.open-next` output is copied back, replacing stale artifacts; a failed build preserves the previous deployment output.

The output check rejects public source maps, dotenv files and private public inputs in the artifact independently of local source inputs. `.assetsignore` provides a second upload exclusion. Do not bypass the build wrapper when preparing a deployment. Root `.env`/`.env.local` are not loaded for Cloudflare builds; inherited application variables and secrets are also excluded from the build subprocess. The build origin comes from the caller-supplied `CLOUDFLARE_APP_URL`. No existing root env files need changing. The root `npm run build` remains the normal Node/Turbo build; the Cloudflare build is a separate command.

`wrangler.jsonc` supplies `WEB_RUNTIME=cloudflare`, `ASSETS`, `MEDIA_API` and `WORKER_SELF_REFERENCE`. It holds no account ID, origin or token: `pnpm deploy:cloudflare` requires `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_APP_URL` (an HTTPS origin such as `https://media.example`) in the caller's environment and passes the origin to Wrangler as `APP_URL`. Set the optional `CLOUDFLARE_WEB_ANALYTICS_TOKEN` to include the Cloudflare Web Analytics beacon; without it no analytics script is rendered. Change the service name consistently with the API deployment. Set the API's `APP_URL`, `AUTH_BASE_URL` and trusted origins to the public web origin; configure database/auth/provider secrets only on the API Worker, never as `NEXT_PUBLIC_*` variables. No R2/ISR/tag cache is configured for this private app. The Worker runs before assets, blocks private legacy paths/maps, and forces private/no-store headers on all responses except fingerprinted `/_next/static/*` assets. Keep Cloudflare cache rules from overriding those headers.

For local binding development, run the API's Wrangler dev process, then use `WEB_RUNTIME=cloudflare pnpm exec next dev` (also requires clean public inputs). For a production-runtime smoke test use OpenNext preview alongside the local API Worker. Normal `pnpm dev` retains the existing Node/dotenv behavior. Authenticated smoke tests should verify sign-in/sign-out, multiple Set-Cookie headers, redirects, session rejection and API owner authorization before deployment.

`AUTH_RATE_LIMITER` uses namespace `2026103001` with a threshold of 10 authentication attempts per IP per 60 seconds. Reserve that namespace for this app. The public Worker derives the key only from Cloudflare's `CF-Connecting-IP`, overwrites `x-media-client-ip` before Next.js, and the private API trusts only that dedicated header. Login, disabled signup and reset endpoints share the key; logout and session reads are exempt. Missing/failed bindings or missing/invalid connecting IPs fail closed with 503; exceeded limits return private/no-store 429 responses. Local Cloudflare preview must provide a valid connecting IP for login; ordinary Node development is unchanged. IPs are not logged by this guard or persisted in new auth sessions. Keep the API service private and do not attach untrusted service-binding callers.

Cloudflare's [rate-limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) is approximate and per location, not a strict global quota. Shared-IP clients share the allowance; distributed attempts can exceed it. Better Auth's in-memory limiter remains an additional per-isolate check. Logout cancels reads, clears query/mutation data, then performs a full document navigation to discard router and React state. Before deployment, test login throttling and logout against the built public Worker, not a direct Next.js server.

Focused checks from the workspace root:

```sh
node --test apps/web/scripts/*.test.mjs
apps/server/node_modules/.bin/tsx --tsconfig apps/web/tsconfig.test.json --test apps/web/utils/api-proxy.test.ts
apps/server/node_modules/.bin/tsx --tsconfig apps/web/tsconfig.test.json --test apps/web/utils/cloud-auth.test.ts apps/web/utils/logout.test.ts
pnpm --filter web typecheck
```
