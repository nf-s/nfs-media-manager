# Two-way sync of Spotify playlists

An imported Spotify playlist the connected account owns or collaborates on can be added to in the app. An addition is not sent to Spotify when it is made: it is stored as a pending addition, shown at the end of the playlist's stored copy at once with Undo, and sent by the playlist's sync, the same `spotify-playlist-import` job that imports Spotify's changes. Everything else still flows from Spotify to the app.

Out of scope: removing from or reordering a Spotify playlist, creating or renaming Spotify playlists, and adding to Liked Songs. Library playlists ([playlists](playlists.md)) keep their own additions and have no Spotify side.

The work is built in five stages. Stage 1 is storage and the pending-addition service (SYNC-01 to SYNC-12); stage 2 the sync's export (SYNC-13 to SYNC-20); stage 3 the add actions (SYNC-21 to SYNC-23); stage 4 the playlist detail (SYNC-24 to SYNC-27); stage 5 the retirement of the addition jobs (SYNC-28 and SYNC-29).

## Storage and pending additions

- SYNC-01: `playlist_pending_addition` holds one row per added track, or one row for an album whose track list is not stored with a Spotify ID for every track: `playlist_id` (cascade), `sequence` (the order added), `media_item_id` (the library recording, null for a track with none or an album not yet listed), `spotify_track_id` (null only for an album not yet listed), `album_media_item_id` and `spotify_album_id` (the album an addition came from), `batch_id`, `duplicates` (`skip` or `again`, the choice in force when it was added, so a later change of the setting does not alter rows already waiting), `state`, `membership_created`, who added it and when, and for sending: `attempt_job_id`, `attempted_at`, `held_before` (copies of the track the playlist held just before the attempt), `sent_job_id`, `sent_at` and `error`. Indexes serve reads by playlist and state in the order added, by batch, by recording and by Spotify track.
- SYNC-02: `playlist.duplicate_policy` is `skip` (the default), `again` or `ask`, validated by the shared schema.
- SYNC-03: A row's `state` is `pending` until the sync decides it, then `sent`, `skipped` (a duplicate under Skip duplicates) or `not-sent` (with the reason in `error`). Rows that were sent, skipped or not sent stay as the record of the addition.
- SYNC-04: Only a playlist with `source = 'spotify'`, a Spotify ID and `spotify_editable` accepts additions, and only while the account is connected with playlist changes. Liked Songs, a public playlist imported through a public source and a listed playlist that was never imported are refused with a 422.
- SYNC-05: Adding one track, several tracks in order, or an album writes the rows in one transaction and returns PL-14's result: `added`, `skipped`, `repeated` and `batchId`. It makes no Spotify request and creates no job. An album whose stored track list has a Spotify ID for every track becomes one row per track in album order; otherwise one row for the album, which the sync lists and expands.
- SYNC-06: Duplicates are decided from the stored copy only, never by reading Spotify. A track is held when the copy holds its recording or its Spotify track; a pending row counts as held, and so does a not-sent row, which stays in the copy until it is removed. Under `skip` held tracks are left out and counted in `skipped`, and a track repeated within one addition is held by its first copy. Under `again` everything is added and held tracks are counted in `repeated`. The caller passes the choice; without one the playlist's setting applies. Under `ask` without a choice, an addition the copy partly holds adds nothing and returns the SYNC-07 check; one the copy does not hold is added at once, as PL-22 does.
- SYNC-07: The check of an addition returns `total` (null for an album whose track list is not stored), `present` (how many the copy holds) and the title and creator of the first five held tracks. It adds nothing.
- SYNC-08: Undo removes a batch's rows, and cancel removes one row, if no sync has sent or attempted them; both wait in the interactive catalogue write queue, as adding does, so they never interleave with an import's publish; rows sent or attempted stay, and the result counts what was removed and kept. A membership row an addition created is removed with it only when nothing else holds the track in the playlist: no other unskipped addition and no entry of the latest import.
- SYNC-09: A Spotify playlist holds at most 10,000 tracks. An addition that would take the stored entries plus waiting pending rows past that is refused with a 422; an album not yet listed counts as one.
- SYNC-10: `PUT /api/v1/playlists/:id/duplicate-policy` takes `{ "duplicatePolicy": "skip" | "again" | "ask" }`, needs a signed-in owner and returns the playlist summary. Playlist details and settings responses carry `sync.duplicatePolicy` and `sync.pendingAdditions` (rows waiting to be sent). Browse and the device feed omit both fields and keep the same next scheduled time.
- SYNC-11: Each added track with a library recording is in the stored copy at once: a `playlist_item` membership row is written where there is none (`admits_to_library = false`, so the track stays outside the library until an import admits it), and `playlist.snapshot_id` is not changed. A track with no library recording appears after the sync's import.
- SYNC-12: The stored copy lists pending and not-sent rows after its last stored position, in the order added, with the time added. A reader tells them apart by `pending_state` (`pending` or `not-sent`; null for a stored entry), and the playlist detail gives a track entry `pendingState`. Such an entry counts as a member for Browse filters, Appears in and Play. A playlist with no pending rows reads exactly as before.

