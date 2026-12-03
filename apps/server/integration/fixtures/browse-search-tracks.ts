import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'

/**
 * A synthetic music library for Tracks Browse search: owned library tracks,
 * unowned track rows carrying the same kinds of values, the albums they link
 * or are listed on, and hand-built tracks for every searched field, every
 * fixed label and every value that must not match. Invented names only.
 *
 * Identifiers:
 * - `track-<n>` (owned) and `outside-<n>` (unowned): generic tracks, with the
 *   rules in `genericTrackRules` applied to `n`.
 * - `album-<k>` (library) and `stray-<k>` (outside the library): generic
 *   albums the generic tracks link and are listed on.
 * - `case-<name>`: hand-built tracks (`specialTracks`). An id ending in
 *   `-out` is an unowned twin of an owned case carrying the same values.
 * - `salbum-<name>`: hand-built albums (`specialTrackAlbums`).
 * - `artist-<n>`, `artist-<name>`, `tag-strata-<k>`, `tag-<name>`,
 *   `playlist-*`, `collection-*`, `row-*`: the rows they link.
 */

export const browseSearchTrackSizes = {
  integration: { owned: 3_000, unowned: 1_500 },
  performance: { owned: 40_000, unowned: 6_000 },
} as const
export type BrowseSearchTrackSize = keyof typeof browseSearchTrackSizes
export type BrowseSearchTrackCounts = { owned: number; unowned: number }

/**
 * Each rule applies to generic track `n` (owned and unowned alike) when `n`
 * modulo the rule's divisor is as stated.
 */
export const genericTrackRules = {
  /** `n % 25 = 0`: the same recording as `n - 1` (title, credits, ISRC, duration). */
  recordingTwin: 25,
  /** `n % 97 = 0`: `metadata.legacyHidden = 'true'`. */
  archived: 97,
  /** `n % 3 = 0`: no Spotify track ID (Unmatched). */
  unmatched: 3,
  /** `source_label` by `n % 5`: spotify, spotify-search, lastfm, none, manual. */
  sourceLabel: 5,
  /** `n % 11 = 0`: `metadata.spotifyTrackSearch`. */
  spotifyTrackSearch: 11,
  /**
   * The album by `n % 10`: 0-6 a library album, 7-8 an album outside the
   * library, 9 none. Listed (a `track` row) on the linked album for 0-5 and
   * 7.
   */
  albumLink: 10,
  /** `n % 4 = 0`: `album_name` `Pressing <n % 40>`. */
  albumName: 4,
  /** `n % 3 = 0` of the recording: Omnivox Choir (`artist-omnivox`) at billing order 1. */
  heavyArtist: 3,
  /** `n % 7 = 0`: in a Mixtape playlist. */
  mixtape: 7,
  /** `n % 13 = 0`: in a Sync Reel playlist (source `spotify`). */
  syncReel: 13,
  /** `n % 17 = 0`: in Hearted Reel (source `spotify-liked`). */
  heartedReel: 17,
  /** `n % 9 = 0`: a `lastfm_track_source` row. */
  lastfmSource: 9,
  /** `n % 23 = 0`: a track tag added by the owner. */
  trackTag: 23,
} as const

type TrackTagRow = {
  tag: string
  owner?: 'added' | 'removed'
  sonovault?: boolean
  verified?: boolean
}

type SpecialTrack = {
  id: string
  title: string
  owned: boolean
  sourceLabel?: string
  /** A Spotify track ID `sp-<id>`. */
  spotify?: boolean
  /** `library_track.album_media_item_id`. */
  album?: string
  albumName?: string
  archived?: boolean
  spotifyTrackSearch?: boolean
  /** Credits as [artist id, billing order, role (default `artist`)]. */
  credits?: Array<[string, number] | [string, number, string]>
  /** `track` rows listing the track; the row's title defaults to the track's. */
  trackRows?: Array<{ album: string; title?: string }>
  playlists?: string[]
  /** One `lastfm_track_source` row; the keys default to the id. */
  lastfm?: { artistKey?: string; trackKey?: string; manual?: boolean }
  trackTags?: TrackTagRow[]
  isrc?: string
  duration?: number
  providers?: string[]
  /** A verified Sonovault key. */
  musicalKey?: string
}

export const specialTrackAlbums: ReadonlyArray<{
  id: string
  title: string
  owned: boolean
  tags?: string[]
}> = [
  {
    id: 'salbum-plain',
    title: 'Plainsong Hall',
    owned: true,
    tags: ['tag-ochreline'],
  },
  { id: 'salbum-thimble', title: 'Thimbleberry Hall', owned: true },
  { id: 'salbum-gorsewick', title: 'Gorsewick Barn', owned: false },
  { id: 'salbum-wickerby', title: 'Wickerby Court', owned: true },
  {
    id: 'salbum-lacquer',
    title: 'Lacquer Hall',
    owned: true,
    tags: ['tag-lacquerine', 'tag-smolderine'],
  },
  { id: 'salbum-spindrift', title: 'Spindrift Hall', owned: true },
  { id: 'salbum-driftless', title: 'Driftless Barn', owned: false },
  { id: 'salbum-flip', title: 'Fallowmere Barn', owned: false },
]

const recordingIsrc = 'ZZREC2600001'

