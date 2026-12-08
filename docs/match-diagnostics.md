# Match diagnostics

Open **Matches** in Tracks, Albums, Artists, Films or Subscriptions. Each table compares the library entry with the names, credits and identifiers recorded by its providers. Search for a library name, recorded name or identifier. Sort by a provider column to bring its recorded names together. Open a cell to inspect additional identities or the source behind it.

## Tracks

Use **Playability → No playable version** to find recordings you cannot play from Spotify in your library. **Any playable version** includes both direct matches and other confirmed versions of the same recording. Choose **Playable on this entry** or **Playable via another version** to see each separately. An album or playlist filter narrows the entries you see. A confirmed Spotify version on a different release still counts.

**Match status** checks the entry's own provider evidence. **Missing Spotify on this entry** includes releases without their own Spotify ID. When another version is playable, the Spotify cell links to it, and Play and Add to queue use that version. Both library entries keep their identities. Existing Missing Spotify bookmarks open with **No playable version** selected. Choose **Any playability** to include every entry missing a direct match.

**Unmatched recordings** requires the entry to have neither a direct Spotify ID nor Last.fm recording evidence. **No matches at all** also requires the Discogs album position to be empty. **Missing Last.fm** and **Missing Discogs album evidence** check the entry's corresponding provider evidence.

Combine a match filter with track filters such as artist, album, playlist and source, or with scrobble, date and duration ranges. Provider names, artist credits and recorded identifiers have their own autocomplete fields. Required, Any and Exclude use the same rules as Tracks Browse. Use **AI search** to build a query, or **Filters → Columns** to choose and reorder the table's columns. Drag column edges or use the arrow keys on a focused edge to resize them.

The Album column distinguishes release appearances of the same title. Spotify shows the imported recording or a saved album track with that Spotify ID. An ID can be available even when the provider title and credits are missing. Last.fm shows the actual artist and track names on the linked listens, including spelling variants. The Discogs column shows the track at the corresponding position in the linked release's stored Discogs track list. Its link opens the album's Discogs source.

Use **Change match** beside a single Last.fm name or in the cell's additional identities to choose the library track that should receive those listens. Check both identities before confirming. This moves the recorded name and its listening history. The library album and playlist entries keep their positions.

Track **Sources** also lets you search for and add an imported scrobbled name, keep one separate, or restore automatic matching. **Merge Last.fm names** moves all the recorded names together. The destination can be another Last.fm-only track.

Use **Merge** when a separate Last.fm record and an imported Spotify track should be one library entry. The review identifies the source and the track to keep. A confirmed merge carries over the source's recorded names and playlist memberships. The manual choice is used on subsequent syncs. Standalone Last.fm rows hidden from ordinary Browse remain available in Matches. Each of these changes is listed in **Tracks → History** with Undo; see [History and Undo](tracks-and-playlists.md#history-and-undo).

Track rows have a tick box; **Merge** in the bar under the table merges the ticked tracks in the background. **Possible duplicates** in the toolbar lists only the tracks that look like the same track, in groups. Each group's row holds **Merge**, **Keep separate** and an info icon with what Merge does; with rows of the group ticked, its Merge merges only those. The row says what speaks against merging when something does; the menu beside the toggle lists only the groups with nothing against them or only the others. Search, filters, sorting and columns work as they do without it. See [possible duplicates](tracks-and-playlists.md#possible-duplicates-and-keep-separate).

An artist filter on a merged artist reads as the artist it was merged into.

## Albums, artists and films

Open a provider cell to inspect its Sources row. Use **Find match** where provider search is available, or edit the provider identifier. A corrected identifier takes effect on the next successful lookup. Until then the table can still show the previous response. Albums also have a Last.fm listening column for the artist and release names on linked scrobbles. Use the album's Last.fm linking tools to correct a group.

For an album catalog that returns a title and artist list on the record itself, Matches can display those fields when the returned ID agrees with the snapshot’s selected catalog reference.

In Albums, **Google Custom Search (legacy)** shows the saved Rate Your Music title first. When the search title is incomplete, the selected release page’s archived heading can supply the full title and artist. If punctuation or the word “by” makes the split ambiguous, the diagnostic uses the album and artist fields saved with that heading. Open the cell details to see the selected release URL and any saved Metacritic match. When only a link survives, the cell shows the URL. Selecting a match opens the Sources row for the import that supplied it.

