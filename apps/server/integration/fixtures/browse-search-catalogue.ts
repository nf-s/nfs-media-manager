import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, vi } from 'vitest'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { env } from '@/env'
import * as schema from '@/schemas/db'

/**
 * A synthetic music library for Album Browse search: owned albums, about
 * fifty unowned catalogue albums per owned one carrying the same kinds of
 * values, and hand-built albums for every searched field and every value
 * that must not match. Invented names and identifiers only.
 *
 * Identifiers:
 * - `owned-<n>` and `catalogue-<n>`: generic owned and unowned albums, with
 *   the rules in `genericAlbumRules` applied to `n`.
 * - `case-<name>`: hand-built albums (`specialAlbums`). An id ending in
 *   `-out` is an unowned twin of an owned case carrying the same values.
 * - `artist-<n>`, `artist-<name>`, `tag-genre-<k>`, `tag-<name>`,
 *   `playlist-*`, `collection-*`, `track-*`: the rows they link.
 */

export const browseSearchCatalogueSizes = {
  integration: { owned: 300, unowned: 15_000 },
  performance: { owned: 1_000, unowned: 50_000 },
} as const
export type BrowseSearchCatalogueSize = keyof typeof browseSearchCatalogueSizes
export type BrowseSearchCatalogueCounts = { owned: number; unowned: number }

/** Each rule applies to generic album `n` when `n` is a multiple of it. */
export const genericAlbumRules = {
  /** `metadata.legacyHidden = 'true'`. */
  archived: 50,
  /** An edition of album `n - 1`. */
  edition: 40,
  /** A second linked artist at billing order 1. */
  secondArtist: 5,
  /** Marrow Quill (`artist-prolific`) at billing order 2. */
  prolificArtist: 10,
  /** Owned: Core credit `Series Voice <n>` at billing order 1. */
  ownedCoreCredit: 6,
  /** Unowned: Core credit `Catalogue Voice <n>` at billing order 3. */
  unownedCoreCredit: 4,
  /** Owned: twenty tracks with `library_track` and `track` rows. */
  tracks: 3,
  /** Unowned: the title starts with Vantablue instead of Lantern. */
  unownedVantablue: 100,
} as const

const every = (n: number, rule: number) => n % rule === 0

/** A generic owned album Browse lists by default: not archived, not an edition. */
export function listedGenericOwned(n: number) {
  return (
    !every(n, genericAlbumRules.archived) &&
    !every(n, genericAlbumRules.edition)
  )
}

/**
 * Text fields declared by the fixture plugin. `fixtureNote` is held by no
 * album except as JSON null; `fixtureScore` is a number and is not searched.
 * Albums also hold `fixtureSecret` and `title` under `metadata.browse`, which
 * no plugin declares.
 */
export const browseSearchPluginFields = [
  { key: 'fixtureMood', label: 'Fixture mood', type: 'text' },
  { key: 'fixtureLabels', label: 'Fixture labels', type: 'text' },
  { key: 'fixtureNote', label: 'Fixture note', type: 'text' },
  { key: 'fixtureScore', label: 'Fixture score', type: 'number' },
] as const

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

type SpecialAlbum = {
  id: string
  title: string
  owned: boolean
  /** Owned albums: days after 2025-06-01 added; the default order is newest first. */
  added?: number
  source?: string
  browse?: { [key: string]: Json }
  archived?: boolean
  editionOf?: string
  coreCredits?: Json
  /** Linked artist credits as [artist id, billing order]. */
  credits?: Array<[string, number]>
  tags?: string[]
  providers?: string[]
}

const musicBrainzId = '00000000-0000-4000-8000-000000000001'
const coreCredit = (
  name: string,
  billingOrder: Json,
  id = musicBrainzId,
): Json => ({ name, billingOrder, musicbrainzId: id })