/** Hand-built tracks, added one day apart in this order: the last is newest. */
export const specialTracks: readonly SpecialTrack[] = [
  { id: 'case-title', title: 'Quartzline Morning', owned: true },
  { id: 'case-title-out', title: 'Quartzline Morning', owned: false },
  {
    id: 'case-archived',
    title: 'Quartzline Relic',
    owned: true,
    archived: true,
  },
  {
    id: 'case-trackrow-title',
    title: 'Copperwick Song',
    owned: true,
    trackRows: [{ album: 'salbum-plain', title: 'Phantomline Song' }],
  },
  {
    id: 'case-artist',
    title: 'Copper Atlas',
    owned: true,
    credits: [
      ['artist-1', 0],
      ['artist-velmora', 1],
    ],
  },
  {
    id: 'case-artist-out',
    title: 'Copper Atlas',
    owned: false,
    credits: [['artist-velmora', 0]],
  },
  {
    id: 'case-producer',
    title: 'Copper Lantern',
    owned: true,
    credits: [['artist-quillmarch', 0, 'producer']],
  },
  {
    id: 'case-album-name',
    title: 'Linden Song',
    owned: true,
    album: 'salbum-plain',
    albumName: 'Marigold Pressing',
  },
  {
    id: 'case-album-title',
    title: 'Linnet Song',
    owned: true,
    album: 'salbum-thimble',
  },
  {
    id: 'case-album-title-named',
    title: 'Larch Song',
    owned: true,
    album: 'salbum-thimble',
    albumName: 'Other Pressing Gamma',
  },
  {
    id: 'case-album-title-out',
    title: 'Linnet Song',
    owned: false,
    album: 'salbum-thimble',
  },
  {
    id: 'case-album-stray',
    title: 'Lupin Song',
    owned: true,
    album: 'salbum-gorsewick',
  },
  {
    id: 'case-album-name-only',
    title: 'Lichen Song',
    owned: true,
    albumName: 'Hazelrigg Tapes',
  },
  {
    id: 'case-album-trackrow-only',
    title: 'Loam Song',
    owned: true,
    trackRows: [{ album: 'salbum-wickerby' }],
  },
  {
    id: 'case-playlist',
    title: 'Moss Arcade',
    owned: true,
    playlists: ['playlist-brindlewood'],
  },
  {
    id: 'case-playlist-out',
    title: 'Moss Arcade',
    owned: false,
    playlists: ['playlist-brindlewood'],
  },
  {
    id: 'case-collection',
    title: 'Moss Rotunda',
    owned: true,
    playlists: ['collection-everbright'],
  },
  {
    id: 'case-track-tag-added',
    title: 'Velvet Signal',
    owned: true,
    trackTags: [{ tag: 'tag-cindral', owner: 'added' }],
  },
  {
    id: 'case-track-tag-sonovault',
    title: 'Velvet Hinge',
    owned: true,
    trackTags: [{ tag: 'tag-sorbeline', sonovault: true, verified: true }],
  },
  {
    id: 'case-track-tag-both',
    title: 'Velvet Lattice',
    owned: true,
    trackTags: [{ tag: 'tag-pellucid', owner: 'added', sonovault: true }],
  },
  {
    id: 'case-track-tag-unverified',
    title: 'Velvet Brocade',
    owned: true,
    trackTags: [{ tag: 'tag-tamarisk', sonovault: true }],
  },
  {
    id: 'case-track-tag-removed',
    title: 'Velvet Damask',
    owned: true,
    trackTags: [
      {
        tag: 'tag-wolfsbane',
        owner: 'removed',
        sonovault: true,
        verified: true,
      },
    ],
  },
  {
    id: 'case-track-tag-hidden',
    title: 'Velvet Moire',
    owned: true,
    trackTags: [{ tag: 'tag-hollowmere', owner: 'added' }],
  },
  {
    id: 'case-track-tag-out',
    title: 'Velvet Signal',
    owned: false,
    trackTags: [{ tag: 'tag-cindral', owner: 'added' }],
  },
  {
    id: 'case-album-tag',
    title: 'Lantern Glow',
    owned: true,
    album: 'salbum-lacquer',
  },
  {
    id: 'case-album-tag-trackrow',
    title: 'Lantern Wick',
    owned: true,
    trackRows: [{ album: 'salbum-lacquer' }],
  },
  {
    id: 'case-album-tag-out',
    title: 'Lantern Glow',
    owned: false,
    album: 'salbum-lacquer',
  },
  {
    id: 'case-artist-tag-canon',
    title: 'Signal Quay',
    owned: true,
    credits: [['artist-halvard', 0]],
  },
  {
    id: 'case-artist-tag-alias',
    title: 'Signal Ridge',
    owned: true,
    credits: [['artist-ostrander', 0]],
  },
  {
    id: 'case-artist-tag-identity',
    title: 'Signal Bight',
    owned: true,
    credits: [['artist-penhallow', 0]],
  },
  {
    id: 'case-artist-tag-hidden',
    title: 'Signal Fold',
    owned: true,
    credits: [['artist-ilsabet', 0]],
  },
  {
    id: 'case-artist-tag-raw',
    title: 'Signal Weir',
    owned: true,
    credits: [['artist-tamzel', 0]],
  },
  {
    id: 'case-artist-tag-providers',
    title: 'Signal Combe',
    owned: true,
    credits: [['artist-wendeline', 0]],
  },
  {
    id: 'case-artist-tag-role',
    title: 'Signal Moor',
    owned: true,
    credits: [['artist-corriveau', 0, 'producer']],
  },
  {
    id: 'case-artist-tag-out',
    title: 'Signal Quay',
    owned: false,
    credits: [
      ['artist-halvard', 0],
      ['artist-ostrander', 1],
      ['artist-penhallow', 2],
      ['artist-tamzel', 3],
      ['artist-wendeline', 4],
    ],
  },
  { id: 'case-key', title: 'Keystone Song', owned: true, musicalKey: '12B' },
  {
    id: 'case-provider',
    title: 'Slate Ford',
    owned: true,
    providers: ['zephyrine'],
  },
  {
    id: 'case-redundant',
    title: 'Echoplace Song',
    owned: true,
    sourceLabel: 'lastfm',
    lastfm: { artistKey: 'echo artist', trackKey: 'echoplace song' },
  },
  {
    id: 'case-redundant-peer',
    title: 'Resonant Peer',
    owned: true,
    spotify: true,
  },
  {
    id: 'case-lastfm-manual',
    title: 'Manualine Song',
    owned: true,
    sourceLabel: 'lastfm',
    lastfm: {
      artistKey: 'manual artist',
      trackKey: 'manualine song',
      manual: true,
    },
  },
  // One fixed label each, told apart by a second word.
  {
    id: 'case-source-spotify',
    title: 'Spindrift Alder',
    owned: true,
    playlists: ['playlist-sync-1'],
  },
  {
    id: 'case-source-liked',
    title: 'Spindrift Birch',
    owned: true,
    playlists: ['playlist-hearted'],
  },
  {
    id: 'case-source-album',
    title: 'Spindrift Cedar',
    owned: true,
    trackRows: [{ album: 'salbum-spindrift' }],
  },
  {
    id: 'case-source-album-out',
    title: 'Spindrift Damson',
    owned: true,
    trackRows: [{ album: 'salbum-driftless' }],
  },
  {
    id: 'case-source-lastfm',
    title: 'Spindrift Elder',
    owned: true,
    lastfm: {},
  },
  {
    id: 'case-source-search',
    title: 'Spindrift Fir',
    owned: true,
    spotifyTrackSearch: true,
  },
  {
    id: 'case-match-import',
    title: 'Spindrift Gorse',
    owned: true,
    spotify: true,
    sourceLabel: 'spotify',
  },
  {
    id: 'case-match-search',
    title: 'Spindrift Hazel',
    owned: true,
    spotify: true,
    sourceLabel: 'spotify-search',
  },
  {
    id: 'case-match-album',
    title: 'Spindrift Ivy',
    owned: true,
    spotify: true,
    sourceLabel: 'manual',
  },
  {
    id: 'case-link',
    title: 'Spindrift Juniper',
    owned: true,
    album: 'salbum-spindrift',
  },
  {
    id: 'case-two-fields',
    title: 'Pallid Meridian',
    owned: true,
    credits: [['artist-sorrelwick', 0]],
    trackTags: [{ tag: 'tag-lumenfall', owner: 'added' }],
  },
  {
    id: 'case-two-fields-title',
    title: 'Meridian Crossing',
    owned: true,
    trackTags: [{ tag: 'tag-lumenfall', owner: 'added' }],
  },
  {
    id: 'case-two-fields-artist',
    title: 'Hollow Pallor',
    owned: true,
    credits: [['artist-sorrelwick', 0]],
  },
  {
    id: 'case-two-fields-out',
    title: 'Pallid Meridian',
    owned: false,
    credits: [['artist-sorrelwick', 0]],
    trackTags: [{ tag: 'tag-lumenfall', owner: 'added' }],
  },
  { id: 'case-percent', title: 'Ninety 100% Proof', owned: true },
  { id: 'case-percent-decoy', title: 'Ninety 1000 Proof', owned: true },
  { id: 'case-underscore', title: 'snake_case Sonata', owned: true },
  { id: 'case-underscore-decoy', title: 'snakeXcase Sonata', owned: true },
  { id: 'case-backslash', title: 'Back\\Slash Hymn', owned: true },
  { id: 'case-backslash-decoy', title: 'BackSlash Hymn', owned: true },
  {
    id: 'case-unicode',
    title: 'Ørvelund Søvnløs',
    owned: true,
    credits: [['artist-unicode', 0]],
  },
  // One recording on two releases: a shared ISRC, credits and duration.
  {
    id: 'case-recording-a',
    title: 'Halcyon Drift',
    owned: true,
    credits: [['artist-recorder', 0]],
    isrc: recordingIsrc,
    duration: 200,
    albumName: 'Crestfall Sessions',
  },
  {
    id: 'case-recording-b',
    title: 'Halcyon Drift',
    owned: true,
    credits: [['artist-recorder', 0]],
    isrc: recordingIsrc,
    duration: 201,
    albumName: 'Duneward Live',
  },
  // Tracks `browseSearchTrackWrites` changes.
  {
    id: 'case-flip-member',
    title: 'Kestrelmoor Song',
    owned: true,
    trackRows: [{ album: 'salbum-flip' }],
  },
  { id: 'case-row-new', title: 'Bramblecote Song', owned: true },
  { id: 'case-join-playlist', title: 'Fenwhistle Song', owned: true },
  {
    id: 'case-flip-source',
    title: 'Orrisfield Song',
    owned: true,
    playlists: ['playlist-lindqvane'],
  },
  { id: 'case-join-lastfm', title: 'Pewterlode Song', owned: true },
  { id: 'case-join-search', title: 'Gallowglen Song', owned: true },
  { id: 'case-match-set', title: 'Tansyfold Song', owned: true },
  { id: 'case-label-set', title: 'Thornbury Song', owned: true, spotify: true },
]