## The sync

- SYNC-13: The sync reads the playlist's header; if Spotify's version differs from the stored one it imports the playlist as before, keeping pending rows and numbering them after Spotify's entries.
- SYNC-14: The sync resolves each pending row against the copy it has just brought up to date: under `skip`, a track the copy holds is marked skipped; a row from an earlier attempt whose answer was lost counts as sent when the copy holds more copies of the track than `held_before`; a track that no longer has its Spotify identity, a playlist that is no longer editable, or a total past 10,000 marks the row not sent with the reason. An album row is expanded from Spotify's album track list first.
- SYNC-15: The sync sends the remaining rows in the order added, at most 100 per request, through the Spotify request gate. Each request's rows are marked attempted before it and sent after its success. A cancelled job stops between requests.
- SYNC-16: After sending, the sync reads the header again. Keep the confirmed version when it matches the last POST, the total increased by the number sent and each accepted track has a local recording. Otherwise clear the stored version so the next sync imports the complete playlist, including any newly listed album tracks without a local recording. Accepted rows stay sent even if confirmation fails.
- SYNC-17: A failed request fails the job with its error. Unsent rows stay pending and visible; nothing retries by itself. A 429 leaves the rows pending.
- SYNC-18: A playlist with pending rows is due about five to ten minutes after its last addition, whatever its schedule, so a burst of additions is sent together. Sync now sends them too.
- SYNC-19: Every Spotify response is stored with the job, and the job records what started it: the schedule, Sync now or pending additions.
- SYNC-20: Sending K additions to a playlist Spotify has not otherwise changed takes 2 + ⌈K/100⌉ requests, whatever the playlist's size.

## Adding

- SYNC-21: Adding a track or album to a Spotify playlist from any entry point writes pending additions (SYNC-05), with PL-23's result line, **Open playlist**, **Undo** for a new batch and **Dismiss**. Undo reports how many additions it could remove when some have already been attempted.
- SYNC-22: The playlist's Duplicates setting decides held tracks when adding; Skip duplicates is the default. Under Ask each time the PL-22 step asks from the stored copy, including pending additions, before anything is written.
- SYNC-23: Recent destinations (PL-27) include playlists with pending additions.

## Playlist detail

- SYNC-24: The Sources tab's Sync section has a **Duplicates** select after **Schedule**: Skip duplicates, Add again, Ask each time. It is shown for playlists that accept additions.
- SYNC-25: The Sync section has a fact row for pending additions and shows the latest sync with the shared job status indicator.
- SYNC-26: In Table, List and Grid, group **Not sent** then **Pending** after the other tracks under every sort and search. Count the matching entries in each group and keep the chosen order within each group. Use a table group row or a Section heading. Show the failure reason with the track and in More. Pending shows when the tracks will be sent and offers **Sync now**.
- SYNC-27: **Remove from this playlist** in More cancels an unattempted addition (SYNC-08). Entries without a listed recording can be removed from Sources under the same rule. Show sync progress and allow cancellation while queued or running.

## Retiring addition jobs

- SYNC-28: Once no `spotify-playlist-add-track` or `spotify-playlist-add-album` job is queued or running, retire both runners and their retry reads. Keep past jobs and responses as history. Refuse to replay an interrupted addition.
- SYNC-29: The playlist and track documentation describes additions as pending additions sent by the sync.
