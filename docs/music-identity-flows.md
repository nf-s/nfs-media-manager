# How Media Manager matches music

Use this guide to trace a displayed match back to the action that produced it. The same string can be a search term, a candidate key or part of a listening-history link. Each action decides what evidence it needs before it can attach a provider ID or change membership.

For a particular service, start with the [identifier inventory](#identifiers-by-service). To trace a decision across services, follow the [priority rules](#which-evidence-wins) and the [action matrix](#action-and-source-matrix). [Film, subscription, mix and playback identifiers](provider-ids-outside-music.md) covers the other domains in the provider catalog.

## Follow an action

For the outbound request, see [provider request paths](music-provider-request-paths.md). An ordinary album job can address Spotify, TIDAL, Discogs or MusicBrainz directly from a supported typed identity in an accepted Core snapshot. A fresh scrape still fetches that provider's own data. A barcode miss in MusicBrainz or Discogs leaves the album unresolved. Find Match can still send the search terms you enter.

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

## Identifiers by service

Each row distinguishes what the source supplies from the actions that can use it. A reported cross-service ID retains the source that supplied it. For example, a verified MusicBrainz recording link from a track response can direct a MusicBrainz lookup while the MusicBrainz API has no read date. A playlist ID can direct an import without identifying any of its tracks.

| Source                                      | Identifiers received                                                                                                                                                                                                                                                                      | Where they go and what they establish                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spotify                                     | Album, track and artist IDs, typed Spotify URIs and web links. A track can carry ISRC, album ID and artist IDs. An album can carry both UPC and EAN as separately attributed codes. Search or playback can return a playable track ID and a market-specific original ID in `linked_from`. | An exact album or track can reuse a local owner. Search, manual Add and Connect account for relinking when comparing a track. That relationship belongs to those two Spotify track IDs. Credited artist IDs identify the artists, and the parent album ID identifies the edition. UPC and ISRC generate candidates in their own scopes. [Album adapter](../apps/server/src/plugins/builtin/spotify.ts) · [Add](../apps/server/src/services/manual-add.ts) · [Search](../apps/server/src/services/provider-search.ts) · [Connect](../apps/server/src/services/spotify-connect-transport.ts)                                                                                                                                                                                             |
| Spotify library and playlists               | Account playlist ID, snapshot or change information, ordered items and the supported items’ track IDs.                                                                                                                                                                                    | A playlist ID selects the list. Repeated appearances of a track retain their own positions. Saving an observation, importing a playlist and adding a track to the library have different membership effects. [Playlist checks](../apps/server/integration/spotify-playlists.integration.ts) · [Occurrence checks](../apps/server/integration/spotify-playlist-observations.integration.ts)                                                                                                                                                                                                                                                                                                                                                                                             |
| TIDAL                                       | Numeric album, track and artist IDs in separate namespaces. Album barcode, track ISRC, credits, versions, durations and ordered related IDs.                                                                                                                                              | The TIDAL album scraper accepts an owned album ID, a corroborated edition link or a Spotify-edition barcode (UPC or EAN). Similar Albums also checks accepted local barcode references for a unique owner. Track matching can narrow the ISRC results with edition and recording evidence. Similar retains each target’s TIDAL type and position. An artist credit or relationship is evidence about that artist. There is no TIDAL account playlist/favorites importer. [Album and tracklist adapter](../apps/server/src/plugins/builtin/tidal.ts) · [Track checks](../apps/server/integration/tidal-track-match.integration.ts) · [Similar lookup](../apps/server/src/services/tidal-similar-library.ts)                                                                             |
| MusicBrainz Core                            | Artist, recording, release-group and release MBIDs, name and alias keys, release barcodes, recording ISRCs, supported public service relationships and indexed MBID redirects.                                                                                                            | A release identifies an edition within a group. Recording and artist keys address different pack records. An eligible edition link supplies a streaming album ID. An active, unambiguous group-to-Discogs-master relationship can supply a master. On recordings and artists an indexed exact MBID can survive a missing streaming mapping. A positive mapping to another entity prevents automatic acceptance. Text and codes generate bounded candidates. Each match retains the reference revision and evidence. [Pack keys](../apps/server/scripts/album-catalogue/README.md) · [Album relations](../apps/server/src/plugins/builtin/musicbrainz-catalogue.ts) · [Entity matcher](../apps/server/src/services/musicbrainz-core-match.ts)                                           |
| MusicBrainz API                             | Album release-group and release IDs, artist MBIDs in credits, recording MBIDs in tracklists, release-track IDs where present, series IDs and ordered member relationships. Legacy album `mbid` needs its source context.                                                                  | Fetch the requested entity, save the response and use the typed fields. A release-track is a particular track position on a release. Its recording child supplies the recording MBID. A series ID addresses the series, and its member type determines which album ID to compare. A genre or tag’s source ID identifies that vocabulary entry. [Album adapter](../apps/server/src/plugins/builtin/musicbrainz.ts) · [Tracklist fields](../apps/server/src/services/album-track-provider-references.ts) · [Series checks](../apps/server/integration/musicbrainz-series.integration.ts)                                                                                                                                                                                                 |
| Discogs                                     | Numeric master, release and artist IDs, a list ID and member type, track positions and edition data including barcodes, catalog numbers, label IDs, company IDs and credited artist IDs.                                                                                                  | An owned master and a particular pressing have separate lookup paths. Master membership or a shared catalog number cannot select a pressing by itself. Label and company IDs identify those organizations, and a credited artist ID identifies the artist. Track positions describe tracks on that edition. Explicit list scans compare saved native IDs and leave a missing member unmatched. [Album and list adapter](../apps/server/src/plugins/builtin/discogs.ts) · [Catalogue lookup](../apps/server/src/plugins/builtin/discogs-catalogue.ts)                                                                                                                                                                                                                                   |
| Last.fm                                     | Album `mbid` or validated artist/album URL (including `+noredirect`), artist MBID or artist URL, optional recording MBID on a listen and timestamped artist/album/track strings.                                                                                                          | The album adapter can fetch by its MBID or recover its artist and album from the URL. An artist URL remains a Last.fm address. Only a typed recording MBID from a track reference or an unambiguous linked listening group can identify a recording. Manual listen links/unlinks survive relinking. [Album lookup](../apps/server/src/plugins/builtin/lastfm.ts) · [Artist evidence](../apps/server/src/services/artist-provider-evidence.ts) · [Listen linking](lastfm-scrobbles.md)                                                                                                                                                                                                                                                                                                  |
| Sonovault tracks                            | Native track ID, ISRC, Spotify, Apple Music, TIDAL and Beatport track IDs, MusicBrainz recording MBID, Discogs release-track reference and YouTube video ID.                                                                                                                              | Ordinary lookup tries a verified Sonovault track ID, Spotify track ID, TIDAL track ID, Apple Music track ID, Beatport track ID, effective MusicBrainz recording MBID, then ISRC. It sends one selected input. An ambiguous namespace is skipped. The job retains the response and verifies title/version and available duration. The link type names the destination, and the stored reference names the reporting provider. The Discogs release-track reference lacks a verified conversion to the resolver’s Discogs input. A YouTube video is a navigation link. Neither goes into this automatic request. [Track input and output types](../packages/schemas/src/sonovault.ts) · [Lookup and persistence checks](../apps/server/integration/sonovault-track-lookup.integration.ts) |
| Sonovault albums                            | Native release and edition data, digital barcode, Apple Music album, Beatport release, Discogs master and release IDs, MusicBrainz group and release MBIDs.                                                                                                                               | Confirm the album using its recorded evidence. The review flow distinguishes the matched edition from alternatives and can propose a particular Discogs or MusicBrainz target. Apple Music and Beatport edition links remain attributable evidence. Edition and pressing IDs stay associated with the edition that supplied them. [Album reference types](../packages/schemas/src/sonovault-album.ts) · [Confirmation and review](../apps/server/src/services/sonovault-album-lookup.ts)                                                                                                                                                                                                                                                                                               |
| Serply, Google Custom Search and Metacritic | Serply resolves a validated Rate Your Music release URL. Historical Google imports can retain result links and ratings. A Metacritic correction records a verified album page and its rating evidence.                                                                                    | A Serply manual URL constrains the release family. A validated historical result can seed a search. The exact page that supplied a score remains available as its citation. These links supply no recording, artist or streaming-service ID. Google Custom Search has no current scraper. [Serply adapter](../apps/server/src/plugins/builtin/serply.ts) · [Historical link hints](../apps/server/src/services/provider-reference-hints.ts) · [Critic corrections](../apps/server/src/services/album-metacritic-corrections.ts)                                                                                                                                                                                                                                                        |
| Imports and installed adapters              | Source-specific import keys, typed plugin references, tracklist positions and external links.                                                                                                                                                                                             | The importer or adapter declares the entity. An explicit recording reference can be checked as a recording, whereas an arbitrary site link or bare UUID has no such meaning. Local import keys can recognize a repeated source row. [Import workflows](importing.md) · [Plugin contract](local-plugins.md) · [Tracklist effects](../apps/server/src/services/album-tracklist-effect.ts)                                                                                                                                                                                                                                                                                                                                                                                                |

## Which evidence wins

### Stored forms and lookup direction

| Direction                                               | Accepted input and result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spotify edition to a Spotify read                       | Spotify album `album`, `spotify_album` and historical `spotify` references can hold the native ID, a typed album URI or its Spotify album URL. Manual choices take precedence over automatic references. An ambiguous set needs a choice. Without a usable ID the adapter can try a corroborated Core edition, then a usable barcode, then title and artist when there is no barcode. A scoped explicit edition leaves other edition references outside that request. [Album identification](../packages/schemas/src/provider-identification.ts) · [Album adapter](../apps/server/src/plugins/builtin/spotify.ts)                                                                                                                                                                                                                                                                                                                                                             |
| Spotify barcode to a TIDAL read                         | TIDAL checks the accepted native album ID first, then a corroborated Core edition link, then the Spotify edition's agreed UPC or EAN. Both Spotify code fields retain their names and attribution. Equal codes with leading zeroes can agree. An all-zero placeholder or two distinct usable codes cannot choose an edition. The returned TIDAL ID, barcode and album evidence are checked through the applicable lookup path. [TIDAL adapter](../apps/server/src/plugins/builtin/tidal.ts) · [Barcode policy](../packages/schemas/src/provider-identification.ts)                                                                                                                                                                                                                                                                                                                                                                                                            |
| Track source to MusicBrainz, then back to a local track | `musicbrainz:recording`, `lastfm:recording-mbid`, an explicitly typed `musicbrainz-recording` reference from another provider and an accepted `musicbrainz-core:recording` can contribute. A Sonovault recording reference requires a verified match. A uniquely linked Last.fm play group can supply a typed MBID. A rejected recording from that same Last.fm source cannot be supplied again by its plays. A verified ID from a different provider can still qualify. Spotify track lookups in Core recognize `track`, `spotify`, `spotify-track` and `spotify_track` under Spotify ownership. Browse links recognize `track`, `spotify-track` and `spotify_track` and can also use the library's saved Spotify track ID. [Core reference types](../apps/server/src/lib/musicbrainz-reference-identities.ts) · [Effective recording resolver](../apps/server/src/services/effective-recording-mbid.ts) · [Browse links](../apps/server/src/services/track-browse-links.ts) |
| MBIDs across a merge                                    | Core compares the typed requested row with the canonical row in the same revision. Historical and canonical inputs can agree when the index proves the redirect. An absent or conflicting exact MBID leaves the automatic match unresolved. Verified redirect evidence can connect an incoming historical ID to a canonical local owner. A canonical lookup alone does not list every old MBID, so an old-only local record may need its typed ID checked first. [Typed Core matching](../apps/server/src/services/musicbrainz-core-match.ts) · [Reverse lookup](../apps/server/src/services/catalog-core-discoveries.ts)                                                                                                                                                                                                                                                                                                                                                     |
| Artist IDs from a credit or profile                     | A provider credit can carry an artist ID as well as its displayed name. MusicBrainz and Last.fm artist MBIDs can corroborate the same artist. A Last.fm artist URL can address that source without supplying an MBID. Spotify artist IDs can open that artist's discography once the profile is accepted. TIDAL artist IDs can identify a typed relationship or support Core ownership. Receiving a TIDAL artist ID does not trigger a separate artist profile scrape. [Artist evidence](../apps/server/src/services/artist-provider-evidence.ts) · [Artist claims](../apps/server/src/services/artist-profiles.ts) · [Discography](../apps/server/src/services/spotify-artist-albums.ts)                                                                                                                                                                                                                                                                                     |
| Fields within one release                               | A MusicBrainz `release-track` ID addresses one track on an edition. When the `recording` child is present, use its MBID for recording identity and retain the release-track ID, disc and position as evidence. Discogs label ID, company ID, catalog number and track position stay in the release detail. None is interpreted as an audio recording ID. [Response projection](../apps/server/src/lib/music-provider-discoveries.ts) · [Release detail](../apps/server/src/lib/album-provider-details.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Decision order

For historical Sonovault records, Core can check a verified `spotify-track` or `tidal-track` reference against the named service's recording index. In the other direction, a corroborated Spotify or TIDAL track ID can locate a compatible local track whose only matching service ID was recorded by Sonovault. An unverified reference cannot claim that track. For albums, a `digital-upc` can enter Core barcode lookup when the accepted Sonovault release has an explicit recorded confirmation from the same response and job. The normal edition checks still apply when several releases share the code. [Stored reference types](../apps/server/src/lib/musicbrainz-reference-identities.ts) · [Historical backfill and reverse lookup checks](../apps/server/integration/music-discoveries.integration.ts).

A Sonovault album refresh can open the previously confirmed native release directly, even while its track lookups are pending. It checks the response against the current album identifiers and manual edition before saving or reading track numbering. An unconfirmed or rejected native ID cannot start that direct route. Without a trusted release ID the job uses the bounded candidate list from saved track records. [Sonovault album lookup](../apps/server/src/services/sonovault-album-lookup.ts) · [Refresh and edition checks](../apps/server/integration/sonovault-album-lookup.integration.ts).

1. **Limit the decision to its action, provider and entity.** An explicit release choice addresses an edition. A local Browse result opens an item. Opening it supplies no new external identifier.
2. **Apply manual decisions before automatic candidates.** An explicit provider override determines the requested target. Dismissal prevents that Core match from being automatically restored. A rejected match stays excluded for its provider and item. A manual listen unlink affects that listen. These decisions have distinct scopes. [Core decisions](../apps/server/src/services/musicbrainz-core-state.ts) · [Find Match checks](../apps/server/integration/find-match.integration.ts)
3. **Check accepted exact IDs.** Discovery first looks for an existing owner of the incoming typed ID, then for a unique owner of a corroborating Core identity. For tracks, an explicit native MusicBrainz choice precedes a manual Core choice in the shared resolver. Without a manual choice, eligible automatic recording IDs must agree. Each provider keeps its own decision and history. [Discovery lookup](../apps/server/src/services/catalog-core-discoveries.ts) · [Recording resolver](../apps/server/src/services/effective-recording-mbid.ts)
4. **Corroborate at the right level.** An album barcode can describe more than one edition. An ISRC can occur on multiple streamable tracks. Use the action’s available title, credited artists, year, release, version and duration checks. A known group or master alone leaves the edition open. [Album resolver](../apps/server/src/plugins/builtin/musicbrainz-catalogue.ts) · [Recording checks](../apps/server/src/services/tidal-track-match.ts)
5. **Use names as bounded candidates.** Alias keys and normalized names can find candidates. Distinct artists sharing a name, incompatible versions and multiple eligible owners require more evidence. Where an action supports review, the owner can inspect candidates. Discovery can retain a source-scoped shadow or occurrence; the explicit Discogs list and listen-link paths can leave a row unresolved. [Action examples](#worked-paths)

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

### A track already has a MusicBrainz recording ID

For example, a verified Sonovault track lookup can supply a MusicBrainz recording ID before either MusicBrainz provider reads the track. Both Sources rows can show **ID known** and link to that recording. Open **Identifier sources** to see where the ID came from. The API row’s date comes from a successful saved MusicBrainz API response. Opening Sources only reads saved evidence.

```mermaid
flowchart TD
    A["Open Track Sources or filter tracks by MusicBrainz"] --> B["Read typed recording references, accepted Core evidence and linked scrobbles"]
    B --> C{"Current manual recording choice?"}
    C -->|Yes| D["Use the explicit recording ID"]
    C -->|No| E{"Eligible evidence identifies one recording?"}
    E -->|Yes| D
    E -->|No| F["Leave the recording unresolved"]
    D --> G["API row shows the ID; Find match can look it up directly"]
    D --> H{"Core decision for this track?"}
    H -->|Accepted| I["Show the saved Core match and revision"]
    H -->|Dismissed| J["Keep Core dismissed"]
    H -->|None| K["Show ID known; Find match checks the dump"]
```

A release, release group, artist, ISRC or provider-specific track ID cannot fill the recording-ID field. A rejected or unverified Sonovault result cannot supply it either. Typed IDs already stored for historical tracks follow the same read path. Linked Last.fm plays must agree before their MBID can contribute. Ambiguous listening history leaves an independently verified ID usable. When eligible automatic IDs disagree, a manual recording choice can resolve the conflict. [Effective recording identity](../apps/server/src/services/effective-recording-mbid.ts) · [Sonovault lookup check](../apps/server/integration/sonovault-track-lookup.integration.ts) · [Find match checks](../apps/server/integration/find-match.integration.ts)

On-demand Find Match starts from the effective recording ID when it has one. An explicit query can replace it with text, a recording MBID or a typed recording URL. Core searches the installed pack. The API search records its own response even when Core supplied the ID. Dismissing Core does not discard an independently verified ID, and an evidence timestamp does not mark the live API as scraped. [Track search and manual selection](../apps/server/src/services/musicbrainz-source-matches.ts).

## Reference index coverage

The album index contains release groups, editions, redirects, normalized title-and-artist candidates, barcodes and typed Spotify/TIDAL edition links. A verified group can also supply a Discogs master relationship. A master identifies a release family. The separate artist and recording packs supply typed entity identities, credits, aliases, durations and ISRCs. The index uses bounded equality lookup. Local Browse and explicit provider searches have their own search semantics. [Catalogue coverage and performance](album-catalogues.md)

## Core discovery and manual decisions

A new reference revision can refresh an existing automatic match when it proves a redirect to the same typed entity. Manual and dismissed Core choices remain in place. A rejected album ID stays excluded when Core can prove that another ID redirects to the same album entity. This applies when discovering an owner and when updating saved Core evidence in backfill. [Core persistence](../apps/server/src/services/musicbrainz-core-state.ts) · [Redirect acceptance and rejection checks](../apps/server/integration/music-discoveries.integration.ts).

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

| Action or boundary                  | Core-specific behavior                                                                                                                                                                                                                                                                  | Implementation                                                                                                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery graph and ordered imports | Check native identity first. Eligible misses can bridge through typed Core relationships to a unique owner. The originating source retains its job, position and parent.                                                                                                                | [Discovery hook](../apps/server/src/services/catalog-discoveries.ts) · [Spotify batch writes](../apps/server/src/services/spotify-catalog-observation-batch.ts)                                          |
| Artist profiles and discographies   | Core can connect an exact artist identity across services. The Spotify release listing has a separate batch insertion path and checks album identity there.                                                                                                                             | [Artist ownership](../apps/server/src/services/catalog-artist-identities.ts) · [Discography release writer](../apps/server/src/services/spotify-artist-album-discoveries.ts)                             |
| Scrobbled recording                 | A single reported recording MBID can be checked against the stored name and credits. A compatible local recording can become a listening target, subject to the manually chosen link and keep-separate rules. A scrobble album-name link has its original album-level semantics.        | [Track source resolution](../apps/server/src/services/lastfm-library-tracks.ts)                                                                                                                          |
| Collection scans                    | Native and corroborated candidates still go through the collection verifier. A reference-index build never runs a collection scan. The explicit Discogs list branch keeps its saved-ID requirement.                                                                                     | [Publication decisions](../apps/server/src/services/album-collection-publish.ts)                                                                                                                         |
| Saved records and imports           | A bounded backfill checks one page of the selected entity kind, including members and outside-library items. Its cursor records the last inspected address. The default dry run calculates matches; apply saves eligible evidence.                                                      | [Backfill service](../apps/server/src/services/musicbrainz-core-backfill.ts) · [Command](../apps/server/scripts/backfill-musicbrainz-core.ts)                                                            |
| Manual actions                      | A Core choice pins a typed MBID. Dismissal removes the current inferred association and preserves the decision. A deliberate new choice can replace it. The live API record has separate provenance.                                                                                    | [Core state](../apps/server/src/services/musicbrainz-core-state.ts) · [Manual search and selection](../apps/server/src/services/musicbrainz-source-matches.ts)                                           |
| Installed provider extensions       | The public contract includes item scraping, candidate search, artist profiles and explicit collection expansion. Media Manager can match normalized identities and typed discoveries supplied through those contracts. A raw field with no extractor has no automatic identity meaning. | [Extension contract](local-plugins.md) · [Response extraction](../apps/server/src/lib/music-provider-discoveries.ts)                                                                                     |
| Playback, queue and film            | A dedicated playback catalogue operation can retain a typed Spotify item and its credits. Provider reads for playback control, queue progress and listening telemetry have separate scopes. Films and film credits use their own identity rules.                                        | [Playback catalogue](../apps/server/src/services/playback-catalog.ts) · [Operation scopes](../packages/schemas/src/catalog.ts) · [Film identities](provider-ids-outside-music.md#films-and-file-imports) |

### MusicBrainz series for an album

Open a release-group or release series from **Collections** to see its pinned titles, artist credits and series positions. Grid, List and Table include entries whose match is still open. A linked title opens its album in the app. **Linked album** shows the match evidence, MusicBrainz source and any available Undo action. **Match open** opens the source album inside the app. The series catalogue also has a roster for each entity type.

```mermaid
flowchart TD
    A["Pinned release-group membership"] --> B{"Verified member of this saved collection?"}
    B -->|Yes| C["Open the linked album"]
    B -->|No| D{"Who claims the typed release-group ID?"}
    D -->|One compatible album| E["Show reversible link and its ID evidence"]
    D -->|Conflicting claims| F["Show the source row with Match open"]
    D -->|No known owner| J{"Did this collection's pinned import identify one compatible saved album?"}
    J -->|Yes| K["Show reversible link and its import evidence"]
    J -->|Conflicting observations| F
    J -->|No retained association| G{"Title and complete ordered artist credit unique in Core and locally?"}
    G -->|Yes, compatible with saved decisions| H["Show reversible link and its credit evidence"]
    G -->|No| F
    E --> I["Undo match suppresses this rank and album pairing"]
    H --> I
    K --> I
    I --> F
```

The reversible lookup covers library and shadow albums and permits differences in release year. A dismissal, incompatible identifier or previous Undo can keep the match open. Undo applies to the selected source membership and album. The album, its provider identities and the other ranks retain their existing data. Reading the roster uses the pinned snapshot. [Roster reader](../apps/server/src/services/pinned-series-members.ts) · [Matching and Undo](../apps/server/src/services/musicbrainz-series-rank-matches.ts)

Open **Collections → MusicBrainz series catalogue** to search the full series table from the pinned Core dump. Search by name, alias, disambiguation or MBID. **Series type** uses MusicBrainz’s published classification, including release groups, individual releases, recordings, podcasts, tours and awards. An **Open collection** link indicates that a corresponding collection exists in the app. Loading or browsing the reference catalogue creates no library or shadow items. MusicBrainz also maintains a separate feature for users’ personal collections. [MusicBrainz series](https://musicbrainz.org/doc/Series) · [MusicBrainz user collections](https://musicbrainz.org/doc/Collections)

Open a series to follow its relationships in either direction. MusicBrainz records a “subseries” relationship from parent to child and a “part of” relationship from child to parent. The directory retains each edge, including multiple parents and ended relationships. Award ceremonies and other relationship types keep their own labels. Select the relationship label to open its definition on MusicBrainz. [Series relationship definitions](https://musicbrainz.org/relationships/series-series)

The music **Collections** screen includes saved collections and eligible series from the pinned directory. The source and series-type filters apply across both. The **Members** count in **All** uses source occurrences, including repeated entries. The import state distinguishes available source records from published imports. Open **Album → Sources → MusicBrainz Core** to inspect the pinned release group, source URLs, series membership evidence and available edition data.

**Provider identifiers** shows the album links supplied by the pinned release group and the exact selected edition. The app reads them for existing matches and retained series imports without updating the album or calling the destination provider. A usable identifier also appears on the destination's Sources row, with a link back to the supplying MusicBrainz entity. Provider requests use the verified address before a name lookup. Explicit choices, accepted provider IDs and rejected addresses keep precedence. A Core link supplies an address and leaves the provider's fetch history unchanged.

In **Album data**, **More album info** shows the selected release group or edition's title, artist credit and MusicBrainz IDs. Use **Source section** and the page controls to read the stored fields, including relationship attributes, recording details and per-track credits. When the expanded pack has no entry, the fields in the pinned reference record appear directly below the summary. Opening these views reads the stored snapshot.

Open the album's **Collections** section. The badge opens its collection or series in Media Manager. Its sources button shows the original rank and the evidence for membership. A typed release can show both the edition's own memberships and its release group's memberships. Older shadow imports can use their retained Core identity and import receipt. The **Sources** tab also shows saved provider records and their match evidence. [Album collection evidence](../apps/server/src/services/album-collection-memberships.ts) · [Core series reader](../apps/server/src/services/musicbrainz-core-series.ts)

If the album has no Core match yet, open **Find Match** on the Core row. A saved, accepted MusicBrainz release-group ID opens that group in the pack. A release ID opens the edition. This works even when the local title or artist credit has changed. Conflicting IDs leave the default candidate list empty. You can enter your own search to resolve them. Selecting a result saves the match and makes its group’s series available. Artists follow the same default lookup using an artist ID. [Default lookup and selection](../apps/server/src/services/musicbrainz-source-matches.ts) · [First-match checks](../apps/server/integration/find-match.integration.ts)

A new accepted Core match adds the matched album to its existing in-app series collection. A shadow album remains outside the library. Dismissal or rematching removes memberships supported solely by that Core choice. An independently saved album response or completed series scan supplies the membership and position it reported. Opening the collection reads its pinned roster. The collection also offers an explicit MusicBrainz scan to import members. [Collection publication](../apps/server/src/services/album-collection-publish.ts) · [Integration checks](../apps/server/integration/musicbrainz-series.integration.ts)

A scan of a registered album series uses pinned MusicBrainz pages. It reuses an eligible local album and creates an outside-library shadow for a definitively absent album. An ambiguous identity stays open with its original artist, title, rank and source evidence. The same album can belong to several series at different positions. New shadows retain their typed identity, available source date, credit and artwork reference. The job retains the page that supplied the membership. Opening a series or a source album is read-only. An explicit Discogs URL list includes only entries matched by eligible saved native Discogs identifiers. [Collection publication](../apps/server/src/services/album-collection-publish.ts) · [Repeated and overlapping series scans](../apps/server/integration/musicbrainz-series.integration.ts)

Search the collection directory by series name to choose which series to scan. Open the collection with outside-library items included to inspect the complete scanned membership, or use the outside-only scope to review its shadows. Each scan is scoped to the selected series and capped at 10,000 groups. [Scan validation](../apps/server/src/services/album-collection-scan.ts)

Albums with an earlier accepted Core snapshot show its saved series in Sources immediately. To reconcile their in-app memberships, run `corepack pnpm --filter @repo/server backfill:musicbrainz-core --series --limit 25` to count a page. Add `--apply` to save that page and pass the returned `nextCursor` as `--after` to continue. This mode reads saved matches with no external requests and creates no media. [Backfill command](../apps/server/scripts/backfill-musicbrainz-core.ts)