/** Artists, artist profiles, tags and playlists the hand-built tracks link. */
const specialLinksSql = `
  insert into artist (id, name) values
    ('artist-omnivox', 'Omnivox Choir'),
    ('artist-velmora', 'Velmora Tessend'),
    ('artist-quillmarch', 'Quillmarch Ostend'),
    ('artist-sorrelwick', 'Sorrelwick Hane'),
    ('artist-halvard', 'Halvard Brimm'),
    ('artist-ostrander', 'Ostrander Vey'),
    ('artist-penhallow', 'Penhallow Grue'),
    ('artist-ilsabet', 'Ilsabet Mourne'),
    ('artist-tamzel', 'Tamzel Quiret'),
    ('artist-wendeline', 'Wendeline Oystrum'),
    ('artist-corriveau', 'Corriveau Plinth'),
    ('artist-unicode', 'Ëvadne Çirro'),
    ('artist-recorder', 'Brannock Vale');
  insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data) values
    ('snapshot-omnivox', 'artist-omnivox', 'lastfm', '{}', '{"tags": ["Chorale Wave"]}'),
    ('snapshot-halvard', 'artist-halvard', 'musicbrainz', '{}', '{"tags": ["Gossamer Drift"]}'),
    ('snapshot-ostrander', 'artist-ostrander', 'lastfm', '{}', '{"tags": ["Vellichor"]}'),
    ('snapshot-penhallow', 'artist-penhallow', 'lastfm', '{}', '{"tags": ["Starfall  CORE"]}'),
    ('snapshot-ilsabet', 'artist-ilsabet', 'lastfm', '{}', '{"tags": ["Ashgrove", "Smolderine"]}'),
    ('snapshot-tamzel', 'artist-tamzel', 'lastfm', '{}', '{"tags": ["Wyrdling Folk", "  Quillon Bloom "]}'),
    ('snapshot-corriveau', 'artist-corriveau', 'lastfm', '{}', '{"tags": ["Thornwake"]}'),
    ('snapshot-wendeline-old', 'artist-wendeline', 'lastfm', '{}', '{"tags": ["Fernquist"]}'),
    ('snapshot-wendeline-lastfm', 'artist-wendeline', 'lastfm', '{}', '{"tags": ["Brackenfold"]}'),
    ('snapshot-wendeline-musicbrainz', 'artist-wendeline', 'musicbrainz', '{}', '{"tags": ["Saltmarsh Drone"]}');
  insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id) values
    ('artist-omnivox', 'lastfm', 'snapshot-omnivox'),
    ('artist-halvard', 'musicbrainz', 'snapshot-halvard'),
    ('artist-ostrander', 'lastfm', 'snapshot-ostrander'),
    ('artist-penhallow', 'lastfm', 'snapshot-penhallow'),
    ('artist-ilsabet', 'lastfm', 'snapshot-ilsabet'),
    ('artist-tamzel', 'lastfm', 'snapshot-tamzel'),
    ('artist-corriveau', 'lastfm', 'snapshot-corriveau'),
    ('artist-wendeline', 'lastfm', 'snapshot-wendeline-lastfm'),
    ('artist-wendeline', 'musicbrainz', 'snapshot-wendeline-musicbrainz');
  insert into tag (id, media_type, name, kind, hidden) values
    ('tag-ubiquiton', 'album', 'Ubiquiton', 'genre', false),
    ('tag-cindral', 'album', 'Cindral Wave', 'genre', false),
    ('tag-sorbeline', 'album', 'Sorbeline', 'genre', false),
    ('tag-pellucid', 'album', 'Pellucid Haze', 'genre', false),
    ('tag-tamarisk', 'album', 'Tamarisk', 'genre', false),
    ('tag-wolfsbane', 'album', 'Wolfsbane', 'genre', false),
    ('tag-hollowmere', 'album', 'Hollowmere', 'genre', true),
    ('tag-lumenfall', 'album', 'Lumenfall', 'style', false),
    ('tag-lacquerine', 'album', 'Lacquerine', 'genre', false),
    ('tag-smolderine', 'album', 'Smolderine', 'genre', true),
    ('tag-ochreline', 'album', 'Ochreline', 'genre', false),
    ('tag-gossamer', 'album', 'Gossamer Drift', 'genre', false),
    ('tag-vellichor', 'album', 'Vellichor', 'genre', false),
    ('tag-murmuration', 'album', 'Murmuration Pop', 'genre', false),
    ('tag-nocturne', 'album', 'Nocturne Static', 'genre', false),
    ('tag-ashgrove', 'album', 'Ashgrove', 'genre', false),
    ('tag-cinderhush', 'album', 'Cinderhush', 'genre', true);
  insert into tag_alias (source_tag_id, target_tag_id) values
    ('tag-vellichor', 'tag-murmuration'),
    ('tag-ashgrove', 'tag-cinderhush');
  insert into tag_identity (media_type, normalized_name, kind, tag_id) values
    ('album', 'starfall core', 'genre', 'tag-nocturne');
  insert into tag_parent (media_type, child_key, parent_key) values
    ('album', 'lacquerine', 'parentwort');
  insert into playlist (id, name, kind, source) values
    ('playlist-brindlewood', 'Brindlewood Mix', 'playlist', null),
    ('playlist-lindqvane', 'Lindqvane Reel', 'playlist', null),
    ('playlist-hearted', 'Hearted Reel', 'playlist', 'spotify-liked'),
    ('playlist-sync-1', 'Sync Reel 1', 'playlist', 'spotify'),
    ('playlist-sync-2', 'Sync Reel 2', 'playlist', 'spotify'),
    ('playlist-sync-3', 'Sync Reel 3', 'playlist', 'spotify'),
    ('collection-everbright', 'Everbright Anthology', 'collection', null);
`

type GenericShape = { artists: number; albums: number; strays: number }

function genericShape(counts: BrowseSearchTrackCounts): GenericShape {
  return {
    artists: Math.max(60, Math.round(counts.owned / 10)),
    albums: Math.round(counts.owned / 10),
    strays: Math.max(30, Math.round(counts.owned / 30)),
  }
}

