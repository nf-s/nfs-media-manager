# Job Worker Lifecycle

This describes the Node server. Do not start a second dispatcher against the same database. See [production safeguards](production-operations.md#dispatch-and-provider-policy).

`apps/server/src/services/job-worker.ts` owns worker startup and shutdown. The
dispatcher remains in `services/jobs.ts`; its `shouldDispatch` predicate stops
new claims while already-started work drains.

Within one local drain (`processQueuedJobs`), when a job's request has a final
failure and that failure itself sets the provider cooldown, other jobs of that
drain that this cooldown then refuses before they send anything end as cancelled
with "Stopped to protect provider limits. No retry scheduled." and are not
counted as new provider failures. The failing job itself, a job refused by a
cooldown from any other source, and a job in the hosted runtime (which runs each
job separately) end as failed.

## Ownership

`await startJobWorker({ onFatal, pollIntervalMs? })` returns a worker with an
idempotent `stop(): Promise<void>`. The default poll interval is two seconds.
Startup checks out a dedicated connection from `db.$client` and obtains PostgreSQL
session advisory lock `614105`. This consumes one pool connection for the worker's
whole lifetime. A second worker fails startup without recovering or dispatching
anything. There is no standby takeover loop or automatic reconnect.

The lock is scoped to the database, not a search path. All server instances for
the database must use this worker entrypoint. Do not invoke the dispatcher directly
from another process. Legacy workers do not participate in this lock: stop them
before deploying this lifecycle. Do not run mixed old/new workers.

The dedicated connection is probed on polling ticks, including while a dispatcher
is active, with a five-second query timeout. Connection errors, unexpected session
closure, failed probes, dispatch errors, or an unexpectedly missing lock during
shutdown disable dispatch and invoke `onFatal` once. The callback must terminate
the application immediately. The server uses exit status 1, not a graceful drain,
when ownership is unsafe. No distributed lock can retract a provider request
already sent before connection loss; normal job-row write fences protect retained
database results against later recovery/cancellation.

## Schedules

Every five minutes, between dispatches, the worker queues what the owner's schedules make due: the Last.fm scrobble sync, the YouTube subscription sync, the Spotify podcast sync, each station's [mix sync](mixes.md#sync) and each scheduled Spotify playlist import. The hosted runtime does the same from its scheduled handler when scraping is enabled. A cooldown, halt or disconnected account defers a schedule to a later check; any other error is fatal like a dispatch error. The hosted runtime delivers jobs on queues: a queue adds consumers only after a batch finishes, so Last.fm, Spotify and YouTube, whose sync jobs run for minutes, each have their own queue and never wait on one another. Each radio station has its own too, since a first archive sync is a long chain of jobs and the stations sync at the same time; the other providers share one (`apps/server/src/cloudflare/job-queues.ts`).

Bulk Spotify track search queues one job per selected recording. The worker rechecks Spotify coverage before making a request, observes the provider’s concurrency and cooldown settings, and saves the candidate list in the job. At completion it ranks compatible recordings using the stored release evidence, library matches, artist credits, track popularity and original result order. It links the first candidate that can receive the match, honoring manual source decisions. Saved searches use the same rules when replayed. The job history records successful bulk searches even when Spotify returns no tracks. A manual search from a recording uses the same request gate and saves its candidates directly on the track for review.

Spotify playlist imports can return their current job to the queue between batches. The next delivery has a fresh execution budget and continues from the committed database checkpoint. Publishing membership and the snapshot completes the import and queues a separate Library job for album and listening-history links in the same transaction. A retry of that job resumes its own checkpoint and uses the saved capture.

Catalogue writers share one exclusive lock and record their transaction ID in `library_write_revision`. Playlist detail and reconciliation writes check that revision when committing a batch. If a foreground edit has changed it, the worker rolls back the batch and retries. A long batch also checks whether the current catalogue writer is waiting on one of its rows. In that case the importer aborts its own transaction so the edit can proceed. Progress and source evidence advance only with committed writes.

## Jobs run in the request

A provider whose manifest sets `runsInRequest` (TIDAL) normally reads in the request. `createJob` and `createTaskJob` insert its job already `running`, so no dispatcher can claim it, and run it in the same request through the same code a dispatcher uses (`runClaimedJob`, then the task or album handler). The job records the requests and responses. The request normally returns the finished job. A job of that provider still `queued` from before is claimed and run in the request instead of creating a new one; one `running` in another request is returned as it is. A task of a queued provider runs in the request the same way when its task definition sets `runsInRequest`, as Spotify's track album lookup and Last.fm's similar-tracks read (`lastfm-similar`) do; that provider's other work stays queued. A task definition can also set `runsInRequest: false` to keep a task queued when its provider runs its other jobs in the request; `tidal-playlist-explore` does this, as TIDAL's browse track matches already queue (`queueForBrowse`). A task that reads in chunks sets `continueSameJob`: the playlist Explore tasks (`tidal-playlist-explore`, `lastfm-playlist-explore`, `soundcharts-playlist-explore`) return to the queue under the same job ID after each chunk until no list or placement page is missing.

Every request still goes through the provider's request gate (`createProviderRequest`), which queued jobs, local workers and other in-request calls share, so together they never exceed its concurrency and spacing, and a 429 cooldown stops them all. A job run in the request waits at most `IN_REQUEST_SLOT_WAIT_MS` (10 seconds) for a slot (`maxSlotWaitMs`); then nothing is sent, nothing is recorded as a provider failure, and the job fails. A cooldown or halt before the run refuses it without a job; a cooldown, busy slot or 429 during it finishes the job as failed. Both answer 429 with "<Provider> is rate limited. Try again in N seconds."

A job run in the request can also make another provider's request through that provider's gate, with the same wait. A TIDAL similar-tracks read sends its Sonovault bulk lookup this way (SONO-26) instead of queuing a Sonovault job, which could wait hours behind a bulk run. Its response is stored on the TIDAL job under provider `sonovault`, numbered after the job's own responses; replay reads the job's own provider's responses only (`readProviderResponseAttempt` with `provider`). When Sonovault is busy past the wait, cooling down or halted, nothing is sent and the read still succeeds: the suggestions go to the queued Spotify search. A Last.fm similar-tracks read (`lastfm-similar`) does the same with the ISRCs the local MusicBrainz lookup gave, after asking that database in the request; ISRCs beyond the first 20 go in queued `sonovault-similar-lookup` jobs, and the rest of the page's lookups in one queued `spotify-similar-lookup` job (SIMILAR-14 to SIMILAR-16). Those jobs carry `similarProvider: 'lastfm'` and a group of their own per job that queued them, so a Sonovault job's Spotify search never merges into the read's.

The [MusicBrainz ID pass](musicbrainz-id-pass.md) task (`musicbrainz-local-id-pass`, provider `musicbrainz`) also runs in the request. Its command, `musicbrainz-local:id-pass apply`, creates one job per window and runs it in-process on the machine that holds the local MusicBrainz database; the job reads that database and the app database and makes no provider requests (`noProviderRequests`), so it does not touch the provider's failure count. A window is refused when `MUSICBRAINZ_LOCAL_DATABASE_URL` is unset, when the runtime is not Node, or, as any task is, while MusicBrainz is halted or cooling down. The paired local worker cannot carry it: it relays HTTP requests and has no database access. A page of [new and changed items](musicbrainz-id-pass.md#new-and-changed-items), which the maintenance run creates, asks the [MusicBrainz lookup](musicbrainz-local-database.md#hosted-lookups) instead of opening that database, so it also runs in the hosted app.

The [MusicBrainz series pass](musicbrainz-series-pass.md) task (`musicbrainz-local-series-pass`, provider `musicbrainz`) runs the same way: `musicbrainz-local:series-pass apply` creates one job per window of series and runs it in-process, with no provider requests and the same refusals. The [MusicBrainz series shadows](musicbrainz-series-shadows.md) task (`musicbrainz-local-series-shadows`) does too, with one job per window of release groups.

The similar-albums tasks (SIMILAR-13 in [ISRC and TIDAL](requirements/isrc-and-tidal.md#similar-albums-from-lists)) are also MusicBrainz tasks run in the request with no provider requests: `collection-similarity-lists`, which `collection-similarity:lists apply` runs in-process to weigh every album collection, and `collection-similar`, which ranks one album's similar albums in the request that opens its Lists source.

### Spotify request pacing

Spotify requests share one slot across workers. Starts are at least 1,000 ms
apart, including token requests. Searches using client credentials share an
encrypted app token until 60 seconds before its reported expiry. A change to
either credential requires a new grant. Connected accounts keep separate
grants. Testing the connection still checks the credentials with Spotify.

The [concurrent grant test](../apps/server/integration/spotify-track-search.integration.ts)
starts 12 callers with four database connections. Waiting on a blocking
transaction lock exhausted the pool before the first caller could reserve a
request. Waiting callers now release their connection between lock attempts.

The [Personal API](https://developer.spotify.com/personal/documentation/web-api/concepts/rate-limits-personal)
uses HTTP 429 for both bursts and exhausted quota. The gate waits at least
60 seconds and respects a longer `Retry-After`. The server refuses **Clear
cooldown** until the hold ends. After a cooldown the gate spaces starts by at
least 1,500 ms for 15 minutes. The recovery period is a local precaution.

A response with `error.reason` equal to `QUOTA_EXCEEDED` stops the affected
operation without automatic retry. Spotify does not publish its shared quota
groups, so the hold covers Spotify across the app.
Without a usable reset time the usual minimum cooldown applies.
The provider status API exposes the reason, deadline and hourly count in
`safety.lastError`, `safety.cooldownUntil` and `safety.requestsLastHour`.
The Providers overview counts requests over 24 hours. Job diagnostics record
`spotifyLimit` (`quota` or `burst`) and the supplied retry time.

For an ordinary workload, count `spotify.request` events by operation and
status. Divide the number of 429s of each kind by total attempts. Sort by
`startedAtMs` across operations, subtract consecutive starts to measure
spacing, and compare with `spacingMs` (the minimum), `gateWaitMs` (time
from gate entry to dispatch) and `cooldownMs` (applied hold after a 429).
Include idle periods separately when comparing active selections. A batch's
`items` counts requested IDs. A reused response adds no dispatch event.

### Spotify catalog batches

When an explicit Metadata selection queues several Spotify jobs, the first
exact-ID lookup can fetch known IDs for other queued jobs in the same selection
and market for the same requester. A read covers at most
[100 tracks](https://developer.spotify.com/personal/documentation/web-api/reference/get-several-tracks)
or [20 albums](https://developer.spotify.com/personal/documentation/web-api/reference/get-multiple-albums).
Repeated IDs share one slot. Spotify [counts quota per item](https://developer.spotify.com/personal/documentation/web-api/concepts/rate-limits-personal).
The existing request gate handles rate limits and cooldowns. Text, barcode
and ISRC searches, manual review, explicit retries and additional pages of
album tracks still run individually.

The worker claims only its current job. It records the original batch response
there and links each job to its slot in the job log. A later job checks its
current identifiers before it reads the slot. If the requested ID or market
has changed, the old slot cannot satisfy the request. A missing or substituted
item gives no match. Cancellation and match decisions remain per job.

For offline replay, each job records its individual result under the usual
single-item URL. This entry is extracted from the batch and does not represent
another HTTP request. The original response and these entries are covered by
the [Spotify batch integration tests](../apps/server/integration/spotify-batches.integration.ts).

### Interrupted Similar Tracks reads

Direct and Two hops reads from TIDAL and Last.fm fetch pages in the request.
For a direct TIDAL list with more than 20 recommendations the hosted
request returns the running job after matching. The existing import queue
delivers its ID and the next offset. Each delivery records at most 20
tracks and advances the job's progress under the same row lock. Local
reads run those transactions inline. Neither path repeats provider requests.

These database-only deliveries use the import queue directly. The provider
dispatcher can be cooling down after a later page returned 429 while earlier
pages are ready to save. The [multi-page integration tests](../apps/server/integration/tidal-similar.integration.ts)
check the dispatch deadline and the saved partial result together.

The final delivery compares matches and artist credits across pages, then
publishes the ordered list and completes the job in one transaction. The
previous list remains available until then. An interrupted save can leave
catalogue evidence for completed batches, with links to the original pages.
If a delivery is retried while its offset is still current, the job is marked
failed. Deliveries for earlier offsets and closed jobs have no effect.

If the request ends unexpectedly, the five-minute maintenance check marks a
running track read failed after 15 minutes without a job update or a provider
response. It skips jobs locked by a writer and checks them again on the next
run. The job keeps its responses and an interruption log. Opening the track
stops polling the failed read. A new read requires an explicit action and
can make new provider requests.

## Album collection and library jobs

An album collection scan publishes the source membership and ranks. It does not schedule metadata work for its albums. A directly numbered group takes precedence over unranked evidence for the same collection, provider, reference type and group ID. The reader keeps the underlying album records, admissions and evidence intact, including a library record when only its outside-library counterpart is numbered. A confirmed match carries the direct rank onto the chosen record. A missing rank has no number in the interface.

Use **Manage scraping → Coverage** to open the last scan, refresh the source or inspect provider coverage outside the library. **Scrape albums…** starts with Spotify and the first 25 eligible albums. The other sizes are 100 and all eligible. Overview also supports explicit selections and all matching rows with exclusions. The server repeats the selection in the displayed order before queueing, checks the reviewed jobs and paid addresses, and excludes library albums, stored metadata, unresolved matches, no-match decisions and active work. A changed plan requires another review. The batch ID makes a repeat submission idempotent. Pausing a batch holds only its unstarted jobs. Its running reads can finish. Open the receipt for Jobs, cancellation, errors and retries.

An interactive album admission saves one Library job in the same transaction. Its steps and the current provider job survive a restart. It checks local MusicBrainz evidence, reuses or completes Spotify, rechecks local IDs after a new Spotify result, then considers MusicBrainz, Discogs, Last.fm and Rate Your Music in order. Last.fm can use its own address or a MusicBrainz release MBID. A release group does not qualify. Rate Your Music requires a verified release URL and permits a single URL search within the provider budget. Missing or conflicting addresses can be reviewed in the album's Sources. TIDAL and Sonovault remain manual. Imports retain their own provider choices.

## Job activity history

Running jobs save their current stage and any confirmed progress on the job.
The Logs tab records stage changes, elapsed time for the previous stage and
periodic milestones. The final log records the last stage on completion,
cancellation or worker recovery when a stage was saved.

Activity commits independently of the work it describes so an interruption or
rollback leaves a record of where the job stopped. Batch counts describe work
performed in the current stage. For a playlist import, the save confirmation
appears after the transaction commits.

In Cloudflare Workers Logs, filter on `event = job.activity` for stage changes
and failures. Open the associated API worker invocation for the queue trigger,
outcome and runtime. The API worker persists invocation logs with query strings
redacted. Job history in the application remains available after Cloudflare's
log retention window expires.

## Hosted queue recovery

In the hosted runtime, queued jobs can wait while their provider's dispatcher is
paused or stopped, while a request budget/cooldown applies, while its local worker
is offline, or while another job occupies its available slots. Five consecutive
provider failures or a provider-request stop latch a safety stop. Repeated
infrastructure errors pause dispatch after eight failed attempts. Scheduled
wakeups do not clear either condition.

Providers with retained jobs expose a **Jobs** tab with the shared job table.
The provider overview summarizes every retained status across libraries. Hosted
providers also show dispatch state and explicit pause/resume controls. Review the
failed jobs and provider state before resuming a stopped queue. Resuming wakes
existing queued jobs without replacing their IDs or retrying finished jobs. Retry
failed or cancelled work explicitly through the table.

**Retry** resumes a collection scan from its saved pages when the provider
supplied the member IDs or a pinned revision. If all pages were staged, Retry
can validate and publish the collection without contacting the provider.
For a partial scan with no way to verify the membership, Retry reads a fresh
copy so it can publish a consistent collection. **Scrape collection** starts
a fresh scan.

For other reads in a retried job, the worker looks for the same request in
that job's retry history. It reuses a successful response when it can supply
the body the adapter originally received. The replacement job keeps the
original receipt time, and its final log records the number of reused
responses. Failed requests, missing bodies and requests for different data
go through the usual provider limits. A worker-local archive or a filtered
copy alone cannot reconstruct the original adapter input. Jobs that add tracks
to a playlist still check its current contents before writing.

Resume preserves a restricted job selection. Releasing that restriction is a
separate explicit action, and changing the selection is rejected while dispatch
slots exist. Provider concurrency, request spacing, budgets, cooldowns, access
halts and active execution leases remain enforced. A stopped dispatcher cannot
clear its safety stop until its active slots have drained. The Node runtime keeps
its existing polling lifecycle and does not expose the hosted dispatch controls.

Both runtimes retry bodyless metadata GET requests to serial providers such as
MusicBrainz after HTTP 502, 503 or 504. Each request gets up to three attempts
through the shared gate. The default waits are five and ten seconds, with longer
waits when the provider declares a higher backoff or sends `Retry-After`. The
gate must dispatch each retry within 60 seconds of the first failure. A backoff
longer than 60 seconds from receipt is persisted as a provider cooldown. The job
history records each scheduled retry, and the provider request history counts
every dispatch. An exhausted request counts as one provider
failure. Access denials, quota responses and writes retain their existing
safeguards.

## Public playlist sources

Appears in uses separate Soundcharts actions for Spotify and Apple Music. Each requests up to 100 placements. Name search requests up to 50 results from Groundsocial or 20 from Social Fetch or Soundcharts. Name search starts with Groundsocial and requests only the selected Groundsocial, Social Fetch or Soundcharts service. The response is saved with the search job. Search results and pasted Spotify links open a playlist without fetching its tracks. For Spotify contents, Groundsocial is the default. Saved choices take precedence, and Soundcharts is available where it has a listing. Apple Music keeps the Soundcharts path. A choice per reader and canonical playlist is stored separately from each provider’s 24-hour snapshot. Changing source never asks another provider to fill gaps.

The public Spotify listing task runs one cursor page per dispatch. It captures a privacy-filtered provider response, validates identity, order and total, then writes the page, occurrence evidence and progress under the job lease. A short transaction resolves exact Spotify recording identities for that page. Network waits never take the library lock. A progress marker is visible only for a first load. Publication replaces the marker with a limited preview or a complete snapshot in the transaction that finishes the job. A failed refresh leaves the saved version readable. The Jobs log distinguishes reported and estimated credits.

Public playlist imports wait for the selected Social Fetch or Groundsocial version to finish. The Library job reads the recorded entries and uses the Spotify import writer. It retains repeated positions and their individual addition dates, with unavailable entries kept in source evidence. Public imports do not edit Spotify. Imports for playlists the account owns or collaborates on still use the connected Spotify path.

To stop reads, disable scraping or remove the corresponding provider credential and cancel unfinished jobs. Existing listings and choices remain stored. Selecting Soundcharts reuses its own cache.

### Soundcharts discovery and snapshots

Opening a public playlist reads stored data only. A placement lookup may need a request to resolve the recording. Each placement or track-list page uses one catalogue request. A complete Soundcharts load can also request missing playlist metadata. Jobs retains request and response history. Concurrent requests share the active lookup.

Outside the library, the snapshot action accepts a limit in hundreds through 10,000 or `all`. A limited read stops at the requested page boundary. Continuations retain each entry’s original evidence. A full traversal checks order, total and snapshot consistency before publication. Only complete snapshots are eligible for import. A new-tracks check validates descending dates, the saved head including ties, track identities and the change in total. A reliable overlap allows reusing the older entries. An ambiguous result keeps the prior list and pauses incremental scheduling for review. Older edits outside the checked pages can go undetected. The playlist scheduler uses the saved source and interval only after the first successful read. Schedules default to off.

Configure the Client ID and Client secret in Providers → Soundcharts and enable scraping. The server exchanges the credentials for a short-lived OAuth token. The shared request gate spaces catalogue request starts by at least 12 ms, allowing up to 5,000 per minute across callers. Requests can overlap. A configured account budget or an upstream cooldown can reduce the available rate. [Soundcharts rate limit](https://help.soundcharts.com/en/articles/10126090-is-there-a-rate-limit-on-soundcharts-api) · [Soundcharts authentication](https://developers.soundcharts.com/api/authorization)

Spotify placements cover current curator and listener playlists in one request stream. Apple Music placements use the Australian storefront. The first placement page starts with the most subscribers. Further pages are requested separately. Saved results from both platforms appear in the same table. Selecting a placement opens the playlist, where **Load tracks** reads a track list that is not stored yet. Appears in shows the reported position and subscriber count when available, with a direct Spotify link for Spotify playlists. A playlist Soundcharts reports with an empty name is listed as Untitled playlist. The playlist itself uses the shared track browser, initially sorted by date added, newest first. Providers return playlist order, so a limited read may omit newer entries farther down. It reads the remaining saved entries automatically from the same snapshot. Artist and album coverage, listening history and track actions use the resolved recordings. Playlist genres describe the playlist and are never assigned to its tracks. A later complete snapshot shows the actual length and each occurrence of the selected recording. Unresolved tracks keep their source position and text. An incomplete refresh keeps the last complete list available. An individual track can be added to the library, and tracks with an eligible playback ID can be played or queued. [Placement endpoint](https://developers.soundcharts.com/api/reference/song/get-playlist-entries) · [Latest track list](https://developers.soundcharts.com/api/reference/playlist/get-tracklisting-latest)

## Hosted local worker delivery

The [MusicBrainz lookup service](musicbrainz-local-database.md#hosted-lookups) is not the local worker. It answers lookups from the Mac's local MusicBrainz copy inside the hosted request, with no task, poll or review hold. The provider request gate does not apply to it: it sends nothing to a third party, and its own session cap protects the passes running on the same database.

The polling endpoint waits for a task for up to 20 seconds. A code-update reset
or retryable coordinator error during that wait gets one attempt on a fresh
connection. The endpoint returns a successful poll after the coordinator
confirms whether a task is available.

A delivered offer has a three-second lease before it can be offered again
under a fresh ID. Each offer keeps the original dispatch and execution
deadlines. The current offer can request a single start permit. A replaced
offer cannot start or change the active result. Once a permit is issued, the
dispatcher keeps the request reserved through its existing completion and
expiry rules.

## Discogs execution

On the hosted runtime, Discogs starts in Local mode. Queued jobs wait until its
paired worker is online. The provider page shows execution mode and worker
availability. To change mode, pause the dispatcher, wait for its slots to
drain, then choose Cloudflare or Local. Resume dispatch when ready. The
existing pairing and provider safety limits apply across switches. A request
with an uncertain outcome requires worker review before switching modes.
When **Local worker needs review** appears, pause the queue, wait for active
dispatches, and check the latest job and worker evidence. In the provider’s
**Settings → Local worker**, choose **Review worker request** and confirm to
acknowledge it. The execution window must expire first. The queue stays paused.
Cloudflare execution uses the server-side Discogs credential. Local execution
uses the credentials configured on that worker.

To set up a Discogs worker, pause the queue and wait for active work to finish.
Open the provider’s **Settings → Local worker**, choose **Pair worker** or
**Replace pairing**, then confirm. Replacement immediately invalidates the
previous token. Choose **Download worker token** before leaving the page.
Set `LOCAL_WORKER_TOKEN` in the worker's private `.env` file to the contents
of `local-worker-token.txt` and remove the downloaded copy. Set the other worker
variables in the same private file.

| Variable                        | Value                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `LOCAL_WORKER_URL`              | Exact HTTPS origin of the hosted API                                          |
| `LOCAL_WORKER_PROVIDER`         | `discogs`                                                                     |
| `LOCAL_WORKER_ORIGIN`           | `https://api.discogs.com`                                                     |
| `LOCAL_WORKER_PATHS`            | `/database/search,/masters/{id},/releases/{id},/artists/{id},/lists/{id}`     |
| `LOCAL_WORKER_QUERY_PARAMETERS` | `type,q,barcode,artist,release_title,per_page,page`                           |
| `LOCAL_WORKER_CREDENTIALS`      | `{"authorization":"DISCOGS_AUTHORIZATION","user-agent":"DISCOGS_USER_AGENT"}` |
| `LOCAL_WORKER_STATE_DIR`        | `.local-worker/discogs`                                                       |

Set `DISCOGS_AUTHORIZATION` to the complete authorization header value
`Discogs token=<token>` and `DISCOGS_USER_AGENT` to the application's
identifying User-Agent. Build the CLI from the repository root with
`corepack pnpm --filter @repo/local-worker... build`. From the directory
containing the worker's `.env`, run
`node /path/to/repository/packages/local-worker/dist/cli.js start`.
Use a dedicated state directory for each paired provider. The worker supports
only the listed metadata GET endpoints and sends requests through the shared
provider gate. Both Local and Cloudflare honor the same cooldown and access halt.

To read public Discogs lists in Local mode with an existing pairing, pause
Discogs dispatch and let active requests finish. Rebuild the local worker, add
`/lists/{id}` to `LOCAL_WORKER_PATHS`, replace the pairing and restart the worker
before resuming dispatch. Existing pairings retain their original allowlist.
The updated worker filters list responses before writing its local archive.

## Interrupted Jobs

Before scheduling any dispatch, the owner recovers jobs with status `running` in
one transaction on the ownership connection. Recovery locks each parent job row
for update, using the same parent-row fence as provider-result writes and
cancellation. A completion committed before that lock is acquired is preserved.
Loss of the ownership connection rolls back the recovery transaction.

Each interrupted parent and its still-`queued`/`running` items becomes `failed`, with a
finish timestamp and an interruption reason. One error audit log per parent uses
`metadata.reason = "worker_interrupted"`. Attempts, payloads, start timestamps,
options (including dismissal metadata), original logs, completed items, snapshots,
current provider state, and provider budgets/cooldowns/halts/leases are preserved.
Existing terminal item messages are retained. Queued items keep attempt count zero
and their null start timestamp. If every item already succeeded before the crash,
recovery instead finalizes the parent as `succeeded` and appends an informational
`worker_recovered_completed` log, without changing items or saved results.

Queued parents and all their items are not rewritten. Explicit manual retry of an
interrupted job must create a new job. Existing genuinely queued jobs remain eligible for normal polling after
startup. Recovery itself never calls providers, queues retries, or resets provider
safety. Repeating startup does not append more interruption logs or alter already
recovered jobs. Only items belonging to a running parent are recovery candidates.

## Shutdown

On SIGINT or SIGTERM, the server disables dispatch, stops accepting HTTP
connections, and waits for both active requests and the dispatcher to finish. The
worker retains ownership through the drain, then unlocks and destroys its dedicated
connection. Finally the server closes the pool. Repeated stop calls share the same
promise. Shutdown does not cancel jobs or reset provider limits, and it has no
forced drain deadline. An external forced termination leaves running work for the
next owner's recovery.

## Verification

### Job Response JSON

`GET /api/v1/scrape/jobs/:id/data` requires authentication and reads saved data
only. It returns snapshots linked by `provider_snapshot.scrape_job_id`, failure
diagnostics from that job's logs, and legacy successful item payloads where no
snapshot is linked. It never substitutes the item's current provider state or a
different attempt's snapshot. Deleted media IDs may be null.

The jobs page loads these blobs on expansion rather than including them in list
polling. Failed jobs do not necessarily have snapshots: response diagnostics must
have been captured before the adapter threw. Old failed jobs without retained
responses cannot be reconstructed; viewing their JSON must not trigger a retry.

Provider request errors retain their classification and retry time in the job
log, including nested causes. New HTTP failures retain the response status,
receipt time, normalized `Retry-After` and allowlisted numeric quota fields,
including Discogs limit, used and remaining values. The response data includes
the HTTP content type and up to 16 KiB of readable error text from the response,
including responses that led to automatic retries. Credential redaction is
marked, and an absent, oversized or unavailable body is identified separately.
Local cooldown, budget and access-halt refusals are identified separately in the
error. Diagnostic body reads have a one-second limit and stay within the
request deadline. The gate records safety before reading the body when status
and headers establish the classification. A 403 with an unreadable JSON body
is treated as an access denial.

When diagnosing recently executed queued work, sort jobs by **Started** or
**Finished**. **Created** shows when a job was queued, which can be much earlier
than its latest execution. Zero running jobs does not establish that a provider
quota has reset; inspect the failure's response evidence and retry time before
resuming dispatch.

Serply records each search query, HTTP status and response JSON before validating
the result or reporting a lookup miss. These diagnostics are credential-redacted
and bounded: each response entry is at most 48 KiB, and a job's diagnostic
collection is at most 384 KiB and 14 entries, allowing up to six search responses
with candidate summaries and a final decision within those bounds. Serply normally
caps searches at five; six is allowed only when OST/DJ Mix role simplification
adds a distinct natural-language fallback. These are ceilings, not required calls.
A lookup's candidate list (`match.candidates`, see
[match diagnostics](match-diagnostics.md#candidates)) is recorded last, so the
latest one has its own place beside those 14 entries: at most 40 KiB, with up to
20 candidates and identifiers of up to 2,048 bytes. A job therefore keeps at
most 15 entries and 424 KiB.
Truncation and unavailable bodies are explicitly
marked. If the provider returns an HTTP error, the gateway retains the available
response evidence in the same job data view. A transport failure without an HTTP
response has no body to retain.

MusicBrainz, Discogs and Last.fm also retain bounded, credential-redacted JSON
responses before adapter validation, including successful HTTP responses that
later fail schema or identity checks. Request evidence includes the path and
allowlisted lookup parameters; credentials and request headers are omitted.

Local requests have a twelve-second dispatch window for the cloud handoff and
connection setup. Their central lease covers that window, the provider response
timeout and a one-second abort margin. Expired or uncertain requests still
require review before another request can run. Local logs identify the expiry
phase and elapsed time without recording request data.

### Lifecycle Tests

Run the isolated tests from the repository root:

```sh
corepack pnpm --filter @repo/server exec vitest run --config vitest.integration.config.ts integration/job-worker.integration.ts
```

The suite creates/drops a uniquely named temporary database, mocks dispatch, and
forbids outbound fetches. It checks preservation and idempotence, exclusive
ownership, stop/drain ordering, connection-loss fatal handling, row-lock races,
late-write fencing, and recovery rollback. Connection-loss testing terminates only
the advisory-lock session in that temporary database. It neither starts the server
nor recovers or changes jobs in the configured application database.

### Provider response history and offline replay

Open a job's **Request and response** tab and select a row under **Provider
responses** to inspect the saved body. If the worker kept a large response
locally, select **Open worker archive on this device** and choose the JSON file
named for the displayed archive reference. The browser verifies the file and
displays its contents on the device.

For new metadata and artist jobs, the owner can read the provider response
sequence separately from the adapter's stored snapshot. Job response summaries
are paginated at `GET /api/v1/scrape/jobs/:id/data/responses`. Opening
`/api/v1/scrape/jobs/:id/data/responses/:responseId` reads one response body and
its request fingerprint. The summary contains neither. Requests that preceded
a failed adapter match can appear here even when the job has no snapshot.
Earlier jobs can still have adapter snapshots or error diagnostics. Those
records are not reconstructed as original HTTP responses.

Task jobs keep their responses on the job as well, including Spotify playlist
imports, listings and additions, whose tasks cannot be replayed. Most jobs never
store requests to account paths: Spotify `/me` reads such as saved tracks and the
account's playlist list, and Last.fm `user` methods. A job made only of such
requests has no saved responses. Fields naming who added or uploaded an item are
removed before storage.

The scheduled account syncs read the account's own data, so they store it whole:
the Last.fm scrobble sync's `user.getRecentTracks` pages, the YouTube
subscription sync's subscription, channel, playlist and video pages, and the
Spotify podcast sync's saved-podcast (`/me/shows`) and episode pages. Fields
naming the user, owner or uploader and page cursors are kept. Credentials are
never stored, by any job: sign-in hosts and token, OAuth and login paths are
left out (including the token refreshes these syncs make), as are Last.fm `auth`
methods and scrobble writes. The provider's configured keys and secrets, the
request's authorization header, and fields such as access or refresh tokens,
session keys, passwords and email addresses are removed from what is stored.

One attempt keeps at most 64 MB of response bodies. Past that, each further
response is still listed with its request and status but without its body, and
the job's log records once that the limit was reached. A sync job stops at 300
pages or eight minutes, so a routine run stays well under the limit; a first
full sync is split across several jobs.

Use the job and item or artist identifiers to scope an offline command. The
command uses the configured database for reads. The following IDs are examples.

```sh
pnpm --filter @repo/server exec tsx scripts/replay-provider-response.ts export \
  --job fixture-job --item fixture-item --attempt 1 --output /private/response-export.json
pnpm --filter @repo/server exec tsx scripts/replay-provider-response.ts replay \
  --job fixture-job --item fixture-item --attempt 1 --output /private/replay-report.json
```

For a station sync or a Spotify candidate-search task, use `--task` instead
of an item or artist identifier.

```sh
pnpm --filter @repo/server exec tsx scripts/replay-provider-response.ts replay \
  --job fixture-task --task --attempt 1 --output /private/task-report.json
```

Station jobs replay the saved catalogue or feed calls against the archived
responses. Each continuation job has its own transcript. Rinse FM and NTS
archive safe catalogue JSON and recognized sitemap XML. The Lot Radio
retains the public discovery references and episode-bearing Flight rows
needed by the adapter, omitting unrelated page and script data. The viewer
and export identify these responses as discovery references or episode data
rows. The request fingerprint includes the canonical arguments of that specific
read-only archive POST. Unsupported content, detected account or ad fields
and the shared capture limits can make a body unavailable. The archive
stores up to 10 MiB per response and 64 MiB per attempt.

Two kinds of NTS step do not replay. The sitemap files NTS serves declare
namespaces the archive does not recognize, so their bodies are unavailable
and the show list and a long show's older episodes cannot be read back from
them. A step also does not save which mixes the library held: a replay asks
for every episode of a page read from the sitemap, where the original run
skipped the stored ones.

Spotify matching tasks replay the saved catalogue query and market without
exchanging tokens or reading listening or account history. Replayed album
candidates have no linked library item because replay skips live-library
reconciliation.

For an artist enrichment task supply `--artist` instead of `--item`. For an album
job that bootstrapped an artist, use both to select just that artist's responses.
Export writes a new owner-only file and preserves the recorded ordering and body
availability. Keep it private. A local archive reference identifies a body on the
paired worker and does not grant the server access to the local file.

Replay uses the current built-in adapter, a reconstructed lookup context and
saved responses only. The resulting normalized values go into the private
report. It does not queue work, modify snapshots, or write library metadata.
Changed lookup inputs, an incomplete sequence or a missing body can prevent
exact replay. Supply the export's `context` object in an owner-only JSON file with
`--context` to review or correct lookup inputs. For a Spotify request that used a
market, this object accepts a non-secret two-letter `spotifyMarket`. The request
fingerprint still has to match. Do not put API credentials in the context.

For artist name lookups that used recording credits, replay checks the saved
Spotify track requests against the same ordered recording identifiers. If the
current recording set has changed, the private context may supply the original
`spotifyRecordings` entries with `spotifyTrackId` and `title`. Last.fm
corroboration reads currently credited recording titles in memory. The context
export omits the listening history. If the available evidence no longer
reproduces the saved lookup sequence, replay reports the mismatch.

Replay applies the album's saved match rejections. A complete replay with no
match or an ambiguous artist search records that outcome in the report.

Use `--native` to supply an explicitly prepared offline projection of retained
worker evidence. The owner-only JSON file has the export's `scope` and
`entries` with the saved `ordinal`, `requestKey` and `status`, followed by the
projected `contentType` and `text`. When the stored body uses a local archive,
include the exact opaque `reference` in the entry. A projection is an input for re-normalizing
the result and does not change what the job recorded. For an installed adapter,
export the responses and run its replay or mapping code in a process where
outbound network access is disabled.

### Commit a reviewed archived album replay

On macOS, a trusted operator can recover one failed local-worker album job
using its retained native responses and a separately reviewed, already fetched
group detail. Prepare an owner-only plan scoped to the original job, album, item
and attempt. Pin the original response IDs and body hashes, the independent
archive file and its scoped receipt digest, the adapter and projector, the
expected group, and the reviewed album and active source snapshots. Review the
plan and the scope of the independent receipt before recording the plan's digest.

```sh
pnpm --filter @repo/server exec tsx scripts/commit-archived-album.ts \
  --plan /private/reviewed-plan.json --sha256 REVIEWED_PLAN_SHA256 \
  --output /private/archived-replay-receipt.json
```

The configured database supplies the failed attempt and the album's current
state. The commit requires an unchanged active Spotify edition with the complete
ordered track sequence. The sandboxed adapter must consume every pinned response
in request order and reproduce the reviewed group. The command accepts native
archive evidence and maps it inside a read-only process with networking disabled.

A successful transaction writes the normal provider snapshot and metadata and
links a completed archived replacement to the original failed job. The original
status, error and response bodies remain available on that job. The replacement
records the independently reviewed detail's provenance and leaves live scrape
freshness unchanged. Repeat the same plan with a new receipt path to recover the
existing result without applying it again.

When the failed attempt already contains the group detail, use a version 2 plan
to pin that response's ID and request fingerprint within the original sequence.
Include the ordered artist lookups and the reviewed adapter result's digest.
The command checks the pinned active sources' titles and credits, any declared
edition dates, and an exact complete track sequence from at least one source.
It records the group detail as evidence from the original attempt.

Any replay plan can pin a response retained on the paired worker. Use the original
response ID and the file named by its local archive reference. The command checks
the saved receipt, size, digest, and the worker's request fingerprint, then maps
the body inside the sandbox. The original response stays a local receipt. The
replacement records the archive reference and fingerprints.

For a manually reviewed association with an original group detail, use a
version 3 plan and supply `--evidence-sha256` with the separately approved
evidence file digest. The plan pins that owner-only file and the exact original
detail ordinal. The evidence binds the decision digest, job, item, attempt,
album, group, linked edition anchors, and the original detail and reviewed
result digests. The operator verifies the underlying identity evidence before
authorising those digests.

The command keeps every original response in the replacement's provenance. The
sandbox passes the selected group reference and its one verified detail to the
adapter. The provenance identifies this as a reviewed group and lists the
original responses that were not replayed. The transaction checks that the
Spotify edition still matches the album's title, date, full credits, and
complete ordered tracks. An existing provider reference, override, snapshot,
or rejected group blocks the reviewed import.