Where an album's confirmed Sonovault release has a Discogs master or MusicBrainz release group that the album lacks or holds a different one of, that provider's row shows it as a candidate, marked Sonovault, and its Sonovault row lists both values under Match review. See [Sonovault](album-providers.md#sonovault).

An authenticated candidate preview at `POST /api/v1/find-match/preview` reads the tracks for one explicit Discogs or Last.fm album identifier. It returns the provider title, artists, track count and up to 500 ordered tracks. The provider's request limits apply. Previewing preserves the album's current match.

For an incorrect album match, open the provider cell, choose **Mark incorrect**, and confirm the identifier. The decision is specific to that album and identity. **Match history** keeps the provider, identifier and date after a replacement arrives. The original snapshot stays available in Sources.

Long legacy RYM release URLs are shown as saved. The current web client requests exact rejection targets and history entries longer than 500 characters with `longRym=1` on the album diagnostics and rejection history endpoints. Validated RYM release URLs can be up to 2,048 characters after percent encoding.

Use **Refresh** in Sources to run a supported provider again. The lookup skips rejected identities. A different successful match becomes current. If the provider has no acceptable replacement, the earlier evidence remains marked incorrect. Google Custom Search is retired. Rate Your Music can be looked up with the indexed search provider.

Automatic Discogs searches skip editions that Discogs identifies as belonging to a rejected master. You can preview a specific edition and select it after verifying its track list. Rejecting a single edition leaves its sibling editions available. When a later compilation has more than twice the tracks on a verified Spotify album of the same name, automatic discovery leaves it for review.

Discogs also sends an automatic choice to review when two complete track lists of at least five recordings share no exact titles, fewer than half match as distinct titles after removing version labels, and fewer than half of the shorter list’s durations can be paired within ten seconds. It compares against the stored Spotify edition and allows different running orders. For a master, the master and its main release must both conflict. A reviewed selection of a specific release or master can still be saved.

Rejected legacy Metacritic links and ratings stay in source history. They leave the album's current links, Ratings, and rating filters. An owner can record an independently verified album URL through `POST /api/v1/albums/{id}/metacritic-correction`. The correction requires the exact archived rejection and preserves the observed URL and source evidence in Sources. The corrected link carries no rating or vote count.

Use `POST /api/v1/albums/{id}/metacritic-candidates` with `{ rejected }` to inspect indexed alternatives for an unresolved Metacritic rejection. Use the same `rejected` selector as the correction request. Each lookup uses one Serply request for up to ten results and returns `items` with the observed `title`, `description` and `url`. `indexedDate`, when present, is a date from the indexed result. The provider request limits apply. Review each identity independently before recording a correction.

For incorrect Last.fm listening associations, use **Unlink** on the scrobbled name. The album history records the previous link. Last.fm retains the listens and keeps the group unlinked across syncs until you choose another album or restore automatic linking.

## Subscriptions

Videos and podcast episodes use their provider IDs. The table shows the recorded title, channel or show and the native YouTube or Spotify identity. Select the item or its source to inspect the corresponding record.

## Decision record

Every manual matching decision is also written to `match_decision`, in the same transaction as the write it describes. The tables each feature already uses (`provider_reference_override`, `media_override`, the Last.fm link tables, `library_change`, `sonovault_track_candidate` and the others) stay the state that lookups and syncs read. The decision record is the history: one row per decision, with its own copy of what the matcher saw, so it still explains itself after the item is edited or the job's diagnostics are pruned. Rows are inserted and never rewritten, apart from the link to a later decision. Automatic matching writes no decisions.

A decision holds:

- **Subject**: the kind (`album`, `film`, `artist`, `track`, `scrobble-album`, `scrobble-track`, `similar-suggestion`), its ID, and the library's title, credits and year at that moment. A scrobbled name's ID is its normalised artist and name keys; no account name is stored.
- **Provider and step**: for example `discogs` and `album-lookup`, `spotify` and `artist-profile`, `spotify` and `track-search`. Decisions between two library records use the provider `library`.
- **Action**: `choose-candidate`, `enter-identifier`, `reject-match`, `restore-automatic` or `undo`. `no-match` is reserved for "no match at this provider".
- **Chosen identity**: the reference type and identifier chosen, entered or rejected, with the provider's title, credits and year where the action has them. A library record is named with `library-album`, `library-track` or `library-artist`.
- **Origin**: `job-candidates` (the candidates a job kept), `stored-candidates` (a review list, a tie or a suggestion stored outside a job), `search`, `identifier`, `bulk-review`, `current-match` (an action on the current match with no list to choose from), `unspecified` (the action does not say) or `unrecorded` (made before decisions were recorded).
- **What the matcher did**: the job and job item, the failure classification (`not-found` or `ambiguous`), a reason code, and the candidates the lookup kept. Fields the action does not know stay empty.
- **Details**: references to the rows the feature's own writer made (an override, a History change, a queued job) and short facts such as the previous identifier.
- **Who and when**, an optional note, and the later decision that replaced or undid it.

### Candidates

Candidates are stored with the decision as a list of at most 50, each with `rank`, `referenceType`, `externalId`, `title`, `credits`, `year`, `type`, `url`, `reason` (why the matcher did not accept it) and `plausible`. They hold catalogue fields only. When a request names the job whose candidates were listed, the server checks that the job looked that item up and copies its saved candidates: the shared `match.candidates` diagnostic when the lookup recorded one, otherwise the artist lookups' `artist.candidates`, an album lookup's `release.match` or the indexed search's `serply.search`. Fields those older lists lack stay empty.

A lookup that ends without a match can record the shared list as a job diagnostic:

```json
{
  "stage": "match.candidates",
  "evidence": {
    "reason": "year-mismatch",
    "candidates": [
      {
        "referenceType": "release-group",
        "externalId": "example-group-id",
        "title": "Example Album",
        "credits": ["Example Artist"],
        "year": 2013,
        "type": "Album",
        "url": "https://provider.example/release-group/example-group-id",
        "reason": "year-mismatch",
        "plausible": true
      }
    ]
  }
}
```

### What writes a decision

| Action                                                                                                         | Provider and step                                                 |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Saving an album or film identifier: **Choose** in Find match, **Save** on an identifier, the album Spotify URL | The identifier's provider, `album-lookup` or `film-lookup`        |
| Choosing an artist in Find match or saving an artist identifier                                                | The provider, `artist-profile`                                    |
| **Mark incorrect** on an album match, a Metacritic correction                                                  | The provider, `album-lookup`                                      |
| MusicBrainz Core choose and dismiss, choosing a live MusicBrainz recording                                     | `musicbrainz-core` `core-match`, `musicbrainz` `recording-lookup` |
| Series match Undo                                                                                              | `musicbrainz` `series-member`                                     |
| Spotify track search **Accept**                                                                                | `spotify` `track-search`                                          |
| TIDAL **Accept**                                                                                               | `tidal` `track-isrc-match`                                        |
| Sonovault **Accept** and **Reject**                                                                            | `sonovault` `track-lookup`                                        |
| Last.fm album names: Link, Unlink, Automatic, moving a name                                                    | `lastfm` `scrobble-album-link`                                    |
| Last.fm track names: Change match, Keep separate, Automatic, Merge Last.fm names                               | `lastfm` `scrobble-track-match`                                   |
| Choosing a Spotify track for a Last.fm suggestion                                                              | `spotify` `similar-spotify-match`                                 |
| Similar Tracks edition review and its undo                                                                     | The suggestion's source, `similar-edition-review`                 |
| Track merge and **Keep separate** in Possible duplicates                                                       | `library` `track-duplicates`                                      |
| Album merge and separating an edition, artist merge                                                            | `library` `album-merge`, `library` `artist-merge`                 |
| Playback version **Separate** and **Shown**                                                                    | `library` `playback-version`                                      |
| History Undo and Redo                                                                                          | `library` `track-change`, `album-change` or `artist-change`       |

Choosing a listed candidate and typing an identifier store the same identifier override. The request says which it was in an optional `match` object beside the identifier (`origin`, the `jobId` whose candidates were listed, the search `query`, and the candidate's title, credits and date as listed), and the decision keeps it. A request without `match` is recorded as a typed identifier.

Identifier overrides and album match rejections saved before the record existed have one decision each with origin `unrecorded`, their own user and time, and the library identity as it was when the record was created. A choice from a list and a typed identifier were stored alike then, so those overrides have the action `enter-identifier` whichever they were: filter on origin `identifier` for identifiers known to have been typed.

### Reading decisions

`GET /api/v1/match-decisions` lists decisions newest first. It takes `page` and `size` (up to 100) and the filters `provider`, `step`, `reason` (the matcher's reason code), `action`, `origin`, `subjectKind`, `subjectId` (with `subjectKind`), `from` and `to` (a date or a date and time; a plain `to` date includes that day). It needs the same owner session or API key as Find match.

```json
{
  "id": "example-decision",
  "subject": {
    "kind": "album",
    "id": "album_example",
    "identity": {
      "title": "Example Album",
      "credits": ["Example Artist"],
      "year": 2014
    }
  },
  "provider": "discogs",
  "step": "album-lookup",
  "action": "choose-candidate",
  "chosen": {
    "referenceType": "master",
    "externalId": "1001",
    "identity": {
      "title": "Example Album",
      "credits": ["Example Artist"],
      "year": 2014
    }
  },
  "origin": "job-candidates",
  "matcher": {
    "jobId": "example-job",
    "jobItemId": "example-job-item",
    "classification": "ambiguous",
    "reasonCode": null,
    "candidates": []
  },
  "details": { "overrideId": "example-override" },
  "note": null,
  "decidedByUserId": "example-user",
  "decidedAt": "2026-01-02T03:04:05.000Z",
  "supersededById": null
}
```