function genericLinksSql({ artists, albums, strays }: GenericShape) {
  return `
  insert into artist (id, name)
  select 'artist-' || k, 'Fixture Performer ' || lpad(k::text, 4, '0')
  from generate_series(1, ${artists}) k;
  insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
  select 'snapshot-artist-' || k, 'artist-' || k, 'lastfm', '{}',
    jsonb_build_object('tags', jsonb_build_array('Trait ' || lpad((1 + k % 20)::text, 2, '0')))
  from generate_series(1, ${artists}) k;
  insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
  select 'artist-' || k, 'lastfm', 'snapshot-artist-' || k
  from generate_series(1, ${artists}) k;
  insert into tag (id, media_type, name, kind)
  select 'tag-strata-' || k, 'album', 'Strata ' || lpad(k::text, 2, '0'), 'genre'
  from generate_series(1, 20) k;
  insert into playlist (id, name, kind)
  select 'playlist-mixtape-' || k, 'Mixtape ' || lpad(k::text, 2, '0'), 'playlist'::playlist_kind
  from generate_series(1, 10) k;
  insert into media_item (id, slug, media_type, title, in_library)
  select 'album-' || k, 'album-' || k, 'album'::media_type, 'Shelf Record ' || lpad(k::text, 5, '0'), true
  from generate_series(1, ${albums}) k
  union all
  select 'stray-' || k, 'stray-' || k, 'album'::media_type, 'Stray Record ' || lpad(k::text, 5, '0'), false
  from generate_series(1, ${strays}) k;
  insert into album (media_item_id)
  select 'album-' || k from generate_series(1, ${albums}) k
  union all select 'stray-' || k from generate_series(1, ${strays}) k;
  insert into media_item_tag (media_item_id, tag_id)
  select 'album-' || k, 'tag-strata-' || (1 + k % 20) from generate_series(1, ${albums}) k
  union all
  select 'album-' || k, 'tag-ubiquiton' from generate_series(1, ${albums}) k where k % 5 <> 0
  union all
  select 'stray-' || k, 'tag-strata-' || (1 + k * 3 % 20) from generate_series(1, ${strays}) k
  union all
  select 'stray-' || k, 'tag-ubiquiton' from generate_series(1, ${strays}) k where k % 2 = 0;
`
}

function genericTracksSql(
  prefix: 'track' | 'outside',
  count: number,
  { artists, albums, strays }: GenericShape,
) {
  const owned = prefix === 'track'
  const rules = genericTrackRules
  // Unowned rows hold the same values; their positions and playlist
  // positions follow the owned ones.
  const offset = owned ? 0 : 100_000
  const ids = `from generate_series(1, ${count}) n
    cross join lateral (select case when n % ${rules.recordingTwin} = 0 then n - 1 else n end as m) recording`
  const word = `(array['Amber', 'Basalt', 'Cobalt', 'Dune', 'Ember', 'Fjord', 'Glacier', 'Harbor'])[1 + m % 8]`
  const title = owned
    ? `${word} || ' Tune ' || lpad(m::text, 5, '0')`
    : `case when n % 50 = 0 then 'Vantablue' else ${word} end || ' Tune ' || lpad(m::text, 5, '0')`
  const linkedAlbum = `case when n % ${rules.albumLink} <= 6 then 'album-' || (1 + n % ${albums})
    when n % ${rules.albumLink} <= 8 then 'stray-' || (1 + n % ${strays}) end`
  const listedAlbum = `case when n % ${rules.albumLink} <= 5 then 'album-' || (1 + n % ${albums})
    else 'stray-' || (1 + n % ${strays}) end`
  return `
  insert into media_item (id, slug, media_type, title, source_label, in_library, release_date, metadata)
  select '${prefix}-' || n, '${prefix}-' || n, 'track', ${title},
    (array['spotify', 'spotify-search', 'lastfm', null, 'manual'])[1 + n % ${rules.sourceLabel}],
    ${owned}, date '2000-01-01' + m * 7 % 9000,
    jsonb_strip_nulls(jsonb_build_object(
      'legacyHidden', case when n % ${rules.archived} = 0 then 'true'::text end,
      'spotifyTrackSearch', case when n % ${rules.spotifyTrackSearch} = 0
        then jsonb_build_object('query', 'fixture'::text) end))
  ${ids};
  insert into library_track (media_item_id, spotify_track_id, album_media_item_id, album_name,
    date_added, duration_sec, isrc, scrobble_count)
  select '${prefix}-' || n,
    case when n % ${rules.unmatched} <> 0 then '${prefix}-sp-' || n end,
    ${linkedAlbum},
    case when n % ${rules.albumName} = 0 then 'Pressing ' || lpad((n % 40)::text, 2, '0') end,
    timestamp '${owned ? '2024' : '2023'}-01-01' + n * interval '1 hour',
    150 + m % 60, 'ZZFIX${owned ? '26' : '27'}' || lpad(m::text, 5, '0'), n % 101
  ${ids};
  insert into track (id, album_media_item_id, track_media_item_id, title, position)
  select 'row-${prefix}-' || n, ${listedAlbum}, '${prefix}-' || n, ${title}, ${offset} + n
  ${ids} where n % ${rules.albumLink} <= 5 or n % ${rules.albumLink} = 7;
  insert into media_credit (media_item_id, artist_id, role, billing_order)
  select '${prefix}-' || n, 'artist-' || (1 + m % ${artists}), 'artist', 0 ${ids}
  union all
  select '${prefix}-' || n, 'artist-omnivox', 'artist', 1
  ${ids} where m % ${rules.heavyArtist} = 0
  union all
  select '${prefix}-' || n, 'artist-' || (1 + (m + 7) % ${artists}), 'artist', 2
  ${ids} where m % 50 = 0;
  insert into playlist_item (playlist_id, media_item_id, position)
  select 'playlist-mixtape-' || (1 + n % 10), '${prefix}-' || n, ${offset} + n
  ${ids} where n % ${rules.mixtape} = 0
  union all
  select 'playlist-sync-' || (1 + n % 3), '${prefix}-' || n, ${offset} + n
  ${ids} where n % ${rules.syncReel} = 0
  union all
  select 'playlist-hearted', '${prefix}-' || n, ${offset} + n
  ${ids} where n % ${rules.heartedReel} = 0;
  insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
  select 'fixture-listener', '${prefix}-artist-' || n, '${prefix}-title-' || n, '${prefix}-' || n
  ${ids} where n % ${rules.lastfmSource} = 0;
  insert into track_tag (media_item_id, tag_id, owner)
  select '${prefix}-' || n, 'tag-strata-' || (1 + n % 20), 'added'
  ${ids} where n % ${rules.trackTag} = 0;
`
}

function specialRows() {
  const added = (index: number) =>
    new Date(Date.UTC(2030, 0, 1 + index)).toISOString()
  const tracks = specialTracks.map((track, index) => ({ track, index }))
  return {
    albums: specialTrackAlbums.map(({ id, title, owned }) => ({
      id,
      title,
      owned,
    })),
    albumTags: specialTrackAlbums.flatMap((album) =>
      (album.tags ?? []).map((tag) => ({ album: album.id, tag })),
    ),
    items: specialTracks.map((track) => ({
      id: track.id,
      title: track.title,
      owned: track.owned,
      source: track.sourceLabel ?? null,
      metadata: {
        ...(track.archived ? { legacyHidden: 'true' } : {}),
        ...(track.spotifyTrackSearch
          ? { spotifyTrackSearch: { query: 'fixture' } }
          : {}),
      },
    })),
    libraryTracks: tracks.map(({ track, index }) => ({
      id: track.id,
      spotify: track.spotify ? `sp-${track.id}` : null,
      album: track.album ?? null,
      album_name: track.albumName ?? null,
      added: added(index),
      duration: track.duration ?? 180,
      isrc: track.isrc ?? null,
    })),
    credits: specialTracks.flatMap((track) =>
      (track.credits ?? []).map(([artist, billing, role = 'artist']) => ({
        item: track.id,
        artist,
        billing,
        role,
      })),
    ),
    trackRows: tracks.flatMap(({ track, index }) =>
      (track.trackRows ?? []).map((row, position) => ({
        id: `row-${track.id}-${position}`,
        album: row.album,
        item: track.id,
        title: row.title ?? track.title,
        position: 200_000 + index * 10 + position,
      })),
    ),
    playlistItems: tracks.flatMap(({ track, index }) =>
      (track.playlists ?? []).map((playlist) => ({
        playlist,
        item: track.id,
        position: 200_000 + index,
      })),
    ),
    lastfm: specialTracks.flatMap((track) =>
      track.lastfm
        ? [
            {
              item: track.id,
              artist_key: track.lastfm.artistKey ?? track.id,
              track_key: track.lastfm.trackKey ?? track.id,
              manual: track.lastfm.manual ?? false,
            },
          ]
        : [],
    ),
    trackTags: specialTracks.flatMap((track) =>
      (track.trackTags ?? []).map((row) => ({
        item: track.id,
        tag: row.tag,
        owner: row.owner ?? null,
        sonovault: row.sonovault ?? false,
        verified: row.verified ?? false,
      })),
    ),
    providers: specialTracks.flatMap((track) =>
      (track.providers ?? []).map((provider) => ({
        item: track.id,
        provider,
      })),
    ),
    keys: specialTracks.flatMap((track) =>
      track.musicalKey ? [{ item: track.id, key: track.musicalKey }] : [],
    ),
  }
}

