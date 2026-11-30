# How Media Manager matches music

Use this guide to trace a displayed match back to the action that produced it. The same string can be a search term, a candidate key or part of a listening-history link. Each action decides what evidence it needs before it can attach a provider ID or change membership.

## Follow an action

```mermaid
flowchart TD
    A["User action or saved job"] --> B{"What is being requested?"}
    B -->|Browse or local search| C["Query known items in the selected scope"]
    C --> D["Rank and display existing records"]
    B -->|Provider search| E["Fetch bounded candidates and retain the response"]
    E --> F["Inspect candidates and choose a provider identity"]
    B -->|Sync, discovery or replay| G["Extract entity kind, native ID, names and source position"]
    G --> H{"Native owner, unique typed Core bridge, or review?"}
    H --> I["Apply the action's identity rules"]
    B -->|Existing album scrape| J["Read the selected provider and its current identity"]
    J --> K{"Ordinary job with eligible reference catalogue?"}
    K -->|Yes| L["Resolve typed IDs or bounded names in the reference data"]
    L -->|Enough evidence| M["Save the source record and revision"]
    L -->|Missing fields or unresolved| N["Use provider-specific live lookup rules"]
    K -->|Forced refresh| N
    N --> M
    F --> I
    I -->|Unique supported match| O["Reuse the local record and retain the evidence"]
    I -->|Discovery without a unique owner| P["Keep a source-scoped discovery or review candidate"]
    I -->|Explicit import or add| Q["Recheck identity and create or admit a library member"]
    I -->|Ambiguous listening link| R["Keep the listen unresolved"]
    O --> S["Preserve source occurrence, order and membership separately"]
    P --> S
    Q --> S
```

**Library membership.** Albums and tracks can have a detail address before a user adds them. An outside-library item is a shadow. A discovery can link to an existing library item or a shadow. An explicit Add can promote that same record. An occurrence describes where something appeared, so two appearances on a playlist can point to one track and retain two positions. Artist identities and artist additions have their own tables. [Architecture](handoff.md) · [Catalogue writes and aliases](../apps/server/src/services/catalog-discoveries.ts)

## Identifiers and strings

| Input                                   | What it identifies                                                        | How comparison is scoped                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artist name, credited name or alias     | A display or search name                                                  | Preserve the supplied credit. A provider artist ID identifies an artist in that provider. Credit context and confirmed profiles help reconcile known artists. A shared name alone cannot establish a cross-service identity. [Artist identities](../apps/server/src/services/catalog-artist-identities.ts)                                                                                                                                                        |
| Recording MBID, service track ID, ISRC  | A MusicBrainz recording, a particular provider track, or a recording code | Keep the namespaces separate. Several streamable versions can have one ISRC. TIDAL track matching uses release barcode, duration, version and streamability to narrow results, then offers remaining candidates for selection. [TIDAL track matching](../apps/server/integration/tidal-track-match.integration.ts)                                                                                                                                                |
| Release-group MBID vs release MBID      | A family of releases vs an edition                                        | A release points to a group. A typed edition relationship can corroborate a streaming album ID. A group title, group-level link or group membership cannot identify a pressing. Merged MBIDs can resolve to their canonical entity. [Reference lookup](../apps/server/src/plugins/builtin/musicbrainz-catalogue.ts)                                                                                                                                               |
| Discogs master vs release               | A family vs a pressing                                                    | A master can designate a main release. Community observations apply to the pressing that supplied them. Explicit list import matches owned release/master IDs under its own rules. [Discogs selection tests](../apps/server/integration/find-match.integration.ts)                                                                                                                                                                                                |
| Spotify or TIDAL album ID, UPC or EAN   | A service edition or barcode                                              | Compare like service IDs within the album namespace. The Core album index pads a valid barcode to 14 digits. A barcode can point to several editions. Title and credited artists constrain candidate editions. [Index keys](../apps/server/scripts/album-catalogue/README.md)                                                                                                                                                                                     |
| Title and artist                        | An action-specific search key                                             | Core album keys use NFKC, lowercase, and single spaces for runs outside Unicode letters and numbers. Aliases can generate candidates. Final validation checks the stored record, credit order and available year. Local search, collection matching, CSV import and scrobble linking each use different verifiers. [Album resolver](../apps/server/src/plugins/builtin/musicbrainz-catalogue.ts) · [Import matcher](../apps/server/src/services/album-imports.ts) |
| Local item ID, alias or source position | A detail address, a merged address or an occurrence                       | A local alias can lead to a surviving item. Source positions belong to the relationship. Replaying an occurrence uses its source key and position. [Catalogue evidence](../apps/server/src/services/catalog-discoveries.ts)                                                                                                                                                                                                                                       |

