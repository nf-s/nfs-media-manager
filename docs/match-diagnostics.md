# Match diagnostics

Open **System → Matches** and choose Tracks, Albums, Artists, Films or Subscriptions with its **Library** select. Each table compares the library entry with the names, credits and identifiers recorded by its providers. Search for a library name, recorded name or identifier. Sort by a provider column to bring its recorded names together. Open a cell to inspect additional identities or the source behind it.

## Tracks

### Spotify releases

Open **Review matches** in a track’s **Overview → Albums** or **Sources → Album**. To work through unresolved releases, open **System → Matches** with Tracks selected and choose **Spotify releases**. The list shows each release once, with the releases affecting the most library tracks first.

If opening a track’s album or choosing **Add to library** stops at a Spotify release conflict, choose **Review matches** there. A list row opens the comparison directly. **This album** marks the record you tried to add. **Cancel** keeps the current view. After **Use this album**, a track link or list row opens the chosen album. An Add from album detail stays on the original album. Follow the chosen album’s link if it differs, then choose **Add to library** if it is still outside your library.

After a manual album merge, **Add to library** on the album you kept accepts the other claims from that merge while they remain its outside editions. This adds only the kept album. It leaves the edition records and Spotify links intact. An additional claimant, a protected match or undoing the merge can require review again.

Expand the track counts to see which tracks use the release. Compare the albums, their dates, track lists and library status. **Sources** opens the stored evidence. A Spotify URL copied by the MusicBrainz ID pass comes from the same selection as the ID. A catalog observation alone does not establish the correct edition.

When one album was manually matched to this exact release, you can confirm that album with **Use this album**. Choosing another record would override the manual match, so it stays disabled. If manual choices disagree, check **Sources** on the marked albums before choosing.

**Stronger evidence** identifies a single album with a direct Spotify reference and a Spotify observation or snapshot when the other matches rely on copied MusicBrainz IDs alone. If albums independently share a barcode, the comparison flags the shared barcode and omits the stronger evidence label. It ignores leading zeroes and codes copied by the MusicBrainz ID pass. No album is preselected.

Select the album and choose **Use this album**. The choice applies to that exact Spotify release across tracks. It leaves albums, editions, track lists, listening history and library membership intact. **Add to library** remains a separate step. You can **Undo** the choice in the notice or in Album History.

If the evidence is insufficient, **Cancel** leaves the issue open. **Review hidden album** shows the hidden record without restoring it. A protected choice, rejection or conflicting identifier blocks the change. Check the indicated Sources or History before trying again. A new competing record requires another review.

### Track matches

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

Select **Needs match** to review the latest unresolved lookups. Filter by provider and reason, then open an item to compare its identity with the saved candidates. Choosing a candidate shows the reason for review before confirmation and moves to the next result. The failed job and the provider's **Sources** row also show saved candidates without a new search. **Search again** requests new results. **Preview tracks** requests the track list for a supported album candidate without changing the match.

**No match at this provider** takes the item out of review and blocks further lookups at that provider. In **Decisions**, open the item and select **Reopen** to allow another attempt. Reopening does not start a job. Each decision keeps the library and selected identities, its origin, and any candidate evidence the failed job supplied, even after the job's logs expire.