async function seedSpecialTracks(pool: pg.Pool) {
  const rows = specialRows()
  const insert = (statement: string, values: unknown[]) =>
    pool.query(statement, [JSON.stringify(values)])
  await insert(
    `insert into media_item (id, slug, media_type, title, in_library)
    select s.id, s.id, 'album', s.title, s.owned
    from jsonb_to_recordset($1::jsonb) s(id text, title text, owned boolean)`,
    rows.albums,
  )
  await insert(
    `insert into album (media_item_id)
    select s.id from jsonb_to_recordset($1::jsonb) s(id text)`,
    rows.albums,
  )
  await insert(
    `insert into media_item_tag (media_item_id, tag_id)
    select s.album, s.tag from jsonb_to_recordset($1::jsonb) s(album text, tag text)`,
    rows.albumTags,
  )
  await insert(
    `insert into media_item (id, slug, media_type, title, source_label, in_library, metadata, release_date)
    select s.id, s.id, 'track', s.title, s.source, s.owned, s.metadata, date '2010-01-01'
    from jsonb_to_recordset($1::jsonb) s(id text, title text, source text, owned boolean, metadata jsonb)`,
    rows.items,
  )
  await insert(
    `insert into library_track (media_item_id, spotify_track_id, album_media_item_id, album_name,
      date_added, duration_sec, isrc)
    select s.id, s.spotify, s.album, s.album_name, s.added, s.duration, s.isrc
    from jsonb_to_recordset($1::jsonb)
      s(id text, spotify text, album text, album_name text, added timestamp, duration int, isrc text)`,
    rows.libraryTracks,
  )
  await insert(
    `insert into media_credit (media_item_id, artist_id, role, billing_order)
    select s.item, s.artist, s.role, s.billing
    from jsonb_to_recordset($1::jsonb) s(item text, artist text, role text, billing int)`,
    rows.credits,
  )
  await insert(
    `insert into track (id, album_media_item_id, track_media_item_id, title, position)
    select s.id, s.album, s.item, s.title, s.position
    from jsonb_to_recordset($1::jsonb) s(id text, album text, item text, title text, position int)`,
    rows.trackRows,
  )
  await insert(
    `insert into playlist_item (playlist_id, media_item_id, position)
    select s.playlist, s.item, s.position
    from jsonb_to_recordset($1::jsonb) s(playlist text, item text, position int)`,
    rows.playlistItems,
  )
  await insert(
    `insert into lastfm_track_source (username, artist_key, track_key, manually_matched, track_media_item_id)
    select 'fixture-listener', s.artist_key, s.track_key, s.manual, s.item
    from jsonb_to_recordset($1::jsonb) s(item text, artist_key text, track_key text, manual boolean)`,
    rows.lastfm,
  )
  await insert(
    `insert into track_tag (media_item_id, tag_id, owner, sonovault, verified)
    select s.item, s.tag, s.owner, s.sonovault, s.verified
    from jsonb_to_recordset($1::jsonb)
      s(item text, tag text, owner text, sonovault boolean, verified boolean)`,
    rows.trackTags,
  )
  await insert(
    `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select s.item || '-' || s.provider, s.item, s.provider, 'track', s.item
    from jsonb_to_recordset($1::jsonb) s(item text, provider text)`,
    rows.providers,
  )
  await insert(
    `insert into track_fact (media_item_id, provider, key_camelot, verified, fetched_at)
    select s.item, 'sonovault', s.key, true, timestamp '2026-01-01'
    from jsonb_to_recordset($1::jsonb) s(item text, key text)`,
    rows.keys,
  )
  // Both Last.fm names have an exact link to a playable library track: the
  // automatic one is redundant in Browse, the manually matched one is not.
  await pool.query(`insert into lastfm_track_link
      (username, artist_key, track_key, track_media_item_id, strategy) values
    ('fixture-listener', 'echo artist', 'echoplace song', 'case-redundant-peer', 'exact'),
    ('fixture-listener', 'manual artist', 'manualine song', 'case-redundant-peer', 'exact')`)
}

/**
 * A disposable database with the library, created before and dropped after
 * the calling file's tests. Mock `@/lib/db` with `database`.
 */
export function createBrowseSearchTracks(options: {
  size: BrowseSearchTrackSize
}) {
  const counts: BrowseSearchTrackCounts = browseSearchTrackSizes[options.size]
  const shape = genericShape(counts)
  const name = 'browse_search_tracks_' + randomUUID().replaceAll('-', '')
  const connection = {
    host: env.DATABASE_HOST,
    port: env.DATABASE_PORT,
    user: env.DATABASE_USER,
    password: env.DATABASE_PASSWORD,
    connectionTimeoutMillis: 5000,
  }
  const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
  const pool = new pg.Pool({
    ...connection,
    database: name,
    max: 4,
    options: '-c jit=off -c timezone=UTC',
  })
  const logQuery = vi.fn<(query: string, params: unknown[]) => void>()
  const database = drizzle(pool, { schema, logger: { logQuery } })
  let created = false

  beforeAll(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('Network requests are forbidden in integration tests')
      }),
    )
    await admin.connect()
    await admin.query('create database ' + name)
    created = true
    // Migrations create temporary tables. End their session so later reads
    // share the application's search path on every pooled connection.
    const migrationClient = await pool.connect()
    try {
      await migrate(drizzle(migrationClient), { migrationsFolder: './drizzle' })
    } finally {
      migrationClient.release(true)
    }
    await pool.query(specialLinksSql)
    await pool.query(genericLinksSql(shape))
    await pool.query(genericTracksSql('track', counts.owned, shape))
    await pool.query(genericTracksSql('outside', counts.unowned, shape))
    await seedSpecialTracks(pool)
    await pool.query('vacuum analyze')
  }, 600_000)

  afterAll(async () => {
    await pool.end()
    if (created) await admin.query('drop database ' + name)
    await admin.end()
    vi.unstubAllGlobals()
  })

  return { name, pool, database, logQuery, counts }
}

/** A query as the Tracks routes receive it, before `TrackQuerySchema`. */
export type BrowseSearchTrackQuery = Readonly<Record<string, string>>
/**
 * How a case is read:
 * - `page`: the `browse-page` and `browse-count` routes (`listTrackBrowsePage`,
 *   `queryBrowseCounts`); `groupRecordings` in the query makes them grouped.
 * - `positions`: those, and the `positions` route (`listTracksAtPositions`).
 * - `artist`: an artist's Tracks (`listArtistTracks`) for the query's
 *   `creatorId`, with the rest of the query as `ArtistTrackQuerySchema`.
 */
export type BrowseSearchTrackRead = 'page' | 'positions' | 'artist'
export type BrowseSearchTrackExpectation = {
  ids: string[]
  totalCount: number
}
export type BrowseSearchTrackCase = {
  label: string
  query: BrowseSearchTrackQuery
  read: BrowseSearchTrackRead
  /** Hand-checked result of the page the query asks for, where stated. */
  expected?: BrowseSearchTrackExpectation
}

