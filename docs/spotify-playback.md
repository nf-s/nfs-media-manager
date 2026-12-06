# Spotify Playback

Optional in-app playback of library albums and tracks through a connected Spotify Premium account. It is off until connected from the player bar. The Spotify logo on its own line in a detail header opens the service; music titles open library details. Play buttons remain visible when playback is disconnected, with a connection explanation.

When Spotify substitutes a market edition for a saved track, the player keeps the library link when Spotify confirms the substitution. For playback started elsewhere, the player can also open a saved edition when Spotify's recording code, album title, track title, duration and ordered artist credits identify a single library track. Artist names in the player open the artist inspector. A name without a resolved artist ID opens an in-app artist search.

When stored evidence identifies the playing track’s release, the player shows its catalog title and links to its album page. An album outside the library keeps its Add action. This lookup uses local data, including retained Spotify track-search responses. Opening the album can request missing details from Spotify. If the evidence identifies multiple releases, the player leaves the album unresolved.

## Turning it on

1. Configure Spotify and its redirect URI as described in [Spotify albums and CSV imports](spotify-album-imports.md#account-setup).
2. Choose **Connect Spotify** in the player bar at the bottom of the app. Spotify asks for consent, then returns to the app. The bar's prompt can be dismissed; **Player** in the sidebar foot brings it back.

Connecting requests the read-only [library and playlist scopes](spotify-album-imports.md#account-setup) plus the playback scopes `streaming`, `user-read-email`, `user-read-private`, `user-read-playback-state` and `user-modify-playback-state`, and `user-read-recently-played` for the account's play history. Playback works without the play history; it is used only to [move the queue past what Spotify played](#picking-the-queue-up-again) while the app was not following the device. A connection made before the play history was requested shows **Play history: Not allowed** under **Play on → Connections**; **Allow** repeats the consent with it. **Turn off playback**, under **Play on → Connections** in the player, reconnects without the playback scopes, keeping the library and playlist scopes and, if it was granted, [permission to change playlists](tracks-and-playlists.md#adding-an-album-to-a-playlist). Connecting from **Imports → Spotify** keeps whichever access is already granted.

Requirements:

- A Spotify Premium account. Playing in the browser and controlling other devices both need it.
- The Spotify developer app must allow the Web Playback SDK, and in development mode the account must be on the app's user list.
- A browser that supports protected media in a secure context (HTTPS or `localhost`). Other devices can still be controlled when the browser cannot play.

## Using it

- **Grid tiles** show a visible play button over the artwork. Album and track list/table views also show play controls, and album/playlist track tables use the same controls. Queue actions remain available when playback is connected.
- **The album drawer** has **Play** and **Add to queue** in its heading. In **Tracks**, a track number starts playback from that row using the table's search and sort order, and each row can queue the single track. Returning to this source reopens Tracks with those settings.
- **Playing from a view:** starting playback from a browse view or playlist keeps that view as the playback source, with its filters and sort order. Playback continues through the source even after navigating away or changing the visible view. Starting from another view replaces the source. Unmatched tracks are skipped.
- **The player dock** is always at the bottom once playback is connected: current track, shuffle, previous, play/pause, next, a seek bar, the queue, the device, volume and a link to the track in Spotify. Track, album and artist names open their stored details, including items outside the library. Opening a known Spotify album with missing details requests that album. The book beside a track or album adds that item to the library. On phones the dock is a mini-player above the tab bar that opens the player in the same drawer as details: it covers the mini-player and tab bar, and closes by swiping down from its header, Close, Escape or a tap outside.
- **Queue.** Playing or queueing a whole album keeps it as one entry. The album finishes before later additions play. Under **Playing** or **Queued**, open the album’s three-dot menu and choose **Expand to tracks** to edit individual songs in disc and track order. Expanding the playing album keeps the current song at its position and puts its remaining songs at the front of the queue. Use the move buttons or drag another album between them. **Back to source** reopens the saved view.
- **Next from** lists up to ten upcoming entries from the source. To edit the songs of an upcoming album, choose **Move to queue**, then **Expand to tracks** from its menu. When dragging between the lists, a line shows where the row will land.
  - **Skip to** (the play button) starts that track now. The source tracks listed before it are passed over; the manual queue is kept and plays after it, then the source carries on.
  - **Move to queue** puts the track at the end of the manual queue; dragging it onto the queue puts it where it is dropped. The source then goes on without it.
  - The arrows and dragging reorder the upcoming tracks. The source is read in its own order again after the tracks that were moved.
  - **Remove** takes the track out of the source for as long as that source plays, also when shuffle is turned on afterwards.
  - A queued entry cannot be dragged into **Next from**, which lists the source's own tracks. Turning shuffle on or off draws the upcoming tracks again, so an order made by hand is not kept; tracks moved to the queue or removed stay out.
- **Spotify Connect.** Starting playback on a controllable external Spotify device gives the server responsibility for the queue. With a native Spotify album, it can add the first queued track during the final album song. For other sources, tracks Spotify has already accepted play before later additions.
- **Buffer.** Play now starts Spotify’s album context. For an album reached from the app queue, the server adds one song near the end of the current song so you can still edit the order. For track lists it aims for ten upcoming tracks and tops up when five or fewer remain. It continues after the last Media Manager page closes. Pausing the device pauses additions.
- **Starting something else.** Spotify keeps its queue when new playback starts and plays it before the second track of what was started. Starting an album or track on a managed device therefore first skips the tracks Media Manager added to Spotify’s queue that have not played, then starts. Each skip is a **Next** on the device, so with a full buffer the start takes a moment longer. Entries added in the Spotify app are not skipped: they, and Media Manager tracks queued behind them, play before the second track.
- **Leave queue.** Open the queue and choose **Leave queue** to return control to Spotify. This discards the remaining Media Manager plan and stops future server additions. The current track keeps its position. Tracks Spotify has already accepted can still play and can be removed in the Spotify app.
- **Reloading and reopening:** the queue, the source, the device and the playing position are saved for the signed-in account, with no time limit. A page that is reloaded, or opened later on any computer or phone, picks them up. Music in a browser stops when its page closes or reloads, so there is nothing to rejoin there: the track is shown paused where it stopped, also after a reload of the page that was playing in **This browser**, and **Play** carries on from there.
- **Reopening.** On a managed Spotify device, the dock picks up the server’s latest queue and the track currently on the device. A [Sonos room](sonos.md#closing-every-page) plays the batch loaded by its driver. Reopening the app checks the room and resumes managing its queue when the saved playback can be identified.
- **Several open copies.** Signed-in browsers share the queue and source. One browser at a time saves edits. A browser taking over the edit lease leaves server-managed playback running. Pause, resume, seek and volume work from any copy. For a Sonos room, the browser with the lease also runs its queue.
- **Shuffle** is remembered in the browser for track lists and playlists. It shuffles the remaining entries in the source and keeps the manual queue in order. Whole albums stay together. Starting from an album’s track table plays the selected tracks in order. Turning shuffle on for that source shuffles the remaining tracks and keeps the browser’s remembered setting for other lists.
- **Play on:** **This browser** or any device Spotify lists for the account, then the account's [Sonos rooms](sonos.md), which play through Sonos and are chosen the same way, and the Spotify and Sonos connections. Playback that another app moves to a different device is followed there as soon as this browser stops playing, so controls always go to the device that has the playback. When that device goes quiet, the device chosen here is the target again.
- **Playback started elsewhere:** when the account is playing on another device, for example from the Spotify app on a phone, the dock shows that track and controls that device: play/pause, previous, next, seek and volume. Playing an album here then plays it on that device; choose **This browser** to move it. Queued items do not start on their own after playback the app did not start: press **Next** or play one from the queue. Paused playback on another device is not picked up while the app is open, unless that device [has moved on from a track kept here](#picking-the-queue-up-again); a page opened on a saved session shows what its device holds, also paused.
- **Devices apps cannot start:** Spotify marks some speakers, TVs and receivers as restricted and accepts no commands for them. Playback there is shown with the transport, seek bar and volume disabled, unless a [Sonos connection](sonos.md) controls it; a Sonos room is then also started from here, through Sonos. Nothing new can be started on any other such device: playing an album or track, or a queue entry, is refused with a message and the device keeps its playback. It plays the tracks that were sent with the current one before the playback moved there; queue changes made after that reach it only once playback is started again on another device. **Play on** moves the playback to a device this app can start. A speaker that a Spotify app plays to over Spotify Connect is typically restricted.

Albums and tracks without a valid Spotify album URL or track ID show a disabled play button explaining that no recording is available.

Playing a recommendation in a track’s **Similar** tab saves that list as the source. The selected row plays first. The manual queue takes priority, then playback continues with the playable recommendations. **Back to source** reopens the originating Similar tab. Playing from a different source replaces the list.

## Playback diagnostics

The owner or an agent with an active owner API key can read `GET /api/v1/playback/diagnostics` on the application origin. To investigate a report, find the `requested` event around the reported time and follow its `attemptId`. Each tap gets its own ID, including repeated taps on the same track.

The timeline records the client time and server receipt time, platform, requested recording’s Spotify catalog ID when available, source, local or external target, SDK activation and device readiness, command outcome, and observed playback or queue advancement. A Spotify command can succeed before the device confirms playback. For Similar Tracks, the source index is zero-based and the originating track is identified by its library ID.

Events with the stage `connect` describe the server-managed queue, outside any tap:

- The server records one when it stops running a queue, with the reason: `start-context` (the device did not report the started album as its context within 12 seconds) or `start-track` (it reported a track that is none of those sent), `no-device`, `other-device`, `no-track`, `restricted`, `unsupported` (shuffle is on in the device), `context-changed`, `unknown-track` (the device plays something the queue did not give it), `queue-unconfirmed` (an added track never appeared in Spotify’s queue), `unavailable` or `command-failed`.
- A start records `leftovers` with `queued`, the number of tracks it skipped in Spotify’s queue. No event means no tracks were on record.

The hosted app keeps the newest 500 events per account for up to seven days. Browsers send events in small batches and retry temporary network failures while the page is open. Closing a browser while it is offline can leave its final events unreported. See [API access](api-access.md) for authenticated reads.

## How it works

`POST /api/v1/spotify/playback/token` (authenticated, same-origin) returns the account's access token and its expiry. The server refreshes it through the Spotify request gate when it is within a minute of expiring. The refresh token, client secret and PKCE verifier never leave the server. The browser keeps the access token in memory only and asks again shortly before it expires. The endpoint answers 422 unless the stored account has every playback scope.

The browser then talks to Spotify directly:

- The Web Playback SDK script loads from `sdk.scdn.co` only when playback is connected. The browser registers as a Spotify device named **Media Manager** the first time it plays or is chosen as **This browser**, not when the page loads.
- Direct transport commands and device listings use Spotify’s player API. The server reads the selected Connect device and its queue, refreshes the account token and appends tracks through the Spotify provider request gate. A visible page also observes the device to update the dock. The browser SDK supplies playback state for **This browser**.
- If Connect reports a different track ID without linking it to the requested track, the server checks the requested recording in the account’s market. It recognises the returned ID in the queue. For a playing track it can also verify a matching recording code or, when a code is missing, identical title, artist credits and duration. The saved queue keeps the requested library entry.

The [playback engine](../apps/web/utils/playback-engine.ts) handles user commands, browser playback and Sonos. The [Connect queue service](../apps/server/src/services/spotify-connect-queue.ts) reconciles the external device with the saved plan. It records each append before sending it and checks Spotify’s queue before sending another. The [playback provider](../apps/web/components/playback-provider.tsx) exposes the player to the shell and dock.

### The shared session

The server keeps a revisioned record for each signed-in user and a lease for the page editing it. A page calls the authenticated, same-origin endpoint `POST /api/v1/playback/session` with its page ID, browser name, revision, and any edits it wants to save. The endpoint

- gives the caller the lease when it is free, already the caller's, or asked for with `claim`, and renews it for 12 seconds;
- saves the state when the caller holds the lease and its revision is the stored one, which adds one to the revision;
- returns the stored state when the caller's revision is not the stored one.

`POST /api/v1/playback/session/release` gives the lease up as a page closes, with a last save when it fits in the request a closing page may send.

A page asks every three seconds while something plays and every eight while nothing does. A page waiting for a room list checks the shared session every second. A hidden driver keeps its lease while running a playing queue. A page asks again when it becomes visible. A driver that stops asking lets its lease lapse, and the next page to ask becomes the driver. The driver saves 400 ms after a change and the playing position every ten seconds. A follower shows the shared queue. It can read Spotify playback directly. For Sonos it displays the driver’s room, playback and volume reports. Room menu requests from any page go through the driver and concurrent requests share one result. A queue command or Sonos control on a follower first asks for the lease with `claim`, restores the stored state and then runs. Browsers allow audio only from a click on the page, and that exchange outlasts the click, so **This browser** chosen on a follower unlocks its audio before the exchange.

The saved state holds the queue, the current item, the tracks the device was given and how far it is in them, the device, shuffle, the last reported position, and the source as its query, its progress and up to 50 upcoming tracks. On a Sonos room it also holds how much of the playing track has been heard, for [scrobbling](sonos.md#scrobbling-to-lastfm). A page that takes it over reads the device once. If the device is on one of the tracks it was given, the queue is advanced to that track and nothing is sent. The session records which tracks Spotify accepted into its queue ahead of the source. If a page closes while an addition is in flight, the session also keeps the possible new order. Seeing the added track on the device can confirm that Spotify received it. When either order could explain the track on the device, items that may still be due stay in the app queue. If the device plays something else, the queue and source are kept and that playback is shown. The source's entries are read again from the API as they are needed.

A tab keeps a second ID in its session storage, the same after a reload, so that a saved session playing in **This browser** can tell whether that browser is this tab. A tab that was the driver when it was reloaded asks for the lease back as it loads.

In Cloudflare a per-user `PlaybackSessionStore` Durable Object persists the shared session, Connect queue progress and its next alarm. The alarm can wake the object when no page is open. The Node development server uses an in-memory store and timer. Closing a page releases its edit lease. Explicitly leaving calls `POST /api/v1/playback/connect/leave` for that run. Other pages read the new revision on their next exchange.

The store also keeps the URI and title of each track a queue added to Spotify that had not played when that queue ended or was replaced, up to 40. Spotify has no request that removes a queue entry. A start on a managed device calls `POST /api/v1/playback/connect/leftovers` before its play command. The call ends the running queue, so the server adds nothing more, and returns those tracks once. The page reads Spotify’s queue and sends one **Next** for each leading entry that is one of them, matched by URI, or by title for a track whose URI is nowhere in Spotify’s queue because Spotify lists another recording, and stops at the first entry that is not. One start sends up to 40 skips when several queues ended with no start on a managed device between them. The page sends the skips because its player commands go straight to Spotify; the server’s Spotify requests are spaced 1.5 seconds apart. If the call or the queue read fails, the start goes ahead without skipping.

### Picking the queue up again

The device keeps the tracks it was given, so the music can be carried on from the Spotify app while this app is closed, asleep or not reading the device. The player then works out where the queue has got to, without sending anything to the device:

- **The device still holds the tracks.** It is followed from the track it has reached, and the queue and source continue from there. This is the check described under rejoining, and it is also made by a page that stayed open: after 90 seconds without a read of the device, which is what a computer that slept looks like, and when a device that had stopped reporting is reported again.
- **The device stopped reporting.** Spotify forgets a paused or closed device after a while. The item is kept, shown paused where it was last seen, together with the tracks the device was given. When Spotify reports that device playing again, or paused on a later one of those tracks or on other music, it is picked up as above. Until then **Play** starts the kept item where it stopped.
- **The device holds something else, or nothing.** The player reads the account's play history once, `GET /v1/me/player/recently-played` with the time the session was last saved, and takes the tracks of the queue that Spotify played since, in order, as played. The first track not played becomes the current one, shown from its beginning, or stays due next when other music is shown. A list the device played to its end needs no history: the queue goes on after it.

The play history needs the `user-read-recently-played` permission. When Spotify refuses the read, it is not asked again until the page is reloaded, and the saved track is kept. The history holds at most the last 50 tracks and no podcast episodes. Tracks are matched to the queue by URI, then by title, because Spotify may have played another recording.

### Sources

A loaded Track can start while Browse is counting. The queue reads more matching tracks in view order while the count is unavailable. Shuffle across the full result and saving the source to the shared session wait until the count or the final page establishes the total. The source belongs to the shared player, so leaving its page does not dispose it. The source captures the view's query and ordering when playback starts; stored library pages and album tracks are loaded as needed for playback and the upcoming list. This reads existing metadata and does not trigger scraping or playlist imports.

A shuffled track list picks tracks spread over the whole list, so it does not read a page for each. The player draws every track it still wants ahead (up to 30) from different rows and reads them in one request, `GET /api/v1/tracks/positions`, which takes the view's query and a comma-separated `positions` list of at most 50 zero-based positions and returns `{ items: [{ position, item }] }`. Rows without a Spotify recording are dropped and another round is drawn for the shortfall; tracks already read are shown as upcoming while that round is read. A list played in order, a playlist and the album library still read pages.

## Failures

Playback can continue while another library update holds the database write lock. The player retries saving track details in the background. If it still cannot save details for the current track, its notice offers **Retry**.

- **Spotify disconnected:** the token endpoint or Spotify rejected the account. The dock offers **Reconnect**, which repeats the playback consent.
- **A start the device ignores:** Spotify can accept a request to play and then start the track the device already held from its beginning. That track stays shown as what is playing and **Playback did not start** is reported; the requested item is not shown over other music, and the request is not sent again until it is asked for again. The start is judged by what begins on the device after the request:
  - The track this page last saw the device play, which a page that takes the session over reads as it does so, is the earlier playback.
  - For an album, a track outside the album's context is not the album. This needs no earlier look at the device, so it also holds on a page opened while the device was idle.
  - For a track, any other track that begins could be another recording of it, so the player asks Spotify once which recording it plays for the requested track in the account's market (`GET /v1/tracks/{id}?market=from_token`). The track that began is the requested one when it has that URI or the same name. Otherwise the start was ignored, also when the track is one of those sent after the requested one.
  - When Spotify plays no recording of the requested track there, or cannot be asked, the track that began is accepted, which is how the next track sent starts after one that cannot be played.
- **Other errors** (Premium required, device unavailable, rate limited, playback did not start) appear above the dock with a Spotify icon. The queue is kept.
- A command is not retried, except on this browser's own device: Spotify can answer that the device does not exist for a few seconds after the browser registers, so a start or a move to it is tried again every 700 ms for about four seconds before **That device is not available** is reported. Three state reads in a row that fail, or that report no playback, stop following the device: an item that had not finished is kept, shown paused where it was last seen, and **Play** starts it there. A failed background check for playback elsewhere is not reported; the next check repeats it.

## Limits

- The session is shared by asking the server, not pushed: another copy shows a change within about three seconds while something plays and eight while nothing does, and a hidden copy when it is shown again.
- Server buffering requires an active, controllable external Spotify device with ordered playback. The server observes the device while paused or unavailable. It stops managing playback when it observes a switch to unrelated music or another device. Closing **This browser** stops the browser player. A Sonos room can play up to ten previously loaded tracks.
- Rejoining decides from what Spotify reports: the playing track, its context and position. The Web API does not say whether the device's tracks were replaced by the same ones, so a queue started again elsewhere with the same tracks, further along than the saved track, is taken for the saved one. Moving back in the queue on the device (Previous, or seeking back more than five seconds in the saved track) counts as other music.
- Browser-driven playback can briefly see an older lease after another copy takes over. Server-managed Connect sessions serialize native queue additions for the account.
- An album start that the device answers with a track of that same album, begun from its start, is taken for the album unless this page had seen the device on that track. Spotify also starts an album at another track when shuffle is on in the device, so the track alone does not tell.
- A start is judged by a track beginning from its start. A device that answers by carrying on in the middle of what it held is reported with **Playback did not start** after ten seconds.
- Every browser registers a Spotify device named **Media Manager**, so another browser's player appears under that name in **Play on**. A copy that has not played or been chosen as **This browser** is not registered yet and is not listed in the others; choose **This browser** in that copy instead.
- Browser-driven playback relies on the device being observed near the end of its batch. The Connect server follows its own alarm schedule and never issues a background Play command to restart a stopped device.
- The play history lists what Spotify counted as played; which tracks it lists and how soon is Spotify's decision, and a track missing from it stays in the queue. A title that occurs twice among the tracks given can be matched to the earlier one. It is not read for an album played through Spotify's album context.
- A saved session is kept until it is replaced; there is no expiry.
- No repeat control.
- Whole albums with a Spotify album ID play in release order. A source entry with only track IDs uses its stored playable tracks. Playing a specific row of an album’s track table keeps the selected table order.
- Playback started elsewhere is shown as Spotify reports it. The app stores catalog summaries from current playback and eligible queue and recovery results. It leaves device details and play times in the playback session and uses the app queue for what is shown next. A change made on another device shows within three to five seconds.
- Spotify’s Web API can append to the native queue. Reordering or removing an item in Media Manager changes the unsent portion of the plan. Entries already accepted by Spotify can still be heard in their original order.
- Expanding an album started in Spotify’s native context lets you insert music between its songs. Spotify retains the original songs in that context. If the player first sees the album on its last or only song and cannot distinguish the device’s queue from Autoplay, it leaves the device’s queue alone.
- Tracks left in Spotify’s queue are skipped only by a start on a managed Spotify device. A start in **This browser**, a start on a device the server does not manage and **Leave queue** leave them, and Spotify plays them before the second track of what is started next. A skip that fails part-way leaves the rest. A device may sound the beginning of a skipped track.
- If Spotify reports an ambiguous native queue, the server waits for evidence of what played. A lost response to an append can delay further additions while the server verifies the order.
- Tests use a fake SDK player and fake Spotify responses. Audio, the consent round trip and phone browsers are not covered by automated tests.

## Verification

```bash
apps/server/node_modules/.bin/tsx --tsconfig apps/web/tsconfig.test.json --test apps/web/utils/playback.test.ts apps/web/utils/playback-source.test.ts apps/web/utils/playback-engine.test.ts apps/web/utils/player-client.test.ts apps/web/utils/spotify-player-api.test.ts apps/web/utils/album-links.test.ts apps/web/components/play-controls.test.tsx apps/web/components/player-dock.test.tsx apps/web/components/player-connections.test.tsx
pnpm --filter @repo/server exec vitest run src/services/__tests__/spotify-oauth.test.ts src/routes/__tests__/spotify-imports-api.test.ts src/services/__tests__/playback-session.test.ts src/services/__tests__/spotify-connect-queue.test.ts src/cloudflare/playback-session-store.test.ts src/routes/__tests__/playback-api.test.ts
```

References: [Web Playback SDK](https://developer.spotify.com/documentation/web-playback-sdk) and the Web API [player endpoints](https://developer.spotify.com/documentation/web-api/reference/get-information-about-the-users-current-playback).