export const specialAlbums: readonly SpecialAlbum[] = [
  { id: 'case-title', title: 'Quartzline Morning', owned: true, added: 1 },
  { id: 'case-title-out', title: 'Quartzline Evening', owned: false },
  {
    id: 'case-archived',
    title: 'Quartzline Relic',
    owned: true,
    added: 2,
    archived: true,
  },
  {
    id: 'case-edition',
    title: 'Quartzline Morning Deluxe',
    owned: true,
    added: 3,
    editionOf: 'case-title',
  },
  {
    id: 'case-artist',
    title: 'Copper Atlas',
    owned: true,
    added: 4,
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
    id: 'case-core-open',
    title: 'Tin Meadow',
    owned: true,
    added: 5,
    credits: [['artist-2', 0]],
    coreCredits: { credits: [coreCredit('Oskarine Draal', 1)] },
  },
  {
    id: 'case-core-taken',
    title: 'Tin Orchard',
    owned: true,
    added: 6,
    credits: [['artist-3', 0]],
    coreCredits: { credits: [coreCredit('Pellucid Varn', 0)] },
  },
  {
    id: 'case-core-malformed',
    title: 'Tin Lagoon',
    owned: true,
    added: 7,
    coreCredits: {
      credits: [
        coreCredit('Ruskwell Ombre', 'first'),
        coreCredit('Ruskwell Ombre', 2, 'not-an-identifier'),
        coreCredit('Ruskwell Ombre', 1.5),
      ],
    },
  },
  {
    id: 'case-core-malformed-shape',
    title: 'Tin Spindle',
    owned: true,
    added: 8,
    coreCredits: { credits: 'Ruskwell Ombre' },
  },
  {
    id: 'case-core-out',
    title: 'Tin Meadow',
    owned: false,
    coreCredits: { credits: [coreCredit('Oskarine Draal', 0)] },
  },
  {
    id: 'case-album-tag',
    title: 'Velvet Signal',
    owned: true,
    added: 9,
    tags: ['tag-cindral'],
  },
  {
    id: 'case-album-tag-out',
    title: 'Velvet Signal',
    owned: false,
    tags: ['tag-cindral'],
  },
  {
    id: 'case-hidden-tag',
    title: 'Velvet Hinge',
    owned: true,
    added: 10,
    tags: ['tag-smolderine'],
  },
  {
    id: 'case-film-tag',
    title: 'Velvet Lattice',
    owned: true,
    added: 11,
    credits: [['artist-corriveau', 0]],
  },
  {
    id: 'case-artist-tag-canon',
    title: 'Signal Quay',
    owned: true,
    added: 12,
    credits: [['artist-halvard', 0]],
  },
  {
    id: 'case-artist-tag-alias',
    title: 'Signal Ridge',
    owned: true,
    added: 13,
    credits: [['artist-ostrander', 0]],
  },
  {
    id: 'case-artist-tag-identity',
    title: 'Signal Bight',
    owned: true,
    added: 14,
    credits: [['artist-penhallow', 0]],
  },
  {
    id: 'case-artist-tag-hidden',
    title: 'Signal Fold',
    owned: true,
    added: 15,
    credits: [['artist-ilsabet', 0]],
  },
  {
    id: 'case-artist-tag-raw',
    title: 'Signal Weir',
    owned: true,
    added: 16,
    credits: [['artist-tamzel', 0]],
  },
  {
    id: 'case-artist-tag-case',
    title: 'Signal Moor',
    owned: true,
    added: 17,
    credits: [['artist-ulvric', 0]],
  },
  {
    id: 'case-artist-tag-providers',
    title: 'Signal Combe',
    owned: true,
    added: 18,
    credits: [['artist-wendeline', 0]],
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
  {
    id: 'case-country',
    title: 'Atlas Plain',
    owned: true,
    added: 19,
    browse: { country: ['Zelvaria', 'GB'] },
  },
  {
    id: 'case-country-out',
    title: 'Atlas Plain',
    owned: false,
    browse: { country: 'Zelvaria' },
  },
  {
    id: 'case-plugin-string',
    title: 'Atlas Shoal',
    owned: true,
    added: 20,
    browse: { fixtureMood: 'Glimmerdusk' },
  },
  {
    id: 'case-plugin-array',
    title: 'Atlas Brook',
    owned: true,
    added: 21,
    browse: {
      fixtureLabels: ['Orrery Press', 'Tidewell Records'],
      fixtureNote: null,
    },
  },
  {
    id: 'case-plugin-out',
    title: 'Atlas Shoal',
    owned: false,
    browse: { fixtureMood: 'Glimmerdusk', fixtureLabels: ['Tidewell Records'] },
  },
  {
    id: 'case-number',
    title: 'Atlas Tarn',
    owned: true,
    added: 22,
    browse: { fixtureScore: 731953 },
  },
  {
    id: 'case-undeclared',
    title: 'Atlas Fen',
    owned: true,
    added: 23,
    browse: { fixtureSecret: 'Hushmere', title: 'Falsetitle Wren' },
  },
  { id: 'case-playlist-direct', title: 'Moss Arcade', owned: true, added: 24 },
  { id: 'case-playlist-lt', title: 'Moss Gallery', owned: true, added: 25 },
  { id: 'case-playlist-track', title: 'Moss Cloister', owned: true, added: 26 },
  { id: 'case-playlist-out', title: 'Moss Arcade', owned: false },
  { id: 'case-collection', title: 'Moss Rotunda', owned: true, added: 27 },
  {
    id: 'case-collection-track-only',
    title: 'Moss Portico',
    owned: true,
    added: 28,
  },
  { id: 'case-collection-out', title: 'Moss Rotunda', owned: false },
  {
    id: 'case-source',
    title: 'Slate Ferry',
    owned: true,
    added: 29,
    source: 'Quorvane Import',
  },
  {
    id: 'case-source-out',
    title: 'Slate Ferry',
    owned: false,
    source: 'Quorvane Import',
  },
  {
    id: 'case-provider',
    title: 'Slate Ford',
    owned: true,
    added: 30,
    providers: ['zephyrine'],
  },
  {
    id: 'case-provider-out',
    title: 'Slate Ford',
    owned: false,
    providers: ['zephyrine'],
  },
  { id: 'case-percent', title: 'Ninety 100% Proof', owned: true, added: 31 },
  {
    id: 'case-percent-decoy',
    title: 'Ninety 1000 Proof',
    owned: true,
    added: 32,
  },
  { id: 'case-underscore', title: 'snake_case Sonata', owned: true, added: 33 },
  {
    id: 'case-underscore-decoy',
    title: 'snakeXcase Sonata',
    owned: true,
    added: 34,
  },
  { id: 'case-backslash', title: 'Back\\Slash Hymn', owned: true, added: 35 },
  {
    id: 'case-backslash-decoy',
    title: 'BackSlash Hymn',
    owned: true,
    added: 36,
  },
  {
    id: 'case-unicode',
    title: 'Ørvelund Søvnløs',
    owned: true,
    added: 37,
    credits: [['artist-unicode', 0]],
  },
  {
    id: 'case-two-fields',
    title: 'Pallid Meridian',
    owned: true,
    added: 38,
    credits: [['artist-sorrelwick', 0]],
    tags: ['tag-lumenfall'],
  },
  {
    id: 'case-two-fields-title',
    title: 'Meridian Crossing',
    owned: true,
    added: 39,
    tags: ['tag-lumenfall'],
  },
  {
    id: 'case-two-fields-artist',
    title: 'Hollow Pallor',
    owned: true,
    added: 40,
    credits: [['artist-sorrelwick', 0]],
  },
  {
    id: 'case-two-fields-out',
    title: 'Pallid Meridian',
    owned: false,
    credits: [['artist-sorrelwick', 0]],
    tags: ['tag-lumenfall'],
  },
]

/** Artists, artist profiles and tags the hand-built albums link. */
const specialLinksSql = `
  insert into artist (id, name) values
    ('artist-prolific', 'Marrow Quill'),
    ('artist-velmora', 'Velmora Tessend'),
    ('artist-sorrelwick', 'Sorrelwick Hane'),
    ('artist-halvard', 'Halvard Brimm'),
    ('artist-ostrander', 'Ostrander Vey'),
    ('artist-penhallow', 'Penhallow Grue'),
    ('artist-ilsabet', 'Ilsabet Mourne'),
    ('artist-tamzel', 'Tamzel Quiret'),
    ('artist-ulvric', 'Ulvric Fennow'),
    ('artist-wendeline', 'Wendeline Oystrum'),
    ('artist-unicode', 'Ëvadne Çirro'),
    ('artist-corriveau', 'Corriveau Plinth');
  insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data) values
    ('snapshot-halvard', 'artist-halvard', 'musicbrainz', '{}', '{"tags": ["Gossamer Drift"]}'),
    ('snapshot-ostrander', 'artist-ostrander', 'lastfm', '{}', '{"tags": ["Vellichor"]}'),
    ('snapshot-penhallow', 'artist-penhallow', 'lastfm', '{}', '{"tags": ["Starfall  CORE"]}'),
    ('snapshot-ilsabet', 'artist-ilsabet', 'lastfm', '{}', '{"tags": ["Ashgrove", "Smolderine"]}'),
    ('snapshot-tamzel', 'artist-tamzel', 'lastfm', '{}', '{"tags": ["Wyrdling Folk", "  Quillon Bloom "]}'),
    ('snapshot-ulvric', 'artist-ulvric', 'lastfm', '{}', '{"tags": ["QUILLON   bloom"]}'),
    ('snapshot-corriveau', 'artist-corriveau', 'lastfm', '{}', '{"tags": ["Thornwake"]}'),
    ('snapshot-wendeline-old', 'artist-wendeline', 'lastfm', '{}', '{"tags": ["Fernquist"]}'),
    ('snapshot-wendeline-lastfm', 'artist-wendeline', 'lastfm', '{}', '{"tags": ["Brackenfold"]}'),
    ('snapshot-wendeline-musicbrainz', 'artist-wendeline', 'musicbrainz', '{}', '{"tags": ["Saltmarsh Drone"]}');
  insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id) values
    ('artist-halvard', 'musicbrainz', 'snapshot-halvard'),
    ('artist-ostrander', 'lastfm', 'snapshot-ostrander'),
    ('artist-penhallow', 'lastfm', 'snapshot-penhallow'),
    ('artist-ilsabet', 'lastfm', 'snapshot-ilsabet'),
    ('artist-tamzel', 'lastfm', 'snapshot-tamzel'),
    ('artist-ulvric', 'lastfm', 'snapshot-ulvric'),
    ('artist-corriveau', 'lastfm', 'snapshot-corriveau'),
    ('artist-wendeline', 'lastfm', 'snapshot-wendeline-lastfm'),
    ('artist-wendeline', 'musicbrainz', 'snapshot-wendeline-musicbrainz');
  insert into tag (id, media_type, name, kind, hidden) values
    ('tag-cindral', 'album', 'Cindral Wave', 'genre', false),
    ('tag-smolderine', 'album', 'Smolderine', 'genre', true),
    ('tag-thornwake', 'film', 'Thornwake', 'genre', true),
    ('tag-gossamer', 'album', 'Gossamer Drift', 'genre', false),
    ('tag-vellichor', 'album', 'Vellichor', 'genre', false),
    ('tag-murmuration', 'album', 'Murmuration Pop', 'genre', false),
    ('tag-nocturne', 'album', 'Nocturne Static', 'genre', false),
    ('tag-ashgrove', 'album', 'Ashgrove', 'genre', false),
    ('tag-cinderhush', 'album', 'Cinderhush', 'genre', true),
    ('tag-lumenfall', 'album', 'Lumenfall', 'style', false);
  insert into tag_alias (source_tag_id, target_tag_id) values
    ('tag-vellichor', 'tag-murmuration'),
    ('tag-ashgrove', 'tag-cinderhush');
  insert into tag_identity (media_type, normalized_name, kind, tag_id) values
    ('album', 'starfall core', 'genre', 'tag-nocturne');
  insert into media_item (id, slug, media_type, title) values
    ('film-thornwake', 'film-thornwake', 'film', 'Thornwake Signal');
  insert into film (media_item_id) values ('film-thornwake');
  insert into media_item_tag (media_item_id, tag_id) values ('film-thornwake', 'tag-thornwake');
`

/** Tracks, playlists and a collection reaching the hand-built albums. */
const specialMembershipsSql = `
  insert into media_item (id, slug, media_type, title) values
    ('track-corvidae', 'track-corvidae', 'track', 'Corvid Song'),
    ('track-corvidae-out', 'track-corvidae-out', 'track', 'Corvid Song'),
    ('track-duskmantle', 'track-duskmantle', 'track', 'Mantle Song'),
    ('track-everbright', 'track-everbright', 'track', 'Bright Song');
  insert into library_track (media_item_id, album_media_item_id) values
    ('track-corvidae', 'case-playlist-lt'),
    ('track-corvidae-out', 'case-playlist-out'),
    ('track-duskmantle', null),
    ('track-everbright', 'case-collection-track-only');
  insert into track (id, album_media_item_id, track_media_item_id, title, position) values
    ('track-row-duskmantle', 'case-playlist-track', 'track-duskmantle', 'Mantle Song', 1),
    ('track-row-everbright', 'case-collection-track-only', 'track-everbright', 'Bright Song', 1);
  insert into playlist (id, name, kind) values
    ('playlist-brindlewood', 'Brindlewood Mix', 'playlist'),
    ('playlist-corvidae', 'Corvidae Tapes', 'playlist'),
    ('playlist-duskmantle', 'Duskmantle Sessions', 'playlist'),
    ('collection-everbright', 'Everbright Anthology', 'collection');
  insert into playlist_item (playlist_id, media_item_id, position) values
    ('playlist-brindlewood', 'case-playlist-direct', 0),
    ('playlist-brindlewood', 'case-playlist-out', 1),
    ('playlist-corvidae', 'track-corvidae', 0),
    ('playlist-corvidae', 'track-corvidae-out', 1),
    ('playlist-duskmantle', 'track-duskmantle', 0),
    ('collection-everbright', 'case-collection', 0),
    ('collection-everbright', 'case-collection-out', 1),
    ('collection-everbright', 'track-everbright', 2);
`

function genericArtistsSql(artists: number) {
  return `
  insert into artist (id, name)
  select 'artist-' || n, 'Fixture Performer ' || lpad(n::text, 4, '0')
  from generate_series(1, ${artists}) n;
  insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
  select 'snapshot-artist-' || n, 'artist-' || n, 'lastfm', '{}',
    jsonb_build_object('tags', jsonb_build_array(
      'Fixture Genre ' || lpad((1 + n % 20)::text, 2, '0'), 'fixture style ' || n % 9))
  from generate_series(1, ${artists}) n;
  insert into artist_provider_current_state (artist_id, provider, latest_snapshot_id)
  select 'artist-' || n, 'lastfm', 'snapshot-artist-' || n
  from generate_series(1, ${artists}) n;
  insert into tag (id, media_type, name, kind)
  select 'tag-genre-' || k, 'album', 'Fixture Genre ' || lpad(k::text, 2, '0'), 'genre'
  from generate_series(1, 20) k;
  insert into playlist (id, name, kind)
  select 'playlist-generic-' || k, 'Fixture Playlist ' || lpad(k::text, 2, '0'), 'playlist'::playlist_kind
  from generate_series(1, 10) k
  union all
  select 'collection-generic-' || k, 'Fixture Collection ' || lpad(k::text, 2, '0'), 'collection'
  from generate_series(1, 5) k;
`
}

function genericAlbumsSql(
  prefix: 'owned' | 'catalogue',
  count: number,
  artists: number,
) {
  const owned = prefix === 'owned'
  const rules = genericAlbumRules
  const core = owned
    ? { every: rules.ownedCoreCredit, name: 'Series Voice', order: 1 }
    : { every: rules.unownedCoreCredit, name: 'Catalogue Voice', order: 3 }
  const ids = `from generate_series(1, ${count}) n`
  return `
  insert into media_item (id, slug, media_type, title, release_date, source_label, in_library, metadata)
  select '${prefix}-' || n, '${prefix}-' || n, 'album',
    case when ${owned ? 'false' : `n % ${rules.unownedVantablue} = 0`}
      then 'Vantablue ' else 'Lantern ' end
      || (array['Amber', 'Basalt', 'Cobalt', 'Dune', 'Ember', 'Fjord', 'Glacier', 'Harbor'])[1 + n % 8]
      || ' ' || lpad(n::text, 5, '0'),
    date '1990-01-01' + n * 37 % 12000,
    (array['spotify', 'manual', 'discogs list'])[1 + n % 3],
    ${owned},
    jsonb_build_object('browse', jsonb_build_object(
      'country', jsonb_build_array((array['GB', 'SE', 'NZ', 'FR'])[1 + n % 4]),
      'fixtureMood', (array['calm', 'bright', 'dark'])[1 + n % 3],
      'fixtureLabels', jsonb_build_array('Fixture Imprint ' || n % 12),
      'fixtureScore', n % 100))
    || case when n % ${rules.archived} = 0
      then '{"legacyHidden": "true"}'::jsonb else '{}'::jsonb end
    || case when n % ${core.every} = 0
      then jsonb_build_object('${coreSeriesCreditsMetadataKey}', jsonb_build_object('credits',
        jsonb_build_array(jsonb_build_object('name', '${core.name} ' || n,
          'billingOrder', ${core.order}, 'musicbrainzId', '${musicBrainzId}'))))
      else '{}'::jsonb end
  ${ids};
  insert into album (media_item_id, date_added, edition_of_id)
  select '${prefix}-' || n,
    ${owned ? `timestamp '2024-01-01' + n * interval '1 hour'` : 'null'},
    case when n % ${rules.edition} = 0 then '${prefix}-' || (n - 1) end
  ${ids};
  insert into media_credit (media_item_id, artist_id, role, billing_order)
  select '${prefix}-' || n, 'artist-' || (1 + n % ${artists}), 'artist', 0 ${ids}
  union all
  select '${prefix}-' || n, 'artist-' || (1 + (n + 1) % ${artists}), 'artist', 1
  ${ids} where n % ${rules.secondArtist} = 0
  union all
  select '${prefix}-' || n, 'artist-prolific', 'artist', 2
  ${ids} where n % ${rules.prolificArtist} = 0;
  insert into media_item_tag (media_item_id, tag_id)
  select '${prefix}-' || n, 'tag-genre-' || (1 + n % 20) ${ids}
  union
  select '${prefix}-' || n, 'tag-genre-' || (1 + n * 3 % 20) ${ids} where n % 4 = 0;
  insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
  select '${prefix}-' || n || '-' || p.provider, '${prefix}-' || n, p.provider, 'album', '${prefix}-' || n
  ${ids} cross join (values ('spotify', 1), ('musicbrainz', 2), ('discogs', 3)) p(provider, every)
  where n % p.every = 0;
  insert into playlist_item (playlist_id, media_item_id, position)
  select 'playlist-generic-' || (1 + n % 10), '${prefix}-' || n, n
  ${ids} where n % ${owned ? 4 : 20} = 0
  union all
  select 'collection-generic-' || (1 + n % 5), '${prefix}-' || n, n
  ${ids} where n % ${owned ? 6 : 15} = 0;
`
}

function genericTracksSql(owned: number) {
  const tracks = `from generate_series(${genericAlbumRules.tracks}, ${owned}, ${genericAlbumRules.tracks}) n
    cross join generate_series(1, 20) p`
  return `
  insert into media_item (id, slug, media_type, title)
  select 'track-' || n || '-' || p, 'track-' || n || '-' || p, 'track', 'Fixture song ' || p
  ${tracks};
  insert into library_track (media_item_id, album_media_item_id, date_added)
  select 'track-' || n || '-' || p, 'owned-' || n, timestamp '2024-01-01' + n * interval '1 hour'
  ${tracks};
  insert into track (id, album_media_item_id, track_media_item_id, title, position)
  select 'track-row-' || n || '-' || p, 'owned-' || n, 'track-' || n || '-' || p, 'Fixture song ' || p, p
  ${tracks};
  insert into playlist_item (playlist_id, media_item_id, position)
  select 'playlist-generic-' || (1 + n / 3 % 10), 'track-' || n || '-1', 100000 + n
  from generate_series(${genericAlbumRules.tracks}, ${owned}, ${genericAlbumRules.tracks}) n
  where n % 2 = 1;
`
}

function specialAlbumRows() {
  const added = (album: SpecialAlbum) =>
    album.added === undefined
      ? null
      : new Date(Date.UTC(2025, 5, 1 + album.added)).toISOString()
  const metadata = (album: SpecialAlbum) => {
    const value: { [key: string]: Json } = {}
    if (album.browse) value.browse = album.browse
    if (album.archived) value.legacyHidden = 'true'
    if (album.coreCredits !== undefined)
      value[coreSeriesCreditsMetadataKey] = album.coreCredits
    return value
  }
  return {
    albums: specialAlbums.map((album) => ({
      id: album.id,
      title: album.title,
      owned: album.owned,
      source: album.source ?? null,
      metadata: metadata(album),
      added: added(album),
      edition_of: album.editionOf ?? null,
    })),
    credits: specialAlbums.flatMap((album) =>
      (album.credits ?? []).map(([artist, billing]) => ({
        album: album.id,
        artist,
        billing,
      })),
    ),
    tags: specialAlbums.flatMap((album) =>
      (album.tags ?? []).map((tag) => ({ album: album.id, tag })),
    ),
    providers: specialAlbums.flatMap((album) =>
      (album.providers ?? []).map((provider) => ({
        album: album.id,
        provider,
      })),
    ),
  }
}

async function seedSpecialAlbums(pool: pg.Pool) {
  const rows = specialAlbumRows()
  await pool.query(
    `insert into media_item (id, slug, media_type, title, source_label, in_library, metadata, release_date)
    select s.id, s.id, 'album', s.title, s.source, s.owned, s.metadata, date '2010-01-01'
    from jsonb_to_recordset($1::jsonb) s(id text, title text, source text, owned boolean, metadata jsonb)`,
    [JSON.stringify(rows.albums)],
  )
  await pool.query(
    `insert into album (media_item_id, date_added, edition_of_id)
    select s.id, s.added, s.edition_of
    from jsonb_to_recordset($1::jsonb) s(id text, added timestamp, edition_of text)`,
    [JSON.stringify(rows.albums)],
  )
  await pool.query(
    `insert into media_credit (media_item_id, artist_id, role, billing_order)
    select s.album, s.artist, 'artist', s.billing
    from jsonb_to_recordset($1::jsonb) s(album text, artist text, billing int)`,
    [JSON.stringify(rows.credits)],
  )
  await pool.query(
    `insert into media_item_tag (media_item_id, tag_id)
    select s.album, s.tag from jsonb_to_recordset($1::jsonb) s(album text, tag text)`,
    [JSON.stringify(rows.tags)],
  )
  await pool.query(
    `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
    select s.album || '-' || s.provider, s.album, s.provider, 'album', s.album
    from jsonb_to_recordset($1::jsonb) s(album text, provider text)`,
    [JSON.stringify(rows.providers)],
  )
}

/**
 * A disposable database with the catalogue, created before and dropped after
 * the calling file's tests. Mock `@/lib/db` with `database` and the plugin
 * registry with `browseSearchPluginFields`.
 */
export function createBrowseSearchCatalogue(options: {
  size: BrowseSearchCatalogueSize
}) {
  const counts: BrowseSearchCatalogueCounts =
    browseSearchCatalogueSizes[options.size]
  const artists = Math.max(60, Math.round(counts.owned / 3))
  const name = 'browse_search_catalogue_' + randomUUID().replaceAll('-', '')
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
    await pool.query(genericArtistsSql(artists))
    await pool.query(genericAlbumsSql('owned', counts.owned, artists))
    await pool.query(genericAlbumsSql('catalogue', counts.unowned, artists))
    await pool.query(genericTracksSql(counts.owned))
    await seedSpecialAlbums(pool)
    await pool.query(specialMembershipsSql)
    await pool.query('vacuum analyze')
  }, 300_000)

  afterAll(async () => {
    await pool.end()
    if (created) await admin.query('drop database ' + name)
    await admin.end()
    vi.unstubAllGlobals()
  })

  return { name, pool, database, logQuery, counts }
}