const specialIndex = new Map(
  specialTracks.map((track, index) => [track.id, index]),
)

/** Exactly these tracks, in the order given. */
function only(...ids: string[]): BrowseSearchTrackExpectation {
  return { ids, totalCount: ids.length }
}

/** Exactly these hand-built tracks, newest added first (the default order). */
function newestFirst(...ids: string[]): BrowseSearchTrackExpectation {
  const index = (id: string) => {
    const found = specialIndex.get(id)
    if (found === undefined) throw new Error(`No hand-built track ${id}`)
    return found
  }
  return only(...[...ids].sort((a, b) => index(b) - index(a)))
}

function page(
  label: string,
  query: BrowseSearchTrackQuery,
  expected?: BrowseSearchTrackExpectation,
): BrowseSearchTrackCase {
  return { label, query, read: 'page', expected }
}

const filter = (field: string, value: string) =>
  JSON.stringify([{ field, value, mode: 'required' }])

const spindrift = [
  'case-source-spotify',
  'case-source-liked',
  'case-source-album',
  'case-source-album-out',
  'case-source-lastfm',
  'case-source-search',
  'case-match-import',
  'case-match-search',
  'case-match-album',
  'case-link',
]

export const browseSearchTrackCases: readonly BrowseSearchTrackCase[] = [
  // One selective word per searched field.
  page('title', { q: 'quartzline' }, newestFirst('case-title')),
  page(
    'artist at a later billing order',
    { q: 'velmora' },
    newestFirst('case-artist'),
  ),
  page(
    'album by album name',
    { q: 'marigold' },
    newestFirst('case-album-name'),
  ),
  page(
    'album by linked album title',
    { q: 'thimbleberry' },
    newestFirst('case-album-title'),
  ),
  page(
    'album by the title of an album outside the library',
    { q: 'gorsewick' },
    newestFirst('case-album-stray'),
  ),
  page(
    'album name without a linked album',
    { q: 'hazelrigg' },
    newestFirst('case-album-name-only'),
  ),
  page('playlist', { q: 'brindlewood' }, newestFirst('case-playlist')),
  page(
    'track tag added by the owner',
    { q: 'cindral' },
    newestFirst('case-track-tag-added'),
  ),
  page(
    'verified Sonovault track tag',
    { q: 'sorbeline' },
    newestFirst('case-track-tag-sonovault'),
  ),
  page(
    'track tag from Sonovault and the owner',
    { q: 'pellucid' },
    newestFirst('case-track-tag-both'),
  ),
  page(
    'track tag shared by two tracks',
    { q: 'lumenfall' },
    newestFirst('case-two-fields', 'case-two-fields-title'),
  ),
  page('album tag', { q: 'lacquerine' }, newestFirst('case-album-tag')),
  page(
    'album tag of a second album',
    { q: 'ochreline' },
    newestFirst('case-album-name'),
  ),
  page(
    'artist tag by canonical name',
    { q: 'gossamer' },
    newestFirst('case-artist-tag-canon'),
  ),
  page(
    'artist tag by alias target name',
    { q: 'murmuration' },
    newestFirst('case-artist-tag-alias'),
  ),
  page(
    'artist tag through tag identity',
    { q: 'nocturne' },
    newestFirst('case-artist-tag-identity'),
  ),
  page(
    'raw artist tag label',
    { q: 'wyrdling' },
    newestFirst('case-artist-tag-raw'),
  ),
  page(
    'raw artist tag label with spacing',
    { q: 'quillon bloom' },
    newestFirst('case-artist-tag-raw'),
  ),
  page(
    'artist tag of the first provider',
    { q: 'brackenfold' },
    newestFirst('case-artist-tag-providers'),
  ),
  page(
    'artist tag of the second provider',
    { q: 'saltmarsh' },
    newestFirst('case-artist-tag-providers'),
  ),
  page(
    'manually matched Last.fm row',
    { q: 'manualine' },
    newestFirst('case-lastfm-manual'),
  ),
  // Each fixed label, alone and told apart by a second word.
  page('source: Spotify playlists', { q: 'playlists' }),
  page('source and Spotify match: Liked Songs', { q: 'liked' }),
  page('source and Spotify match: Album track list', { q: 'album' }),
  page('source: Last.fm', { q: 'last.fm' }),
  page('source and Spotify match: Spotify track search', { q: 'search' }),
  page('Spotify match: Spotify playlist / Liked Songs', { q: '/' }),
  page('Spotify match: Unmatched', { q: 'unmatched' }),
  page('library album: Not in library', { q: 'not' }),
  page(
    'labelled tracks: Spotify playlists',
    { q: 'spindrift playlists' },
    newestFirst('case-source-spotify'),
  ),
  page(
    'labelled tracks: Liked Songs',
    { q: 'spindrift liked' },
    newestFirst('case-source-liked', 'case-match-import'),
  ),
  page(
    'labelled tracks: Album track list',
    { q: 'spindrift album' },
    newestFirst('case-source-album', 'case-match-album'),
  ),
  page(
    'labelled tracks: Last.fm',
    { q: 'spindrift last.fm' },
    newestFirst('case-source-lastfm'),
  ),
  page(
    'labelled tracks: Spotify track search',
    { q: 'spindrift search' },
    newestFirst('case-source-search', 'case-match-search'),
  ),
  page(
    'labelled tracks: Spotify playlist / Liked Songs',
    { q: 'spindrift /' },
    newestFirst('case-match-import'),
  ),
  page(
    'labelled tracks: Unmatched',
    { q: 'spindrift unmatched' },
    newestFirst(
      ...spindrift.filter(
        (id) =>
          ![
            'case-match-import',
            'case-match-search',
            'case-match-album',
          ].includes(id),
      ),
    ),
  ),
  page(
    'labelled tracks: Not in library',
    { q: 'spindrift not' },
    newestFirst(...spindrift.filter((id) => id !== 'case-link')),
  ),
  page(
    'labelled tracks: In library and Not in library',
    { q: 'spindrift library' },
    newestFirst(...spindrift),
  ),
  // Values that must not match.
  page('track row title', { q: 'phantomline' }, only()),
  page('artist credited in another role', { q: 'quillmarch' }, only()),
  page('album title through a track row alone', { q: 'wickerby' }, only()),
  page('collection', { q: 'everbright' }, only()),
  page('unverified Sonovault track tag', { q: 'tamarisk' }, only()),
  page('track tag removed by the owner', { q: 'wolfsbane' }, only()),
  page('hidden track tag', { q: 'hollowmere' }, only()),
  page('hidden album tag', { q: 'smolderine' }, only()),
  page('tag parent of an album tag', { q: 'parentwort' }, only()),
  page('artist tag label replaced by its alias', { q: 'vellichor' }, only()),
  page(
    'artist tag label replaced through tag identity',
    { q: 'starfall' },
    only(),
  ),
  page(
    'artist tag resolving to a hidden alias target',
    { q: 'ashgrove' },
    only(),
  ),
  page('hidden alias target', { q: 'cinderhush' }, only()),
  page('artist tag on a superseded snapshot', { q: 'fernquist' }, only()),
  page(
    'artist tag of an artist credited in another role',
    { q: 'thornwake' },
    only(),
  ),
  page('musical key', { q: '12b' }, only()),
  page('provider', { q: 'zephyrine' }, only()),
  page('has track tags label', { q: 'yes' }, only()),
  page('archived track', { q: 'relic' }, only()),
  page('redundant Last.fm row', { q: 'echoplace' }, only()),
  page(
    'redundant Last.fm row in title order',
    { q: 'echoplace', sortBy: 'title', direction: 'asc' },
    only(),
  ),
  page('word only unowned tracks hold', { q: 'vantablue' }, only()),
  page('miss', { q: 'zzqqxxj' }, only()),
  page('two field values run together', { q: 'meridiansorrelwick' }, only()),
  // Broad words.
  page('broad title word', { q: 'tune' }),
  page('broad word through a label', { q: 'library' }),
  page('broad label word', { q: 'list' }),
  page('broad word through an album tag', { q: 'ubiquiton' }),
  page('broad word through an artist', { q: 'omnivox' }),
  page('broad word through an artist tag', { q: 'chorale' }),
  // Words matching different fields.
  page(
    'two words in title and artist',
    { q: 'meridian sorrelwick' },
    newestFirst('case-two-fields'),
  ),
  page(
    'two words in track tag and artist',
    { q: 'lumenfall sorrelwick' },
    newestFirst('case-two-fields'),
  ),
  page(
    'three words in three fields',
    { q: 'sorrelwick lumenfall meridian' },
    newestFirst('case-two-fields'),
  ),
  page(
    'two words in artist tag and title',
    { q: 'gossamer signal' },
    newestFirst('case-artist-tag-canon'),
  ),
  page(
    'one word in two tracks',
    { q: 'meridian' },
    newestFirst('case-two-fields', 'case-two-fields-title'),
  ),
  page('two broad words in artist and album tag', { q: 'omnivox ubiquiton' }),
  page('three broad words', { q: 'omnivox ubiquiton tune' }),
  page('broad label and artist', { q: 'liked omnivox' }),
  page(
    'two words, broad and selective',
    { q: 'cobalt 00042' },
    only('track-42'),
  ),
  // Pattern characters, case and spacing.
  page('percent sign', { q: '100%' }, newestFirst('case-percent')),
  page('underscore', { q: 'snake_case' }, newestFirst('case-underscore')),
  page('backslash', { q: 'back\\slash' }, newestFirst('case-backslash')),
  page('mixed case', { q: 'QuartzLINE' }, newestFirst('case-title')),
  page('non-ASCII title', { q: 'ørvelund' }, newestFirst('case-unicode')),
  page('non-ASCII title in upper case', { q: 'ØRVELUND' }),
  page('non-ASCII artist', { q: 'çirro' }, newestFirst('case-unicode')),
  page('one character', { q: 'x' }),
  page('two characters', { q: 'qu' }),
  page(
    'repeated word',
    { q: 'quartzline quartzline' },
    newestFirst('case-title'),
  ),
  page(
    'extra whitespace',
    { q: '  quartzline   morning  ' },
    newestFirst('case-title'),
  ),
  // Orders and pages.
  page(
    'title order',
    { q: 'spindrift', sortBy: 'title', direction: 'asc' },
    only(...spindrift),
  ),
  page(
    'title order, second page',
    { q: 'spindrift', sortBy: 'title', direction: 'asc', size: '3', page: '2' },
    {
      ids: [
        'case-source-album-out',
        'case-source-lastfm',
        'case-source-search',
      ],
      totalCount: spindrift.length,
    },
  ),
  page('title order, broad word', {
    q: 'omnivox',
    sortBy: 'title',
    direction: 'asc',
  }),
  page('title order, two broad words', {
    q: 'omnivox ubiquiton',
    sortBy: 'title',
    direction: 'asc',
  }),
  page('deep page, broad word', { q: 'tune', page: '5' }),
  page('deep page in title order', {
    q: 'omnivox',
    sortBy: 'title',
    direction: 'asc',
    page: '6',
  }),
  page('album order, broad word', { q: 'ubiquiton', sortBy: 'album' }),
  page('oldest first, two words', {
    q: 'omnivox ubiquiton',
    direction: 'asc',
  }),
  page('second Added page, two words', {
    q: 'omnivox ubiquiton',
    page: '2',
  }),
  {
    label: 'positions, broad word',
    query: { q: 'omnivox' },
    read: 'positions',
  },
  {
    label: 'positions, two words',
    query: { q: 'omnivox ubiquiton' },
    read: 'positions',
  },
  {
    label: 'positions in title order',
    query: { q: 'ubiquiton', sortBy: 'title', direction: 'asc' },
    read: 'positions',
  },
  // One recording on two releases.
  page(
    'recording on two releases',
    { q: 'halcyon' },
    newestFirst('case-recording-a', 'case-recording-b'),
  ),
  page(
    'one release of a recording',
    { q: 'crestfall' },
    newestFirst('case-recording-a'),
  ),
  // A group is shown as its first member by ID.
  page(
    'grouped: recording on two releases',
    { q: 'halcyon', groupRecordings: 'true' },
    only('case-recording-a'),
  ),
  page(
    'grouped: one release of a recording',
    { q: 'crestfall', groupRecordings: 'true' },
    newestFirst('case-recording-a'),
  ),
  page('grouped: broad word', { q: 'omnivox', groupRecordings: 'true' }),
  page('grouped: two broad words', {
    q: 'omnivox ubiquiton',
    groupRecordings: 'true',
  }),
  page('grouped: three broad words', {
    q: 'omnivox ubiquiton tune',
    groupRecordings: 'true',
  }),
  page('grouped: scrobble order', {
    q: 'omnivox',
    groupRecordings: 'true',
    sortBy: 'scrobbles',
  }),
  page('grouped: deep page', {
    q: 'tune',
    groupRecordings: 'true',
    page: '4',
  }),
  {
    label: 'grouped: positions',
    query: { q: 'tune', groupRecordings: 'true' },
    read: 'positions',
  },
  // An artist's tracks.
  page(
    'artist scope, selective word',
    { q: 'meridian', creatorId: 'artist-sorrelwick' },
    newestFirst('case-two-fields'),
  ),
  page('artist scope, broad word', {
    q: 'ubiquiton',
    creatorId: 'artist-omnivox',
  }),
  page('artist scope, two words', {
    q: 'cobalt ubiquiton',
    creatorId: 'artist-omnivox',
  }),
  page('artist scope, grouped', {
    q: 'halcyon',
    creatorId: 'artist-recorder',
    groupRecordings: 'true',
  }),
  {
    label: 'artist Tracks, selective word',
    query: { q: 'pallor', creatorId: 'artist-sorrelwick' },
    read: 'artist',
    expected: only('case-two-fields-artist'),
  },
  {
    label: 'artist Tracks, broad word',
    query: { q: 'ubiquiton', creatorId: 'artist-omnivox' },
    read: 'artist',
  },
  // Filters with a search.
  page('playlist filter, broad word', {
    q: 'omnivox',
    filters: filter('playlist', 'Mixtape 03'),
  }),
  page('album tag filter, broad word', {
    q: 'tune',
    filters: filter('albumTag', 'Ubiquiton'),
  }),
  page(
    'source filter, selective word',
    { q: 'spindrift', filters: filter('source', 'Liked Songs') },
    newestFirst('case-source-liked'),
  ),
  page(
    'Last.fm source filter shows a redundant row',
    { q: 'echoplace', filters: filter('source', 'Last.fm') },
    newestFirst('case-redundant'),
  ),
  // Scopes that keep the per-field query.
  page(
    'all tracks',
    { q: 'quartzline', libraryScope: 'all' },
    newestFirst('case-title', 'case-title-out'),
  ),
  page(
    'all tracks, artist tag',
    { q: 'gossamer', libraryScope: 'all' },
    newestFirst('case-artist-tag-canon', 'case-artist-tag-out'),
  ),
  page('all tracks, two broad words', {
    q: 'omnivox ubiquiton',
    libraryScope: 'all',
  }),
  page(
    'outside the library',
    { q: 'quartzline', libraryScope: 'outside' },
    newestFirst('case-title-out'),
  ),
  page('outside the library, unowned word', {
    q: 'vantablue',
    libraryScope: 'outside',
  }),
  // Values no track holds, or labels a track lacks, until
  // `browseSearchTrackWrites` writes them, so a search reading rows stored
  // before a write misses the change.
  page('written title', { q: 'brightwater' }),
  page('written artist name', { q: 'thistlemoor' }),
  page('written album name', { q: 'ravenmoor' }),
  page('written album title', { q: 'sunhollow' }),
  page('written playlist name', { q: 'gloamfall' }),
  page('written tag name', { q: 'driftmarrow' }),
  page('written artist profile tag', { q: 'sigilmoor' }),
  page(
    'album link before a relink',
    { q: 'hazelrigg not' },
    newestFirst('case-album-name-only'),
  ),
  page(
    'album source before the album joins',
    { q: 'kestrelmoor album' },
    only(),
  ),
  page('album source before a track row', { q: 'bramblecote album' }, only()),
  page('Liked Songs before joining', { q: 'fenwhistle liked' }, only()),
  page(
    'Spotify playlists before the source changes',
    { q: 'orrisfield playlists' },
    only(),
  ),
  page('Last.fm before a source row', { q: 'pewterlode last.fm' }, only()),
  page(
    'Spotify track search before the search',
    { q: 'gallowglen search' },
    only(),
  ),
  page(
    'Unmatched before a Spotify ID',
    { q: 'tansyfold unmatched' },
    newestFirst('case-match-set'),
  ),
  page(
    'Spotify match before the source label changes',
    { q: 'thornbury search' },
    only(),
  ),
]