## Action and source matrix

The links identify the implementation or its integration coverage. “Writes” describes the effect on music records and source evidence. Search indexes, job state and caches have separate bookkeeping.

| Action                                                     | What the action compares                                                                                                                                                | Writes and unresolved outcomes                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse and local resource search                           | Text and filters against locally indexed resources, restricted by library scope. Resource search ranks exact and less exact text matches.                               | Returns existing detail addresses. Selecting a result opens that record. A search rank supplies no provider ID. [Local search](../apps/server/integration/resource-search.integration.ts) · [Browse filters](../apps/server/integration/browse-search.integration.ts)                                                                                                                                |
| Spotify catalogue search                                   | External query and typed Spotify result IDs against known items.                                                                                                        | Retains provider response and attributable discoveries. Add is a separate action. [Provider search](../apps/server/integration/provider-search.integration.ts)                                                                                                                                                                                                                                       |
| Find Match on a provider row                               | The chosen provider's search hook, existing identifiers and entered query. Multiple candidates remain selectable.                                                       | A search can record candidate observations. Choosing an identifier saves the selection and requests that provider's refresh. Album rejection retains the rejected identity and aliases. [Candidate service](../apps/server/src/services/find-match.ts) · [Selection, rejection and concurrency tests](../apps/server/integration/find-match.integration.ts)                                          |
| Routine album metadata job                                 | Selected provider, accepted references and available catalogues. MusicBrainz uses a typed group, edition, barcode, streaming ID or bounded title and artist candidates. | Saves the selected reference and revision. A missing field can cause a gated live request. An eligible reference-only result preserves the last live scrape date. [Catalogue coverage](album-catalogues.md) · [Job execution](../apps/server/src/services/jobs.ts)                                                                                                                                   |
| Explicit provider refresh                                  | Current corrected ID or bounded provider search with that provider's rejection policy.                                                                                  | Calls the live source, saves its response and updates that provider's snapshot. A request failure has a job record. [Provider contracts](album-providers.md) · [Response history](job-worker.md)                                                                                                                                                                                                     |
| TIDAL Similar albums and tracks                            | TIDAL suggestion ID; UPC for albums or ISRC for tracks; a cached Spotify mapping can also locate a library item. The source position comes from the TIDAL page.         | Stores the page and ordered observations. Separate lookup work can enrich suggestions. Add checks the saved suggestion, then reuses, promotes or adds the item. [Similar reader](../apps/server/src/services/tidal-similar.ts) · [Library mapping](../apps/server/src/services/similar-library-matches.ts) · [Add tests](../apps/server/integration/tidal-similar-library.integration.ts)            |
| Spotify saved albums, album CSV and manual album add       | Accepted references, barcode and title with credited artists; edition-specific rules govern whether a same-name release can be reused.                                  | Preview or selection is separate from commit. Confirmation rechecks the match; admission and source evidence are recorded by the import flow. [Album imports](../apps/server/src/services/album-imports.ts) · [Manual add checks](../apps/server/integration/manual-add.integration.ts)                                                                                                              |
| Spotify playlist and Liked Songs                           | Playlist page, item position, native track/album and credited artist IDs. Page observations can be retained independently of an import.                                 | Confirmed import grants membership under playlist rules. Repeated tracks retain their positions. The batch observer handles tracks, releases, credits and codes. [Playlist observations](../apps/server/integration/spotify-playlist-observations.integration.ts) · [Import checks](../apps/server/integration/spotify-playlists.integration.ts)                                                     |
| Album tracklist and TIDAL alignment                        | Source track order, names, duration and available recording IDs. TIDAL uses positions for compatible equal-length lists or a unique compatible title and duration.      | Aligned tracks gain attributable track refs and any eligible ISRC. Conflicting lists can remain alternative provider evidence. [Provider track references](../apps/server/src/services/album-track-provider-references.ts) · [Tracklist effects](../apps/server/src/services/album-tracklist-effect.ts)                                                                                              |
| Last.fm scrobble sync and Relink                           | Recorded artist, album and track text; progressively broader album-name comparisons require artist or shared-track evidence. Manual links and unlinks take precedence.  | Stores listens and their links. An unresolved album link leaves the listen available. Track import can create a Last.fm track; Relink reuses saved history. [Rule order, thresholds and ties](lastfm-scrobbles.md) · [Track link checks](../apps/server/integration/track-scrobble-match.integration.ts)                                                                                             |
| Collection or MusicBrainz series scan                      | Source group or release ID, explicit selection, names, credited artists and available edition evidence. Discogs explicit lists require saved native IDs.                | Ordinary membership evidence does not expand a list. An explicit scan publishes positions and their source. Supported scans can reuse a member or shadow, create a shadow or require review. An unmatched Discogs list entry creates no shadow. [Publisher](../apps/server/src/services/album-collection-publish.ts) · [Series checks](../apps/server/integration/musicbrainz-series.integration.ts) |
| Artist discography, related entities and provider payloads | Typed artist identity, response endpoint, release or track nodes, credits and parent relationship. An exact current artist profile can identify the local artist.       | The explicit Spotify artist listing retains pages and offsets. Supported response adapters emit typed discoveries and child occurrences. Fields outside the adapter contract supply no implied matching candidates. [Discography](../apps/server/integration/spotify-artist-albums.integration.ts) · [Response graph](../apps/server/src/services/music-provider-observations.ts)                    |
| Saved-response replay and backfill                         | Saved endpoint and body, original job or snapshot, occurrence key, page and position. Historical data may lack fields a live result would contain.                      | Replays only the supported observations or reviewed metadata operations. Keep replay identity distinct from a new live request. [Offline recovery](development.md#replaying-catalog-discoveries) · [Archived album replay checks](../apps/server/integration/archived-album-replay.integration.ts)                                                                                                   |
| Manual correction, unlink and merge                        | A provider-level choice, a listening association and a local duplicate each have different scopes.                                                                      | A provider override can select the next fetch target. An album rejection suppresses that candidate. Last.fm Unlink persists across sync. Merging local records updates links and is journalled. [Match diagnostics](match-diagnostics.md) · [Merge and undo](library-merge-handover.md)                                                                                                              |
| Build, load or refresh the Core index                      | Public reference rows joined offline, then addressed by hashed typed keys.                                                                                              | Creates immutable packs and a manifest. It creates zero library items, shadows or collection memberships. [Index builder](../apps/server/scripts/album-catalogue/README.md)                                                                                                                                                                                                                          |
| TIDAL account favorites and playlists                      | Unsupported. The application has no TIDAL account library or playlist import action.                                                                                    | TIDAL item matches, album tracklists, artist relationships and Similar pages can supply identities. Add acts on an individual saved suggestion. [TIDAL actions](../apps/server/src/routes/tidal.ts) · [Spotify playlist import](../apps/server/src/services/spotify-playlists.ts)                                                                                                                    |

## Worked paths

These names and IDs are invented. The examples illustrate distinct actions on an album called _Copper Window_ by _Relay Room_.

### Open an album from search

```mermaid
flowchart LR
    Q["Type Copper Window"] --> S{"Where is the query sent?"}
    S -->|Browse| L["Search local rows and apply scope"]
    L --> O["Open a local album address"]
    S -->|Provider Find Match| P["Review provider candidates"]
    P --> C{"Choose one?"}
    C -->|Yes| F["Save the chosen typed ID and refresh that provider"]
    C -->|No| U["Leave the item selection unchanged"]
```

A local hit for _Copper Window (Live)_ is useful for navigation. In Find Match the owner can inspect the artist, year and release before choosing. The recorded ID then applies to the selected provider and item. [Candidate inspection and selection](../apps/server/integration/find-match.integration.ts)

### Open Similar and add a suggestion

```mermaid
flowchart TD
    A["Open Similar on an album or track"] --> B{"Stored page available?"}
    B -->|Yes| M["Map saved suggestions against the current library"]
    B -->|No or Read again| C{"Seed has a usable TIDAL identity?"}
    C -->|No| D["Match the seed or review ambiguous track candidates"]
    D -->|Identity accepted| E["Read the TIDAL similar relationship"]
    C -->|Yes| E
    E --> F["Save the response with its job and preserve TIDAL order"]
    F --> M
    M --> G{"Existing accepted TIDAL identity?"}
    G -->|Yes| H["Show the existing local item and match basis"]
    G -->|No| X{"Unique Core-corroborated owner?"}
    X -->|Yes| H
    X -->|Conflicting or dismissed| J
    X -->|No owner| I{"Unambiguous library UPC or ISRC, or saved Spotify mapping?"}
    I -->|Yes| H
    I -->|No| J["Keep the suggestion and its source-scoped occurrence"]
    J --> K["Eligible missing codes can enter the separate lookup flow"]
    J --> L{"User selects Add to Library?"}
    L -->|Yes| N["Recheck saved suggestion and admit or create the member"]
    L -->|No| O["Keep outside the library"]
```

Suppose position 4 contains TIDAL album 92001. The stored TIDAL page identifies that occurrence. The library mapper checks its native album ID and Core edition relationships before using the supplied barcode or a saved Spotify mapping. A known member opens at its existing address. An outside item can retain its position and source before Add grants membership. A later TIDAL page can place the same suggestion elsewhere without changing which album ID it carries. [Write path](../apps/server/src/services/music-catalog-observations.ts) · [Read and add coverage](../apps/server/integration/tidal-similar.integration.ts)

### Import a listen

```mermaid
flowchart TD
    A["Sync recent tracks"] --> B["Save dated listens with recorded strings and available IDs"]
    C["Relink stored listens"] --> D["Group recorded artist and album names"]
    B --> D
    D --> E{"Manual link or unlink?"}
    E -->|Yes| F["Keep the owner's listening decision"]
    E -->|No| G["Try title and artist: exact, folded, then edition and credit variants"]
    G --> H{"Candidate at this rule?"}
    H -->|No| I["Try shared-track rules with their required overlap"]
    H -->|Yes| J["Compare shared track count and edition qualifier for ties"]
    I -->|Candidates| J
    I -->|None| K["Keep listen without an album link"]
    J -->|Still tied| K
    J -->|One winner| L["Link listen to the local album"]
    B --> T["Resolve recorded track and artist against known tracks"]
    T -->|Compatible existing track| V["Keep track link and recorded name"]
    T -->|No unambiguous Spotify library track| W["Maintain a Last.fm track for the recording"]
```

Suppose Last.fm reports _Relay Room / Copper Window (Deluxe Edition) / Night Signal_. The exact album-title rule runs before the rule that strips edition qualifiers. Where multiple albums fit, shared-track counts and the unqualified title help resolve the tie. An unresolved tie leaves the album link empty. The listen and track text remain available for correction. Relink uses the stored listen; choosing a different album changes the listening association. [Album link service](../apps/server/src/services/lastfm-album-links.ts) · [Scrobble integration](../apps/server/integration/lastfm-scrobbles.integration.ts)

### Import an ordered source

```mermaid
flowchart TD
    A{"What was opened or imported?"} -->|Spotify playlist| B["Read page offset and native track, release and artist IDs"]
    B --> C["Resolve known identities and record each track occurrence"]
    C --> D{"Confirmed import grants membership?"}
    D -->|Yes| E["Admit tracks under playlist rules"]
    D -->|No| F["Keep source observations"]
    A -->|Ordinary album scrape| G["Record reported collection or series membership"]
    A -->|Explicit collection scan| H["Read selected source pages and retain page and rank"]
    H --> I{"Discogs explicit list?"}
    I -->|Yes| J{"Unique saved pressing or master ID?"}
    J -->|Yes| K["Attach membership to its owner"]
    J -->|No| L["Leave list entry unmatched"]
    I -->|No| M["Validate native identity or bounded album candidates against edition evidence"]
    M --> N["Publish membership, shadow or review outcome with its position"]
```

A Spotify playlist can put _Night Signal_ at positions 2 and 9. The Spotify track ID identifies the service track, while each occurrence supplies its own position. A MusicBrainz series can instead contain a release **group** at position 2. That position supplies ordering and does not select an edition. A Discogs list containing an unowned pressing can leave it unmatched. [Playlist page observations](../apps/server/src/services/spotify-playlist-observations.ts) · [Collection publication checks](../apps/server/integration/album-collection-publish.integration.ts)

### Read an album from Core or the live API

```mermaid
flowchart TD
    A{"Album action"} -->|Ordinary eligible scrape| B["Pin the dump revision"]
    B --> C["Try owned group or edition, then barcode or typed service link"]
    C -->|Unresolved| D["Generate bounded normalized title and artist candidates"]
    D --> E{"Unique compatible group?"}
    C -->|Resolved| F["Keep group evidence and any independently verified edition"]
    E -->|Yes| F
    E -->|No| G["Use the provider's ordinary fallback or report review"]
    F --> H{"Does this job still need live fields?"}
    H -->|No| I["Store reference evidence and preserve last live date"]
    H -->|Yes| J["Fetch live fields through the provider gate and store both sources"]
    A -->|Explicit live refresh| J
    A -->|Reject a live album match| K["Persist the rejected source identity and aliases"]
    K --> L["Exclude it during subsequent provider selection"]
    A -->|Find Match and choose| M["Save the chosen provider identity for refresh"]
```

For an ordinary existing-album scrape, a unique edition in the dump can corroborate a streaming album URL. Its snapshot date and match basis explain the result. A group title hit without a verified edition supplies group evidence only. An explicit live MusicBrainz refresh can fetch current tags and genres that are absent from Core. Loading a newer dump alone performs neither action. [Catalogue provenance and storage](album-catalogues.md)

## Reference index coverage

The album index contains release groups, editions, redirects, normalized title-and-artist candidates, barcodes and typed Spotify/TIDAL edition links. A verified group can also supply a Discogs master relationship. A master identifies a release family. The separate artist and recording packs supply typed entity identities, credits, aliases, durations and ISRCs. The index uses bounded equality lookup. Local Browse and explicit provider searches have their own search semantics. [Catalogue coverage and performance](album-catalogues.md)

## Core discovery and manual decisions

These paths apply when the release containing the Core provider is installed. Earlier album-only deployments use the album index during eligible individual scrapes. Albums use the existing index. Artists and audio recordings use a separate manifest beside it. An installation must provide the corresponding packs to enable each lookup. The recording index preserves ordered artist credits, aliases, duration, ISRCs and eligible service IDs. It excludes video recordings. An artist's name or alias can populate a manual candidate list. Automatic artist decisions require a corroborated native identity. [Projection and keys](../apps/server/scripts/album-catalogue/README.md) · [Entity matcher](../apps/server/src/services/musicbrainz-core-match.ts)

```mermaid
flowchart TD
    A["Last.fm reports Night Signal by Relay Room"] --> B{"Which source action?"}
    B -->|Scrobble import| C["Group listens by recorded artist and track"]
    C --> D{"Manual target, unlink or keep-separate decision?"}
    D -->|Yes| E["Respect that listening decision"]
    D -->|No| F["Keep an accepted search link; otherwise inspect the reported recording MBIDs"]
    B -->|Saved album tracklist or similar response| G["Read each typed recording MBID, credit and original ordinal"]
    G --> H["Check existing source ownership, then the typed recording index"]
    F -->|One recording MBID| H
    H --> I{"Unique compatible local recording?"}
    I -->|Yes| J["Reuse the track and retain Core revision and source evidence"]
    I -->|No| K{"Originating action"}
    F -->|Missing or contradictory IDs| K
    K -->|Listen| L["Run existing listening rules and retain any unresolved association"]
    K -->|Provider discovery| M["Retain the source-scoped occurrence under discovery rules"]
```

For example, a Last.fm tracklist can name _Night Signal_ and provide its recording MBID without a duration. A compatible Core row linking that recording to the known Spotify track can establish the recording link. Replaying the saved response preserves the parent release and track position. An album-level Last.fm `mbid` without an explicit entity type stays in its source namespace. It cannot identify a MusicBrainz edition or release group by itself. [Response adapters](../apps/server/src/lib/music-provider-discoveries.ts) · [Track import and replay checks](../apps/server/integration/lastfm-tracks.integration.ts)

```mermaid
flowchart TD
    A["TIDAL suggests an album at position 4"] --> B{"Accepted native owner?"}
    B -->|Yes| C["Use that address and preserve position 4"]
    B -->|No| D["Batch typed TIDAL keys against the Core edition index"]
    D --> E{"Unambiguous edition, title and credits?"}
    E -->|Yes| F["Read corroborated release and streaming IDs"]
    F --> G{"Unique compatible owner in library or shadows?"}
    G -->|Yes| H["Check manual decisions and contradictions under the write lock"]
    H -->|Allowed| C
    H -->|Blocked| I["Keep the competing association out of the library match"]
    G -->|Competing owners| I
    G -->|No owner| J["Follow the action's shadow or review rules"]
    E -->|No usable edition| J
    J --> K{"Corroborated Spotify ID on the shadow?"}
    K -->|Yes| L["Keep Core evidence and skip a redundant lookup"]
    K -->|No| M["Eligible codes continue through the existing lookup flow"]
    C --> N["Open Sources to inspect the match"]
    J --> O["Explicit Add rechecks and can promote a shadow"]
```

**Example.** Suppose TIDAL album 92001 has no accepted native owner. A Core edition links it to the Spotify album already held by one compatible library item. The Similar occurrence can now point at that item, with its original page and rank. If two local owners claim the corroborated IDs, the Core decision cannot select either. A title-only group hit cannot supply the missing edition. [Core owner selection](../apps/server/src/services/catalog-core-discoveries.ts) · [TIDAL integration checks](../apps/server/integration/tidal-similar.integration.ts)

```mermaid
flowchart LR
    A["Sources on album, track or artist"] --> B["MusicBrainz Core"]
    A --> C["MusicBrainz live API"]
    B --> D["Find Match in the pinned index"]
    D --> E["Inspect candidate and choose its typed MBID"]
    E --> F["Store manual Core decision, revision and source evidence"]
    F --> G["Dismiss Core match"]
    G --> H["Automatic discovery, replay and backfill skip that decision"]
    H -->|Deliberately choose again| E
    C --> I["Search or refresh through the live provider"]
    I --> J["Retain the live result with separate provenance"]
```

| Action or boundary                  | Core-specific behavior                                                                                                                                                                                                                                                                  | Implementation                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery graph and ordered imports | Check native identity first. Eligible misses can bridge through typed Core relationships to a unique owner. The originating source retains its job, position and parent.                                                                                                                | [Discovery hook](../apps/server/src/services/catalog-discoveries.ts) · [Spotify batch writes](../apps/server/src/services/spotify-catalog-observation-batch.ts)              |
| Artist profiles and discographies   | Core can connect an exact artist identity across services. The Spotify release listing has a separate batch insertion path and checks album identity there.                                                                                                                             | [Artist ownership](../apps/server/src/services/catalog-artist-identities.ts) · [Discography release writer](../apps/server/src/services/spotify-artist-album-discoveries.ts) |
| Scrobbled recording                 | A single reported recording MBID can be checked against the stored name and credits. A compatible local recording can become a listening target, subject to the manually chosen link and keep-separate rules. A scrobble album-name link has its original album-level semantics.        | [Track source resolution](../apps/server/src/services/lastfm-library-tracks.ts)                                                                                              |
| Collection scans                    | Native and corroborated candidates still go through the collection verifier. A reference-index build never runs a collection scan. The explicit Discogs list branch keeps its saved-ID requirement.                                                                                     | [Publication decisions](../apps/server/src/services/album-collection-publish.ts)                                                                                             |
| Saved records and imports           | A bounded backfill checks one page of the selected entity kind, including members and outside-library items. Its cursor records the last inspected address. The default dry run calculates matches; apply saves eligible evidence.                                                      | [Backfill service](../apps/server/src/services/musicbrainz-core-backfill.ts) · [Command](../apps/server/scripts/backfill-musicbrainz-core.ts)                                |
| Manual actions                      | A Core choice pins a typed MBID. Dismissal removes the current inferred association and preserves the decision. A deliberate new choice can replace it. The live API record has separate provenance.                                                                                    | [Core state](../apps/server/src/services/musicbrainz-core-state.ts) · [Manual search and selection](../apps/server/src/services/musicbrainz-source-matches.ts)               |
| Installed provider extensions       | The public contract includes item scraping, candidate search, artist profiles and explicit collection expansion. Media Manager can match normalized identities and typed discoveries supplied through those contracts. A raw field with no extractor has no automatic identity meaning. | [Extension contract](local-plugins.md) · [Response extraction](../apps/server/src/lib/music-provider-discoveries.ts)                                                         |
| Playback, queue and film            | Playback can resolve an existing native address for the player. Listening operations are excluded from catalogue discovery. The film and person directories keep their existing matching rules.                                                                                         | [Playback catalogue](../apps/server/src/services/playback-catalog.ts) · [Operation scopes](../packages/schemas/src/catalog.ts)                                               |