/** A query as the Albums routes receive it, before `AlbumQuerySchema`. */
export type BrowseSearchQuery = Readonly<Record<string, string>>
export type BrowseSearchExpectation = { ids: string[]; totalCount: number }
export type BrowseSearchCase = {
  label: string
  query: BrowseSearchQuery
  /** Hand-checked result of the page the query asks for, where stated. */
  expected?: (counts: BrowseSearchCatalogueCounts) => BrowseSearchExpectation
}

const only =
  (...ids: string[]) =>
  (): BrowseSearchExpectation => ({ ids, totalCount: ids.length })

/** Generic owned albums listed by default that `matches`, newest added first. */
const genericOwned =
  (matches: (n: number) => boolean, page = 1, size = 24) =>
  ({ owned }: BrowseSearchCatalogueCounts): BrowseSearchExpectation => {
    const ids = Array.from({ length: owned }, (_, index) => owned - index)
      .filter((n) => listedGenericOwned(n) && matches(n))
      .map((n) => `owned-${n}`)
    return {
      ids: ids.slice((page - 1) * size, page * size),
      totalCount: ids.length,
    }
  }

const playlistFilter = (value: string) =>
  JSON.stringify([{ field: 'playlist', value, mode: 'required' }])

export const browseSearchCases: readonly BrowseSearchCase[] = [
  // One selective word per searched field, and values that must not match.
  { label: 'title', query: { q: 'quartzline' }, expected: only('case-title') },
  {
    label: 'linked artist at a later billing order',
    query: { q: 'velmora' },
    expected: only('case-artist'),
  },
  {
    label: 'Core credit in a vacant billing order',
    query: { q: 'oskarine' },
    expected: only('case-core-open'),
  },
  {
    label: 'Core credit whose billing order a linked credit holds',
    query: { q: 'pellucid' },
    expected: only(),
  },
  {
    label: 'malformed Core credits',
    query: { q: 'ruskwell' },
    expected: only(),
  },
  {
    label: 'album tag',
    query: { q: 'cindral' },
    expected: only('case-album-tag'),
  },
  { label: 'hidden album tag', query: { q: 'smolderine' }, expected: only() },
  {
    label: 'artist tag named like a hidden film tag',
    query: { q: 'thornwake' },
    expected: only('case-film-tag'),
  },
  {
    label: 'artist tag by canonical name',
    query: { q: 'gossamer' },
    expected: only('case-artist-tag-canon'),
  },
  {
    label: 'artist tag by alias target name',
    query: { q: 'murmuration' },
    expected: only('case-artist-tag-alias'),
  },
  {
    label: 'artist tag label replaced by its alias',
    query: { q: 'vellichor' },
    expected: only(),
  },
  {
    label: 'artist tag through tag identity',
    query: { q: 'nocturne' },
    expected: only('case-artist-tag-identity'),
  },
  {
    label: 'artist tag label replaced through tag identity',
    query: { q: 'starfall' },
    expected: only(),
  },
  {
    label: 'artist tag resolving to a hidden alias target',
    query: { q: 'ashgrove' },
    expected: only(),
  },
  {
    label: 'hidden alias target',
    query: { q: 'cinderhush' },
    expected: only(),
  },
  {
    label: 'raw artist tag label',
    query: { q: 'wyrdling' },
    expected: only('case-artist-tag-raw'),
  },
  {
    label: 'artist tag labels differing by case and whitespace',
    query: { q: 'quillon bloom' },
    expected: only('case-artist-tag-case', 'case-artist-tag-raw'),
  },
  {
    label: 'artist tag of the first provider',
    query: { q: 'brackenfold' },
    expected: only('case-artist-tag-providers'),
  },
  {
    label: 'artist tag of the second provider',
    query: { q: 'saltmarsh' },
    expected: only('case-artist-tag-providers'),
  },
  {
    label: 'artist tag on a superseded snapshot',
    query: { q: 'fernquist' },
    expected: only(),
  },
  {
    label: 'country',
    query: { q: 'zelvaria' },
    expected: only('case-country'),
  },
  {
    label: 'plugin text field holding a string',
    query: { q: 'glimmerdusk' },
    expected: only('case-plugin-string'),
  },
  {
    label: 'plugin text field holding an array',
    query: { q: 'tidewell' },
    expected: only('case-plugin-array'),
  },
  { label: 'plugin number field', query: { q: '731953' }, expected: only() },
  {
    label: 'undeclared browse key',
    query: { q: 'hushmere' },
    expected: only(),
  },
  {
    label: 'browse key named like a built-in field',
    query: { q: 'falsetitle' },
    expected: only(),
  },
  {
    label: 'playlist with the album as a member',
    query: { q: 'brindlewood' },
    expected: only('case-playlist-direct'),
  },
  {
    label: 'playlist reaching the album through a library track',
    query: { q: 'corvidae' },
    expected: only('case-playlist-lt'),
  },
  {
    label: 'playlist reaching the album through a track row',
    query: { q: 'duskmantle' },
    expected: only('case-playlist-track'),
  },
  {
    label: 'collection with the album as a member',
    query: { q: 'everbright' },
    expected: only('case-collection'),
  },
  { label: 'source', query: { q: 'quorvane' }, expected: only('case-source') },
  {
    label: 'provider',
    query: { q: 'zephyrine' },
    expected: only('case-provider'),
  },
  { label: 'edition label', query: { q: 'another' }, expected: only() },
  { label: 'miss', query: { q: 'zzqqxxj' }, expected: only() },
  {
    label: 'word only unowned albums hold',
    query: { q: 'vantablue' },
    expected: only(),
  },
  // Broad words.
  {
    label: 'broad word',
    query: { q: 'lantern' },
    expected: genericOwned(() => true),
  },
  {
    label: 'broad word, second page',
    query: { q: 'lantern', page: '2' },
    expected: genericOwned(() => true, 2),
  },
  {
    label: 'artist credited on many albums',
    query: { q: 'marrow' },
    expected: genericOwned((n) => every(n, genericAlbumRules.prolificArtist)),
  },
  {
    label: 'generic Core credits, taken billing orders left out',
    query: { q: 'series voice' },
    expected: genericOwned(
      (n) =>
        every(n, genericAlbumRules.ownedCoreCredit) &&
        !every(n, genericAlbumRules.secondArtist),
    ),
  },
  // Words matching different fields.
  {
    label: 'two words in title and artist',
    query: { q: 'meridian sorrelwick' },
    expected: only('case-two-fields'),
  },
  {
    label: 'two words in album tag and artist',
    query: { q: 'lumenfall sorrelwick' },
    expected: only('case-two-fields'),
  },
  {
    label: 'three words in three fields',
    query: { q: 'sorrelwick lumenfall meridian' },
    expected: only('case-two-fields'),
  },
  {
    label: 'two words in artist tag and title',
    query: { q: 'gossamer signal' },
    expected: only('case-artist-tag-canon'),
  },
  { label: 'two words, broad and selective', query: { q: 'lantern 00042' } },
  // Pattern characters, case and spacing.
  {
    label: 'percent sign',
    query: { q: '100%' },
    expected: only('case-percent'),
  },
  {
    label: 'underscore',
    query: { q: 'snake_case' },
    expected: only('case-underscore'),
  },
  {
    label: 'backslash',
    query: { q: 'back\\slash' },
    expected: only('case-backslash'),
  },
  {
    label: 'mixed case',
    query: { q: 'QuartzLINE' },
    expected: only('case-title'),
  },
  {
    label: 'upper-case country',
    query: { q: 'ZELVARIA' },
    expected: only('case-country'),
  },
  {
    label: 'non-ASCII title',
    query: { q: 'ørvelund' },
    expected: only('case-unicode'),
  },
  { label: 'non-ASCII title in upper case', query: { q: 'ØRVELUND' } },
  {
    label: 'non-ASCII artist',
    query: { q: 'çirro' },
    expected: only('case-unicode'),
  },
  { label: 'one character', query: { q: 'x' } },
  { label: 'two characters', query: { q: 'qu' } },
  {
    label: 'repeated word',
    query: { q: 'quartzline quartzline' },
    expected: only('case-title'),
  },
  {
    label: 'extra whitespace',
    query: { q: '  quartzline   morning  ' },
    expected: only('case-title'),
  },
  // Other options with a search.
  {
    label: 'archived albums included',
    query: { q: 'quartzline', includeArchived: 'true' },
    expected: only('case-archived', 'case-title'),
  },
  {
    label: 'editions listed',
    query: { q: 'quartzline', editions: 'true' },
    expected: only('case-edition', 'case-title'),
  },
  {
    label: 'archived albums and editions',
    query: { q: 'quartzline', includeArchived: 'true', editions: 'true' },
    expected: only('case-edition', 'case-archived', 'case-title'),
  },
  {
    label: 'archived generic albums',
    query: { q: 'lantern', includeArchived: 'true' },
  },
  {
    label: 'title order',
    query: { q: 'signal', sortBy: 'title', direction: 'asc' },
    expected: only(
      'case-artist-tag-identity',
      'case-artist-tag-providers',
      'case-artist-tag-hidden',
      'case-artist-tag-case',
      'case-artist-tag-canon',
      'case-artist-tag-alias',
      'case-artist-tag-raw',
      'case-album-tag',
    ),
  },
  {
    label: 'title order, second page',
    query: {
      q: 'signal',
      sortBy: 'title',
      direction: 'asc',
      size: '3',
      page: '2',
    },
    expected: () => ({
      ids: [
        'case-artist-tag-case',
        'case-artist-tag-canon',
        'case-artist-tag-alias',
      ],
      totalCount: 8,
    }),
  },
  {
    label: 'artist order, broad word',
    query: { q: 'lantern', sortBy: 'artist', direction: 'desc' },
  },
  { label: 'release order', query: { q: 'tin', sortBy: 'releaseDate' } },
  {
    label: 'tag filter, broad word',
    query: { q: 'lantern', tag: 'Fixture Genre 03' },
  },
  {
    label: 'tag filter, selective word',
    query: { q: 'velvet', tag: 'Cindral Wave' },
    expected: only('case-album-tag'),
  },
  {
    label: 'playlist filter',
    query: { q: 'moss', filters: playlistFilter('Brindlewood Mix') },
    expected: only('case-playlist-direct'),
  },
  {
    label: 'playlist filter, broad word',
    query: { q: 'lantern', filters: playlistFilter('Fixture Playlist 02') },
  },
  // Scopes that keep the per-field query.
  {
    label: 'all albums',
    query: { q: 'velmora', libraryScope: 'all' },
    expected: only('case-artist', 'case-artist-out'),
  },
  {
    label: 'all albums, artist tag',
    query: { q: 'gossamer', libraryScope: 'all' },
    expected: only('case-artist-tag-canon', 'case-artist-tag-out'),
  },
  {
    label: 'all albums, two broad words',
    query: { q: 'lantern amber', libraryScope: 'all' },
  },
  {
    label: 'outside the library',
    query: { q: 'quartzline', libraryScope: 'outside' },
    expected: only('case-title-out'),
  },
  {
    label: 'outside the library, unowned word',
    query: { q: 'vantablue', libraryScope: 'outside' },
  },
  // Values no album holds until `browseSearchWrites` writes them, so a
  // search reading rows stored before a write misses them.
  { label: 'written title', query: { q: 'brightwater' } },
  { label: 'written artist name', query: { q: 'thistlemoor' } },
  { label: 'written tag name', query: { q: 'gloamfall' } },
  { label: 'written artist profile tag', query: { q: 'driftmarrow' } },
  { label: 'written plugin value', query: { q: 'sunhollow' } },
  { label: 'written playlist name', query: { q: 'ravenmoor' } },
  { label: 'written provider', query: { q: 'quillfeather' } },
  {
    label: 'written values in two fields',
    query: { q: 'gloamfall thistlemoor' },
  },
]