For ambiguous artists, **Choose recording matches** is available only where library track credits point to a single candidate. Open the row for the supporting recordings. Each selection is checked again before its artist job is saved. The batch stops at the first unconfirmed request.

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
- **Action** records `choose-candidate`, `enter-identifier`, `reject-match`, `no-match`, `restore-automatic` or `undo`. An active `no-match` blocks that provider for the subject until reopened.
- **Chosen identity**: the reference type and identifier chosen, entered or rejected, with the provider's title, credits and year where the action has them. A library record is named with `library-album`, `library-track` or `library-artist`.
- **Origin**: `job-candidates` (the candidates a job kept), `stored-candidates` (a review list, a tie or a suggestion stored outside a job), `search`, `identifier`, `bulk-review`, `current-match` (an action on the current match with no list to choose from), `unspecified` (the action does not say) or `unrecorded` (made before decisions were recorded).
- **What the matcher did**: the job and job item, the failure classification (`not-found`, `ambiguous`, `needs-review` or `no-identifier`; see [unmatched lookups](#unmatched-lookups)), a reason code, and the candidates the lookup kept. Fields the action does not know stay empty.
- **Details**: references to the rows the feature's own writer made (an override, a History change, a queued job) and short facts such as the previous identifier.
- **Who and when**, an optional note, and the later decision that replaced or undid it.

### Candidates

Candidates are stored with the decision as a list of at most 50, each with `rank`, `referenceType`, `externalId`, `title`, `credits`, `year`, `type`, `url`, `reason` (why the matcher did not accept it) and `plausible`. They hold catalogue fields only. When a request names the job whose candidates were listed, the server checks that the job looked that item up and copies its saved candidates: the shared `match.candidates` diagnostic when the lookup recorded one, otherwise the lists older jobs kept (the artist lookups' `artist.candidates`, an album lookup's `release.match` or the indexed search's `serply.search`). Fields those older lists lack stay empty.

The diagnostic and the stored candidate are one shape (`MatchCandidateRecordSchema`); a decision adds the `rank`, the candidate's position in the list.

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

The read-only command `corepack pnpm match-decisions:report` groups recorded decisions by provider, step and matcher reason. It prints local catalogue identities, so keep the output private. The same owner-only data is available from `GET /api/v1/match-decisions/report` with optional `provider`, `step` and `reason` filters. Pages count decisions. A group that crosses a page boundary retains its full count. When no reason was saved the classification is used, or null if both are unknown. Superseded choices remain marked in the report. It never reruns a lookup or changes a rule.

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

## Unmatched lookups

An album, film or artist lookup that ends without a match is classified by the typed error it throws:

| Classification  | Meaning                                                                                                                     | Job headline                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `not-found`     | The provider listed no record the matcher could accept.                                                                     | No matching item at the provider              |
| `ambiguous`     | Several records could be the item.                                                                                          | Several possible matches at the provider      |
| `needs-review`  | The matcher found a likely record and declined it: its details did not agree with the item, or a rule sends it to a person. | A possible match at the provider needs review |
| `no-identifier` | The provider looks records up by an identifier the item does not have.                                                      | No identifier to look up at the provider      |

A classified job offers **Find match** and does not count toward the provider's safety stop. Request failures, malformed responses and a response for a different record than requested are not classified.

Before it ends, the lookup records the records it had to choose from as one job diagnostic, `match.candidates`: at most 20, the ones the matcher counted as plausible first, each with the identifier that choosing it would save. `reason` on the list is the lookup's own reason code; `reason` on a candidate is why that record was not accepted. `total` is how many records the provider reported for the search, when it says; it can be more than the list holds.

```json
{
  "stage": "match.candidates",
  "evidence": {
    "reason": "year-mismatch",
    "total": null,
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

The list is kept with the failed job's error log beside its other diagnostics, in a place of its own, so a full log does not crowd it out. Candidate URLs keep their ordinary query parameters and lose user names, passwords, sensitive parameters and fragments.

### What each lookup records

Candidates come from responses the lookup already read, except where the last column says otherwise. A failed request never changes how the lookup ends.

| Lookup                                           | How it can end                                                                                                                                                                                                                                             | Candidates recorded                                                                                                                                                                                                                                                                                                    | Extra request                               |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| MusicBrainz album                                | `ambiguous`: several matching release groups, a barcode search that does not settle on one, or a search reporting more than its five results. `no-identifier`: no title and artist for a name search. `not-found` otherwise.                               | The release groups from the barcode or name search (`release-group`), with credits, year, type and URL. None when no search ran: an owned or historical ID that is not found, or a merged group that was rejected.                                                                                                     | No                                          |
| Discogs album                                    | `ambiguous` and `not-found`, as before. `no-identifier`: no title and artist for a name search.                                                                                                                                                            | The barcode, master and release search rows (`master` or `release`) and a rejected related master. When a fetched master or release fails a check (credits, a rejected master or main release, an oversized compilation, a single, a longer physical edition, a track-list conflict, extended mixes), that one record. | No                                          |
| Spotify album                                    | `ambiguous`: several matches, or more results than the 10 listed. `needs-review`: a UPC result with another barcode, or a fetched album whose names differ from the search. `no-identifier`: no album ID, UPC, or title and artist. `not-found` otherwise. | The search results (`album`), or the one fetched album for `needs-review`. None when a streaming link from MusicBrainz is not confirmed.                                                                                                                                                                               | No                                          |
| Last.fm album                                    | `not-found`: no album, or a rejected one. `ambiguous`: a short track list that conflicts with the library album. `no-identifier`: no title and artist for a name lookup.                                                                                   | After `album.getInfo` finds nothing, the results of `album.search` for the title (`mbid`, or `url` without one). Otherwise the album already fetched.                                                                                                                                                                  | One `album.search` per miss                 |
| TIDAL album                                      | `no-identifier`: no Spotify UPC, stored TIDAL ID or MusicBrainz streaming link, so no request. `ambiguous`: several albums for one UPC. `not-found` otherwise.                                                                                             | The albums the barcode, ID or MusicBrainz-link read returned (`album`), with title, year, type and URL. An empty result records nothing.                                                                                                                                                                               | No                                          |
| Serply album                                     | `no-identifier`: no title and artist. `not-found`: no release selected, including a tie between two corroborated releases.                                                                                                                                 | Every release page across the lookup's searches (`rym-url`, the stored release URL form), accepted results first, with the title, credits, year and kind the lookup parsed. Other pages are left out but stay in `serply.search`.                                                                                      | No                                          |
| The private album provider, album                | `ambiguous`: ties and several groups. `needs-review`: a search with more than one page, a group listed with several years, an edition hint that fails its check, details that disagree with the album. `not-found` otherwise.                              | The catalogue groups that matched, every search row and a fetched group that was declined (`group`), from the same data as `release.match`.                                                                                                                                                                            | No                                          |
| The private album provider, artist               | `not-found`.                                                                                                                                                                                                                                               | The one artist the name lookup returned (`artist`), or an empty list.                                                                                                                                                                                                                                                  | No                                          |
| TMDb film                                        | `no-identifier`: no TMDb or IMDb ID. `not-found`: TMDb has no film for the IMDb ID.                                                                                                                                                                        | On `no-identifier`, the results of the Find match title search (`tmdb`), with title, year, URL and type `movie`.                                                                                                                                                                                                       | One title search, when the film has a title |
| OMDb film                                        | `no-identifier`: no IMDb ID. `not-found`: a body saying the film was not found.                                                                                                                                                                            | None; it looks up identifiers only.                                                                                                                                                                                                                                                                                    | No                                          |
| MDBList film                                     | `no-identifier`: no IMDb or TMDb ID. `not-found`: a 404.                                                                                                                                                                                                   | None; it looks up identifiers only.                                                                                                                                                                                                                                                                                    | No                                          |
| The private film provider                        | `no-identifier`, `needs-review` (the identifier names a series) and `not-found` (no exact IMDb match).                                                                                                                                                     | The groups the search or identifier returned (`group`).                                                                                                                                                                                                                                                                | No                                          |
| Spotify, Last.fm, MusicBrainz and Discogs artist | `ambiguous` and `not-found` from the name search; any typed ending of the lookup classifies the job.                                                                                                                                                       | The artists the name search listed (`artist`, up to 20; Spotify 10), with name and URL. A stored candidate list keeps up to 20. None for a lookup by ID. In an album job's artist step, the artist list is not kept as the album's candidates.                                                                         | No                                          |

Reason codes are short, stable kebab-case codes: one on the list for why the lookup ended, one on each candidate for why that record was not accepted. The codes in use:

- Several records: `several-matches`, `window-exceeded`, `more-results-than-listed`.
- Names and details: `title-mismatch`, `artist-mismatch`, `name-mismatch`, `credit-mismatch`, `not-exact`, `not-verified`, `year-mismatch`, `year-conflict`, `type-mismatch`, `detail-mismatch`, `unconfirmed`, `imdb-mismatch`.
- Identifiers: `barcode-mismatch`, `id-mismatch`, `track-count-mismatch`, `rejected-identity`, `rejected-master`, `rejected-main-release`, `reference-identity-mismatch`.
- Editions and track lists: `track-list-conflict`, `oversized-compilation`, `longer-physical-edition`, `extended-mix-program`, `edition-title`, `edition-path`.
- Indexed search identity: `title-identity-mismatch`, `description-identity-mismatch`, `identity-mismatch`, `unsupported-review-kind`, `review-kind-conflict`, `single-without-owned-reference`, `related-single-without-owned-reference`.
- Nothing to choose from: `no-results`, `no-match`, `no-exact-match`, `lookup-miss`, `group-not-found`, `incomplete-search`, `no-identifier`, `recording-conflict`.

Job creation refuses an item that has none of a provider's identifier types (`Needs … ID`) before a job exists. Such an item has no failed job, so the unresolved route does not list it; a `no-identifier` ending is reached only when a job runs without a usable identifier.

### Reading unmatched lookups

Matches without jobs must retain unresolved mix billings under Artists and film credits, collection names and import warnings under Films. An alias applies to that source, preserves the original name as evidence and updates the current relationship. A preview warning must never apply an import automatically or put paths, raw input or exception text in decision history.

Needs match must include stored task outcomes and ties, show why a candidate was declined and open the existing review for the recording. A collection, list or series member can be linked to a saved album without changing that album's provider identifiers. Repeating a scan must respect the choice. Reviewing a stored result must never run a provider search. Each manual choice and its evidence must commit together.

Tracks lists the latest owner-scoped Spotify task with nothing linked, Last.fm exact ties, TIDAL reviews, pending Sonovault candidates and unresolved MusicBrainz ID pass results. Albums includes scrobbled album ties, reviewed collection entries, unlinked Discogs list entries and MusicBrainz series releases and release groups. Artists and Albums include their own ID pass misses. Use the item's Sources for MusicBrainz and **Review saved results** for a track search. The source gates on a Spotify candidate are recorded when the search runs. A public playlist observation keeps the outcome of pairing the entry with its album credit.

The upgrade leaves existing links alone. Earlier jobs, series, scrobbled album ties and retained collection scans are read in place. Earlier recording ties, ID pass misses and artist credit outcomes that were never stored first appear on the next ordinary run. No refresh or provider request is scheduled by the migration.

`GET /api/v1/find-match/unresolved?kind=album|film|artist&id=…` lists the providers whose latest lookup for the item is a classified failure, from stored jobs and without a provider request. A newer job for the same provider replaces the older one. Job detail adds `jobId` to inspect that particular attempt.

`GET /api/v1/find-match/needs-match` pages through the same failures for one library, with provider, reason and title filters. `POST /api/v1/find-match/availability` accepts `no-match` with the subject kind, ID, provider and failed job ID, or `restore-automatic` with the active decision ID. A stale request returns 409.

```json
{
  "query": "Example Artist Example Album",
  "items": [
    {
      "provider": "musicbrainz",
      "jobId": "example-job",
      "outcome": "ambiguous",
      "reason": "several-matches",
      "candidates": [
        {
          "referenceType": "release-group",
          "externalId": "example-group-id",
          "title": "Example Album",
          "subtitle": "Example Artist",
          "releaseDate": "2013",
          "artworkUrl": null,
          "url": "https://provider.example/release-group/example-group-id",
          "current": false,
          "type": "Album",
          "reason": "several-matches",
          "plausible": true
        }
      ]
    }
  ]
}
```

`outcome` is the classification, or `suggested` for a match another provider's confirmed record proposes. `reason` is the lookup's reason code. Each candidate is a Find match candidate (`subtitle` holds the credits, or an artist's disambiguation; `releaseDate` the year; `current` whether it is the identifier stored now) with the matcher's `type`, `reason` and `plausible`. Candidates without an identifier and album identities marked incorrect are left out. Choosing one sends `match: { origin: "job-candidates", jobId }` with the identifier, and the decision copies the job's full list.