/**
 * Source writes, one for each kind of row a track's search values read (the
 * Stage 2 table), and a track leaving the library, one joining it and a
 * deleted track, each with the cases in `browseSearchTrackCases` whose result
 * it changes. Run in order, once.
 */
export const browseSearchTrackWrites: ReadonlyArray<{
  label: string
  sql: string
  /** The cases whose result the write changes. */
  cases: string[]
}> = [
  {
    label: 'a title',
    sql: `update media_item set title = 'Brightwater Morning' where id = 'case-title'`,
    cases: ['title', 'written title'],
  },
  {
    label: 'an artist name',
    sql: `update artist set name = 'Thistlemoor Hane' where id = 'artist-sorrelwick'`,
    cases: ['two words in title and artist', 'written artist name'],
  },
  {
    label: 'an artist credit',
    sql: `insert into media_credit (media_item_id, artist_id, role, billing_order)
      values ('case-album-title-named', 'artist-velmora', 'artist', 0)`,
    cases: ['artist at a later billing order'],
  },
  {
    label: 'an artist credit removed',
    sql: `delete from media_credit
      where media_item_id = 'case-artist-tag-identity' and artist_id = 'artist-penhallow'`,
    cases: ['artist tag through tag identity'],
  },
  {
    label: 'an album name',
    sql: `update library_track set album_name = 'Ravenmoor Pressing' where media_item_id = 'case-album-name'`,
    cases: ['album by album name', 'written album name'],
  },
  {
    label: 'a linked album title',
    sql: `update media_item set title = 'Sunhollow Hall' where id = 'salbum-thimble'`,
    cases: ['album by linked album title', 'written album title'],
  },
  {
    label: 'a track linked to an album',
    sql: `update library_track set album_media_item_id = 'salbum-lacquer'
      where media_item_id = 'case-album-name-only'`,
    cases: ['album tag', 'album link before a relink'],
  },
  {
    label: 'a track unlinked from its album',
    sql: `update library_track set album_media_item_id = null where media_item_id = 'case-link'`,
    cases: ['labelled tracks: Not in library'],
  },
  {
    label: 'a playlist name',
    sql: `update playlist set name = 'Gloamfall Mix' where id = 'playlist-brindlewood'`,
    cases: ['playlist', 'written playlist name'],
  },
  {
    label: 'a track added to a playlist',
    sql: `insert into playlist_item (playlist_id, media_item_id, position)
      values ('playlist-hearted', 'case-join-playlist', 300000)`,
    cases: ['Liked Songs before joining'],
  },
  {
    label: 'a playlist source',
    sql: `update playlist set source = 'spotify' where id = 'playlist-lindqvane'`,
    cases: ['Spotify playlists before the source changes'],
  },
  {
    label: 'a track tag',
    sql: `insert into track_tag (media_item_id, tag_id, owner)
      values ('case-title', 'tag-cindral', 'added')`,
    cases: ['track tag added by the owner'],
  },
  {
    label: 'a track tag joining Browse',
    sql: `update track_tag set verified = true where media_item_id = 'case-track-tag-unverified'`,
    cases: ['unverified Sonovault track tag'],
  },
  {
    label: 'a tag name',
    sql: `update tag set name = 'Driftmarrow Haze' where id = 'tag-pellucid'`,
    cases: ['track tag from Sonovault and the owner', 'written tag name'],
  },
  {
    label: 'a hidden album tag',
    sql: `update tag set hidden = true where id = 'tag-ochreline'`,
    cases: ['album tag of a second album'],
  },
  {
    label: 'an album tag',
    sql: `insert into media_item_tag (media_item_id, tag_id) values ('salbum-thimble', 'tag-lumenfall')`,
    cases: ['track tag shared by two tracks'],
  },
  {
    label: 'a tag alias',
    sql: `insert into tag_alias (source_tag_id, target_tag_id) values ('tag-gossamer', 'tag-lumenfall')`,
    cases: [
      'artist tag by canonical name',
      'two words in artist tag and title',
    ],
  },
  {
    label: 'an artist profile with other tags',
    sql: `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ('snapshot-tamzel-2', 'artist-tamzel', 'lastfm', '{}', '{"tags": ["Sigilmoor"]}');
      update artist_provider_current_state set latest_snapshot_id = 'snapshot-tamzel-2'
        where artist_id = 'artist-tamzel'`,
    cases: ['raw artist tag label', 'written artist profile tag'],
  },
  {
    label: 'a Last.fm source row',
    sql: `insert into lastfm_track_source (username, artist_key, track_key, track_media_item_id)
      values ('fixture-listener', 'pewterlode artist', 'pewterlode song', 'case-join-lastfm')`,
    cases: ['Last.fm before a source row'],
  },
  {
    label: 'a Spotify track search',
    sql: `update media_item set metadata = coalesce(metadata, '{}'::jsonb)
        || '{"spotifyTrackSearch": {"query": "fixture"}}'::jsonb
      where id = 'case-join-search'`,
    cases: ['Spotify track search before the search'],
  },
  {
    label: 'a track row on a library album',
    sql: `insert into track (id, album_media_item_id, track_media_item_id, title, position)
      values ('row-case-row-new-0', 'salbum-plain', 'case-row-new', 'Bramblecote Song', 300001)`,
    cases: ['album source before a track row'],
  },
  {
    label: 'an album joining the library',
    sql: `update media_item set in_library = true where id = 'salbum-flip'`,
    cases: ['album source before the album joins'],
  },
  {
    label: 'a Spotify track ID',
    sql: `update library_track set spotify_track_id = 'sp-case-match-set'
      where media_item_id = 'case-match-set'`,
    cases: ['Unmatched before a Spotify ID'],
  },
  {
    label: 'a source label',
    sql: `update media_item set source_label = 'spotify-search' where id = 'case-label-set'`,
    cases: ['Spotify match before the source label changes'],
  },
  {
    label: 'a track leaving the library',
    sql: `update media_item set in_library = false where id = 'case-percent'`,
    cases: ['percent sign'],
  },
  {
    label: 'a track joining the library',
    sql: `update media_item set in_library = true where id = 'case-two-fields-out'`,
    cases: ['one word in two tracks'],
  },
  {
    label: 'a deleted track',
    sql: `delete from media_item where id = 'case-underscore'`,
    cases: ['underscore'],
  },
]