/**
 * Source writes of every kind a search row reads, each with the cases above
 * or in `browseSearchCases` whose result it changes: a title, an artist name,
 * a tag name, a hidden tag, a tag alias, a replaced artist profile, a plugin
 * value, a playlist name, a track added to a playlist, a provider reference,
 * an album leaving and one joining the library, and a deleted album. Run in
 * order, once.
 */
export const browseSearchWrites: ReadonlyArray<{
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
    label: 'a tag name',
    sql: `update tag set name = 'Gloamfall' where id = 'tag-lumenfall'`,
    cases: ['two words in album tag and artist', 'written tag name'],
  },
  {
    label: 'a hidden tag',
    sql: `update tag set hidden = true where id = 'tag-cindral'`,
    cases: ['album tag'],
  },
  {
    label: 'a tag alias',
    sql: `insert into tag_alias (source_tag_id, target_tag_id) values ('tag-gossamer', 'tag-lumenfall')`,
    cases: ['artist tag by canonical name', 'written tag name'],
  },
  {
    label: 'an artist profile with other tags',
    sql: `insert into artist_provider_snapshot (id, artist_id, provider, payload, normalized_data)
        values ('snapshot-ulvric-2', 'artist-ulvric', 'lastfm', '{}', '{"tags": ["Driftmarrow"]}');
      update artist_provider_current_state set latest_snapshot_id = 'snapshot-ulvric-2'
        where artist_id = 'artist-ulvric'`,
    cases: [
      'artist tag labels differing by case and whitespace',
      'written artist profile tag',
    ],
  },
  {
    label: 'a plugin value',
    sql: `update media_item set metadata = jsonb_set(metadata, '{browse,fixtureMood}', '"Sunhollow"')
      where id = 'case-plugin-string'`,
    cases: ['plugin text field holding a string', 'written plugin value'],
  },
  {
    label: 'a playlist name',
    sql: `update playlist set name = 'Ravenmoor Tapes' where id = 'playlist-corvidae'`,
    cases: [
      'playlist reaching the album through a library track',
      'written playlist name',
    ],
  },
  {
    label: 'a track added to a playlist',
    sql: `insert into playlist_item (playlist_id, media_item_id, position)
      values ('playlist-duskmantle', 'track-everbright', 5)`,
    cases: ['playlist reaching the album through a track row'],
  },
  {
    label: 'a provider reference',
    sql: `insert into provider_reference (id, media_item_id, provider, reference_type, external_id)
      values ('case-title-quillfeather', 'case-title', 'quillfeather', 'album', 'case-title')`,
    cases: ['written provider'],
  },
  {
    label: 'an album leaving the library',
    sql: `update media_item set in_library = false where id = 'case-provider'`,
    cases: ['provider'],
  },
  {
    label: 'an album joining the library',
    sql: `update media_item set in_library = true where id = 'case-title-out'`,
    cases: ['outside the library', 'archived albums included'],
  },
  {
    label: 'a deleted album',
    sql: `delete from media_item where id = 'case-underscore'`,
    cases: ['underscore'],
  },
]
