import {
  MusicBrainzLocalAlbumCreditSchema,
  MusicBrainzLocalAlbumSchema,
  MusicBrainzLocalArtistSchema,
  MusicBrainzLocalCandidateSchema,
  MusicBrainzLocalEntityTypeSchema,
  MusicBrainzLocalExportSchema,
  MusicBrainzLocalInputSchema,
  MusicBrainzLocalMatchSchema,
  MusicBrainzLocalRecordingIdentifiersSchema,
  MusicBrainzLocalRecordingSchema,
  MusicBrainzLocalSeriesMembershipSchema,
  MusicBrainzLocalSeriesSchema,
  type MusicBrainzLocalAlbumCredit,
  type MusicBrainzLocalCandidate,
  type MusicBrainzLocalEntityType,
  type MusicBrainzLocalInput,
  type MusicBrainzLocalInputRow,
  type MusicBrainzLocalMatch,
  type MusicBrainzLocalRecordingIdentifiers,
  type MusicBrainzLocalResolution,
} from '@repo/schemas/musicbrainz-local'
import { MusicBrainzIdSchema } from '@repo/schemas/musicbrainz-core'
import { z } from 'zod'
import {
  artistKeys,
  artistNameKey,
  baseTitleKey,
  plainKey,
} from '@/lib/lastfm-album-matching'
import { musicBrainzUrlIdentity } from '@/lib/musicbrainz-url-identities'
import { type MusicBrainzLocalDatabase } from './database'
import {
  artistCreditSql,
  linkRowsSql,
  musicBrainzLocalArtistCreditRowsSql,
  musicBrainzLocalCandidateSql,
  musicBrainzLocalInputInsertSql,
  musicBrainzLocalInputTableSql,
  musicBrainzLocalMatchSql,
  musicBrainzLocalRecordingIdentifierSql,
  musicBrainzLocalReleaseGroupSql,
  musicBrainzLocalSpotifyAlbumReleaseSql,
  partialDateSql,
  seriesParentRowsSql,
  seriesReferenceSql,
  seriesRowsSql,
} from './resolver-sql'

const documents = <Schema extends z.ZodType>(schema: Schema) =>
  z.array(z.object({ document: schema }))

const emptyRow = {
  entityType: null,
  service: null,
  kind: null,
  value: null,
  artistKey: null,
  artistPartKeys: [],
  titleKey: null,
  baseTitleKey: null,
} satisfies Partial<MusicBrainzLocalInputRow>

function artistRow(name: string) {
  const [whole, ...parts] = artistKeys(name)
  return {
    artistKey: whole ?? artistNameKey(name),
    artistPartKeys: parts.filter((part) => part !== whole),
  }
}

/**
 * Turns one input into a row of the resolver's input relation: IDs in the
 * form the database stores, and text as the app's normalized keys.
 */
export function musicBrainzLocalInputRow(
  value: MusicBrainzLocalInput,
): MusicBrainzLocalInputRow {
  const input = MusicBrainzLocalInputSchema.parse(value)
  const row = { ...emptyRow, key: input.key }
  switch (input.type) {
    case 'mbid':
      return {
        ...row,
        type: 'mbid',
        entityType: input.entityType ?? null,
        value: input.mbid,
      }
    case 'external-id':
      return {
        ...row,
        type: 'external-id',
        service: input.service,
        kind: input.kind,
        value: input.value,
      }
    case 'url': {
      const identity = musicBrainzUrlIdentity(input.url)
      return identity
        ? { ...row, type: 'external-id', ...identity }
        : { ...row, type: 'url', value: input.url }
    }
    case 'isrc':
      return {
        ...row,
        type: 'isrc',
        value: input.isrc.replace(/[\s-]/g, '').toUpperCase(),
      }
    case 'barcode':
      return {
        ...row,
        type: 'barcode',
        value: input.barcode.replace(/\D/g, '').replace(/^0+/, ''),
      }
    case 'album':
    case 'recording':
      return {
        ...row,
        type: input.type,
        ...artistRow(input.artist),
        titleKey: plainKey(input.title),
        baseTitleKey: baseTitleKey(input.title),
      }
    case 'artist':
      return { ...row, type: 'artist', ...artistRow(input.name) }
  }
}

const partSeparator = '\u001f'

/** Supplies input rows to one statement as a CTE named `input`. */
function inputCte(rows: readonly MusicBrainzLocalInputRow[]) {
  return {
    sql: `input as materialized (
      select key, type, entity_type, service, kind, value, artist_key,
        coalesce(string_to_array(nullif(parts, ''), chr(31)), '{}') as artist_part_keys,
        title_key, base_title_key
      from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
        $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
        as supplied(key, type, entity_type, service, kind, value, artist_key,
          parts, title_key, base_title_key))`,
    values: [
      rows.map((row) => row.key),
      rows.map((row) => row.type),
      rows.map((row) => row.entityType),
      rows.map((row) => row.service),
      rows.map((row) => row.kind),
      rows.map((row) => row.value),
      rows.map((row) => row.artistKey),
      rows.map((row) => row.artistPartKeys.join(partSeparator)),
      rows.map((row) => row.titleKey),
      rows.map((row) => row.baseTitleKey),
    ],
  }
}

/**
 * Loads input rows into an input relation made with
 * `musicBrainzLocalInputTableSql`, in one statement however many rows there
 * are, none included.
 */
export async function loadMusicBrainzLocalInputRows(
  database: MusicBrainzLocalDatabase,
  table: string,
  rows: readonly MusicBrainzLocalInputRow[],
) {
  const input = inputCte(rows)
  await database.query(
    `with ${input.sql} ${musicBrainzLocalInputInsertSql(table, 'input')}`,
    input.values,
  )
}

const matchRows = z.array(
  z.object({
    key: z.string(),
    entity_type: MusicBrainzLocalEntityTypeSchema,
    mbid: MusicBrainzIdSchema,
    method: MusicBrainzLocalMatchSchema.shape.method,
    ended: z.boolean().nullable(),
    release_groups: MusicBrainzLocalMatchSchema.shape.releaseGroups,
  }),
)

/** Exact matches for a batch of input rows, each with the release groups it leads to. */
export async function matchMusicBrainzLocal(
  database: MusicBrainzLocalDatabase,
  rows: readonly MusicBrainzLocalInputRow[],
): Promise<MusicBrainzLocalMatch[]> {
  if (rows.length === 0) return []
  const input = inputCte(rows)
  const result = await database.query(
    `with ${input.sql},
      matched as materialized (${musicBrainzLocalMatchSql('input')}),
      reached as (
        select key, entity_type, entity_id,
          json_agg(json_build_object(
            'mbid', release_group_mbid, 'releaseMbid', release_mbid)
            order by release_group_id, release_id) as release_groups
        from (${musicBrainzLocalReleaseGroupSql('matched')}) reach
        group by key, entity_type, entity_id)
    select matched.key, matched.entity_type, matched.mbid, matched.method,
      matched.ended,
      coalesce(reached.release_groups, '[]'::json) as release_groups
    from matched
    left join reached on reached.key = matched.key
      and reached.entity_type = matched.entity_type
      and reached.entity_id = matched.entity_id
    order by matched.key, matched.entity_type, matched.entity_id, matched.method`,
    input.values,
  )
  return matchRows.parse(result.rows).map((row) => ({
    key: row.key,
    entityType: row.entity_type,
    mbid: row.mbid,
    method: row.method,
    ended: row.ended,
    releaseGroups: row.release_groups,
  }))
}

const identifierInput = 'musicbrainz_local_identifier_input'

const identifierRows = z.array(
  z.object({
    key: z.string(),
    mbid: MusicBrainzIdSchema,
    method: MusicBrainzLocalRecordingIdentifiersSchema.shape.method,
    length_ms: z.number().int().nullable(),
    isrcs: z.array(z.string()),
    spotify_track_ids: z.array(z.string()),
    tidal_track_ids: z.array(z.string()),
    matched: z.number().int(),
  }),
)

export type MusicBrainzLocalRecordingIdentifierMatches = {
  /** How many recordings the input matched, listed or not. */
  matched: number
  recordings: MusicBrainzLocalRecordingIdentifiers[]
}

/**
 * The recordings a batch of input rows matches, each with its identifiers
 * only, in the order and up to the `limit` of
 * `musicBrainzLocalRecordingIdentifierSql`. Keys without a recording are
 * absent. It takes the set-based path whatever the batch size, because the
 * planner misjudges a small inline batch of names: the rows are loaded into an
 * analysed temporary table that is dropped on commit. `session` must be one
 * session inside a read-write transaction.
 */
export async function matchMusicBrainzLocalRecordingIdentifiers(
  session: MusicBrainzLocalDatabase,
  rows: readonly MusicBrainzLocalInputRow[],
  options: { limit: number },
): Promise<Map<string, MusicBrainzLocalRecordingIdentifierMatches>> {
  const found = new Map<string, MusicBrainzLocalRecordingIdentifierMatches>()
  if (rows.length === 0) return found
  await session.query(`drop table if exists ${identifierInput}`)
  await session.query(
    `${musicBrainzLocalInputTableSql(identifierInput)} on commit drop`,
  )
  await loadMusicBrainzLocalInputRows(session, identifierInput, rows)
  await session.query(`analyze ${identifierInput}`)
  const result = await session.query(
    musicBrainzLocalRecordingIdentifierSql(identifierInput, options),
  )
  for (const row of identifierRows.parse(result.rows)) {
    const matches = found.get(row.key) ?? {
      matched: row.matched,
      recordings: [],
    }
    matches.recordings.push({
      mbid: row.mbid,
      method: row.method,
      lengthMs: row.length_ms,
      isrcs: row.isrcs,
      spotifyTrackIds: row.spotify_track_ids,
      tidalTrackIds: row.tidal_track_ids,
    })
    found.set(row.key, matches)
  }
  return found
}

const spotifyAlbumReleaseRows = z.array(
  z.object({
    album: z.string(),
    facts: z.object({
      mbid: MusicBrainzIdSchema,
      rowId: z.number().int(),
      status: z.string().nullable(),
      formats: z.array(z.string()),
      firstDate: z.string().nullable(),
      countries: z.array(z.string()),
    }),
    release_title: z.string(),
    release_group_mbid: MusicBrainzIdSchema,
    release_credit: z.number().int(),
    tracks: z.array(
      z.object({
        mbid: MusicBrainzIdSchema,
        recordingMbid: MusicBrainzIdSchema,
        mediumPosition: z.number().int(),
        position: z.number().int(),
        title: z.string(),
        lengthMs: z.number().int().nullable(),
        credit: z.number().int(),
        spotifyTrackIds: z.array(z.string()),
      }),
    ),
  }),
)

const artistCreditRows = z.array(
  z.object({ id: z.number().int(), credit: MusicBrainzLocalAlbumCreditSchema }),
)

/** A release that links a Spotify album, with the facts for choosing among several. */
export type MusicBrainzLocalSpotifyAlbumRelease = {
  spotifyAlbumId: string
  mbid: string
  rowId: number
  status: string | null
  formats: string[]
  firstDate: string | null
  countries: string[]
  title: string
  releaseGroupMbid: string
  artistCredit: MusicBrainzLocalAlbumCredit
  tracks: {
    mbid: string
    recordingMbid: string
    mediumPosition: number
    position: number
    title: string
    lengthMs: number | null
    artistCredit: MusicBrainzLocalAlbumCredit
    spotifyTrackIds: string[]
  }[]
}

/**
 * The releases that link each of `spotifyAlbumIds` through a release URL
 * relationship that has not ended, each with its tracks in order and the
 * artist credit of the release and of every track. Albums no release links
 * are absent. Two statements, whatever the number of albums;
 * `beforeStatement` runs before each.
 */
export async function readMusicBrainzLocalSpotifyAlbumReleases(
  database: MusicBrainzLocalDatabase,
  spotifyAlbumIds: readonly string[],
  options: { beforeStatement?: () => Promise<void> } = {},
): Promise<MusicBrainzLocalSpotifyAlbumRelease[]> {
  if (spotifyAlbumIds.length === 0) return []
  await options.beforeStatement?.()
  const releases = spotifyAlbumReleaseRows.parse(
    (
      await database.query(musicBrainzLocalSpotifyAlbumReleaseSql(), [
        [...spotifyAlbumIds],
      ])
    ).rows,
  )
  if (releases.length === 0) return []
  const creditIds = [
    ...new Set(
      releases.flatMap((release) => [
        release.release_credit,
        ...release.tracks.map((track) => track.credit),
      ]),
    ),
  ]
  await options.beforeStatement?.()
  const credits = new Map(
    artistCreditRows
      .parse(
        (
          await database.query(musicBrainzLocalArtistCreditRowsSql(), [
            creditIds,
          ])
        ).rows,
      )
      .map((row) => [row.id, row.credit]),
  )
  const creditOf = (id: number) => {
    const credit = credits.get(id)
    if (!credit) throw new Error('A release track has no artist credit')
    return credit
  }
  return releases.map((release) => ({
    spotifyAlbumId: release.album,
    mbid: release.facts.mbid,
    rowId: release.facts.rowId,
    status: release.facts.status,
    formats: release.facts.formats,
    firstDate: release.facts.firstDate,
    countries: release.facts.countries,
    title: release.release_title,
    releaseGroupMbid: release.release_group_mbid,
    artistCredit: creditOf(release.release_credit),
    tracks: release.tracks.map(({ credit, ...track }) => ({
      ...track,
      artistCredit: creditOf(credit),
    })),
  }))
}

const candidateRows = z.array(
  z.object({
    key: z.string(),
    entity_type: MusicBrainzLocalEntityTypeSchema,
    mbid: MusicBrainzIdSchema,
    name: z.string(),
    artist_credit: z.string().nullable(),
    method: MusicBrainzLocalCandidateSchema.shape.method,
    score: z.number(),
  }),
)

/**
 * Similar names for text rows, scored from 0 to 1. Candidates are suggestions
 * for review; nothing here is an identity match.
 */
export async function findMusicBrainzLocalCandidates(
  database: MusicBrainzLocalDatabase,
  rows: readonly MusicBrainzLocalInputRow[],
  options: { limit?: number; threshold?: number } = {},
): Promise<MusicBrainzLocalCandidate[]> {
  const text = rows.filter(
    (row) =>
      row.type === 'album' || row.type === 'recording' || row.type === 'artist',
  )
  if (text.length === 0) return []
  const input = inputCte(text)
  const result = await database.query(
    `with ${input.sql}, candidate as (
      ${musicBrainzLocalCandidateSql('input', {
        limit: options.limit ?? 5,
        threshold: options.threshold ?? 0.5,
      })})
    select * from candidate`,
    input.values,
  )
  return candidateRows.parse(result.rows).map((row) => ({
    key: row.key,
    entityType: row.entity_type,
    mbid: row.mbid,
    name: row.name,
    artistCredit: row.artist_credit,
    method: row.method,
    score: Math.min(1, Math.max(0, row.score)),
  }))
}

const ids = (values: readonly string[]) => [
  [...new Set(values.map((value) => MusicBrainzIdSchema.parse(value)))],
]

function linksSql(rows: string) {
  return `coalesce((select json_agg(linked.link order by linked.relationship_id)
    from (${rows}) linked), '[]'::json)`
}

function seriesSql(rows: string) {
  return `coalesce((select json_agg(joined.membership
      order by joined.series_id, joined.position)
    from (${rows}) joined), '[]'::json)`
}

const releaseSql = `json_build_object(
  'mbid', release.gid, 'title', release.name,
  'disambiguation', release.comment,
  'artistCredit', ${artistCreditSql('release.artist_credit')},
  'status', (select name from musicbrainz.release_status status
    where status.id = release.status),
  'packaging', (select name from musicbrainz.release_packaging packaging
    where packaging.id = release.packaging),
  'barcode', release.barcode,
  'coverArt', (select meta.cover_art_presence from musicbrainz.release_meta meta
    where meta.id = release.id),
  'events', coalesce((
    select json_agg(json_build_object('date', event.date, 'country', event.country)
      order by event.date nulls last, event.country nulls last)
    from (
      select ${partialDateSql('dated.date')} as date,
        coalesce((select min(iso.code) from musicbrainz.iso_3166_1 iso
          where iso.area = dated.country), area.name) as country
      from musicbrainz.release_country dated
      join musicbrainz.area area on area.id = dated.country
      where dated.release = release.id
      union all
      select ${partialDateSql('dated.date')}, null
      from musicbrainz.release_unknown_country dated
      where dated.release = release.id
    ) event), '[]'::json),
  'labels', coalesce((
    select json_agg(json_build_object(
      'mbid', label.gid, 'name', label.name,
      'catalogNumber', issued.catalog_number) order by issued.id)
    from musicbrainz.release_label issued
    left join musicbrainz.label label on label.id = issued.label
    where issued.release = release.id), '[]'::json),
  'media', coalesce((
    select json_agg(json_build_object(
      'position', medium.position,
      'format', (select name from musicbrainz.medium_format format
        where format.id = medium.format),
      'trackCount', medium.track_count) order by medium.position)
    from musicbrainz.medium medium
    where medium.release = release.id), '[]'::json))`

/** Release groups by MBID, each with every release, link and series membership. */
export async function readMusicBrainzLocalAlbums(
  database: MusicBrainzLocalDatabase,
  releaseGroupMbids: readonly string[],
) {
  if (releaseGroupMbids.length === 0) return []
  const result = await database.query(
    `select json_build_object(
      'mbid', release_group.gid, 'title', release_group.name,
      'disambiguation', release_group.comment,
      'primaryType', (select name from musicbrainz.release_group_primary_type type
        where type.id = release_group.type),
      'secondaryTypes', coalesce((
        select json_agg(type.name order by type.name)
        from musicbrainz.release_group_secondary_type_join joined
        join musicbrainz.release_group_secondary_type type
          on type.id = joined.secondary_type
        where joined.release_group = release_group.id), '[]'::json),
      'firstReleaseDate', (select ${partialDateSql('meta.first_release_date')}
        from musicbrainz.release_group_meta meta
        where meta.id = release_group.id),
      'artistCredit', ${artistCreditSql('release_group.artist_credit')},
      'releases', coalesce((
        select json_agg(${releaseSql} order by release.id)
        from musicbrainz.release release
        where release.release_group = release_group.id), '[]'::json),
      'links', ${linksSql(`
        ${linkRowsSql('release-group', 'release_group.id', 'release_group.gid')}
        union all
        select edition.link, edition.relationship_id
        from musicbrainz.release release
        cross join lateral (
          ${linkRowsSql('release', 'release.id', 'release.gid')}) edition
        where release.release_group = release_group.id`)},
      'series', ${seriesSql(`
        ${seriesRowsSql('release-group', 'release_group.id', 'release_group.gid')}
        union all
        select edition.membership, edition.series_id, edition.position
        from musicbrainz.release release
        cross join lateral (
          ${seriesRowsSql('release', 'release.id', 'release.gid')}) edition
        where release.release_group = release_group.id`)}
    ) as document
    from musicbrainz.release_group release_group
    where release_group.gid = any($1::uuid[])
    order by release_group.id`,
    ids(releaseGroupMbids),
  )
  return documents(MusicBrainzLocalAlbumSchema)
    .parse(result.rows)
    .map((row) => row.document)
}

function aliasesSql(table: 'artist' | 'recording', id: string) {
  return `coalesce((
    select json_agg(json_build_object(
      'name', alias.name, 'sortName', alias.sort_name, 'locale', alias.locale,
      'type', (select name from musicbrainz.${table}_alias_type type
        where type.id = alias.type),
      'primary', alias.primary_for_locale) order by alias.id)
    from musicbrainz.${table}_alias alias
    where alias.${table} = ${id}), '[]'::json)`
}

/** Artists by MBID with aliases, credited names, links and series. */
export async function readMusicBrainzLocalArtists(
  database: MusicBrainzLocalDatabase,
  artistMbids: readonly string[],
) {
  if (artistMbids.length === 0) return []
  const result = await database.query(
    `select json_build_object(
      'mbid', artist.gid, 'name', artist.name, 'sortName', artist.sort_name,
      'disambiguation', artist.comment,
      'type', (select name from musicbrainz.artist_type type
        where type.id = artist.type),
      'area', (select name from musicbrainz.area area where area.id = artist.area),
      'aliases', ${aliasesSql('artist', 'artist.id')},
      'creditedNames', coalesce((
        select json_agg(credited.name order by credited.name)
        from (select distinct name from musicbrainz.artist_credit_name credited
          where credited.artist = artist.id and credited.name <> artist.name
        ) credited), '[]'::json),
      'links', ${linksSql(linkRowsSql('artist', 'artist.id', 'artist.gid'))},
      'series', ${seriesSql(seriesRowsSql('artist', 'artist.id', 'artist.gid'))}
    ) as document
    from musicbrainz.artist artist
    where artist.gid = any($1::uuid[])
    order by artist.id`,
    ids(artistMbids),
  )
  return documents(MusicBrainzLocalArtistSchema)
    .parse(result.rows)
    .map((row) => row.document)
}

/** Recordings by MBID with ISRCs, aliases, links, series and the tracks that use them. */
export async function readMusicBrainzLocalRecordings(
  database: MusicBrainzLocalDatabase,
  recordingMbids: readonly string[],
  options: { appearanceLimit?: number } = {},
) {
  if (recordingMbids.length === 0) return []
  const result = await database.query(
    `select json_build_object(
      'mbid', recording.gid, 'title', recording.name,
      'disambiguation', recording.comment, 'lengthMs', recording.length,
      'video', recording.video,
      'artistCredit', ${artistCreditSql('recording.artist_credit')},
      'isrcs', coalesce((
        select json_agg(trim(isrc.isrc) order by isrc.isrc)
        from musicbrainz.isrc isrc where isrc.recording = recording.id), '[]'::json),
      'aliases', ${aliasesSql('recording', 'recording.id')},
      'links', ${linksSql(linkRowsSql('recording', 'recording.id', 'recording.gid'))},
      'series', ${seriesSql(seriesRowsSql('recording', 'recording.id', 'recording.gid'))},
      'appearanceCount', (select count(*)::integer from musicbrainz.track track
        where track.recording = recording.id),
      'appearances', coalesce((
        select json_agg(appearance.document order by appearance.release_id,
          appearance.medium_position, appearance.track_position)
        from (
          select json_build_object(
            'releaseGroupMbid', release_group.gid, 'releaseMbid', release.gid,
            'trackMbid', track.gid, 'mediumPosition', medium.position,
            'trackPosition', track.position, 'trackNumber', track.number)
            as document,
            release.id as release_id, medium.position as medium_position,
            track.position as track_position
          from musicbrainz.track track
          join musicbrainz.medium medium on medium.id = track.medium
          join musicbrainz.release release on release.id = medium.release
          join musicbrainz.release_group release_group
            on release_group.id = release.release_group
          where track.recording = recording.id
          order by release.id, medium.position, track.position
          limit $2
        ) appearance), '[]'::json)
    ) as document
    from musicbrainz.recording recording
    where recording.gid = any($1::uuid[])
    order by recording.id`,
    [...ids(recordingMbids), options.appearanceLimit ?? 500],
  )
  return documents(MusicBrainzLocalRecordingSchema)
    .parse(result.rows)
    .map((row) => row.document)
}

const memberNames = [
  ['artist', 'artist', null],
  ['event', 'event', null],
  ['recording', 'recording', 'artist_credit'],
  ['release', 'release', 'artist_credit'],
  ['release-group', 'release_group', 'artist_credit'],
  ['series', 'series', null],
  ['work', 'work', null],
] as const

/** Series by MBID with type, direct parents, links and members in display order. */
export async function readMusicBrainzLocalSeries(
  database: MusicBrainzLocalDatabase,
  seriesMbids: readonly string[],
  options: { memberLimit?: number; memberOffset?: number } = {},
) {
  if (seriesMbids.length === 0) return []
  const name = memberNames
    .map(
      ([type, table]) => `when '${type}' then (select entity.name::text
        from musicbrainz.${table} entity where entity.id = member.member_id)`,
    )
    .join('\n')
  const credit = memberNames
    .filter(([, , column]) => column !== null)
    .map(
      ([type, table]) => `when '${type}' then (select credit.name::text
        from musicbrainz.${table} entity
        join musicbrainz.artist_credit credit on credit.id = entity.artist_credit
        where entity.id = member.member_id)`,
    )
    .join('\n')
  const result = await database.query(
    `select json_build_object(
      'mbid', series.gid, 'name', series.name, 'disambiguation', series.comment,
      'type', series_type.name,
      'memberType', replace(series_type.entity_type, '_', '-'),
      'ordering', ordering.name,
      'memberCount', (select count(*)::integer
        from media_manager.series_member member
        where member.series_id = series.id),
      'parents', coalesce((
        select json_agg(json_build_object(
          'series', ${seriesReferenceSql('parent.series_id')},
          'relationship', parent.relationship,
          'position', parent.position, 'number', parent.number)
          order by parent.series_id, parent.relationship)
        from (${seriesParentRowsSql('series.id')}) parent), '[]'::json),
      'links', ${linksSql(linkRowsSql('series', 'series.id', 'series.gid'))},
      'members', coalesce((
        select json_agg(json_build_object(
          'entityType', member.member_type, 'mbid', member.member_gid,
          'name', case member.member_type ${name} end,
          'artistCredit', case member.member_type ${credit} end,
          'position', member.position, 'number', member.number,
          'ended', member.ended) order by member.position)
        from (
          select * from media_manager.series_member member
          where member.series_id = series.id
          order by member.position
          limit $2 offset $3
        ) member), '[]'::json)
    ) as document
    from musicbrainz.series series
    join musicbrainz.series_type series_type on series_type.id = series.type
    join musicbrainz.series_ordering_type ordering
      on ordering.id = series.ordering_type
    where series.gid = any($1::uuid[])
    order by series.id`,
    [
      ...ids(seriesMbids),
      options.memberLimit ?? 10000,
      options.memberOffset ?? 0,
    ],
  )
  return documents(MusicBrainzLocalSeriesSchema)
    .parse(result.rows)
    .map((row) => row.document)
}

const seriesEntityTables = {
  artist: 'artist',
  event: 'event',
  recording: 'recording',
  release: 'release',
  'release-group': 'release_group',
  series: 'series',
  work: 'work',
} as const

/** The series an entity belongs to, with type, position, source number and parent series. */
export async function readMusicBrainzLocalSeriesMemberships(
  database: MusicBrainzLocalDatabase,
  entityType: keyof typeof seriesEntityTables,
  mbids: readonly string[],
) {
  if (mbids.length === 0) return []
  const result = await database.query(
    `select joined.membership as document
    from musicbrainz.${seriesEntityTables[entityType]} entity
    cross join lateral (
      ${seriesRowsSql(entityType, 'entity.id', 'entity.gid')}) joined
    where entity.gid = any($1::uuid[])
    order by entity.id, joined.series_id, joined.position`,
    ids(mbids),
  )
  return documents(MusicBrainzLocalSeriesMembershipSchema)
    .parse(result.rows)
    .map((row) => row.document)
}

/** Which export the database was built from. */
export async function readMusicBrainzLocalExport(
  database: MusicBrainzLocalDatabase,
) {
  const result = await database.query(
    `select json_build_object(
      'exportName', export_name, 'exportTimestamp', export_timestamp,
      'schemaSequence', schema_sequence, 'schemaCommit', schema_commit,
      'builtAt', built_at) as document
    from media_manager.export_info order by built_at desc limit 1`,
  )
  return (
    documents(MusicBrainzLocalExportSchema).parse(result.rows)[0]?.document ??
    null
  )
}

const mbidsOf = (
  matches: readonly MusicBrainzLocalMatch[],
  type: MusicBrainzLocalEntityType,
) =>
  matches
    .filter((match) => match.entityType === type)
    .map((match) => match.mbid)

/**
 * Resolves a batch from the local database only. Every input comes back under
 * its key with its exact matches; text inputs without one also get trigram
 * candidates. With `details`, the release groups, artists and recordings the
 * matches reach are returned once each.
 */
export async function resolveMusicBrainzLocal(
  database: MusicBrainzLocalDatabase,
  inputs: readonly MusicBrainzLocalInput[],
  options: {
    details?: boolean
    candidates?: boolean
    candidateLimit?: number
    appearanceLimit?: number
  } = {},
): Promise<MusicBrainzLocalResolution> {
  const rows = inputs.map(musicBrainzLocalInputRow)
  if (new Set(rows.map((row) => row.key)).size !== rows.length) {
    throw new Error('Resolver input keys must be unique within a batch')
  }
  const matches = await matchMusicBrainzLocal(database, rows)
  const matched = new Set(matches.map((match) => match.key))
  const candidates =
    options.candidates === false
      ? []
      : await findMusicBrainzLocalCandidates(
          database,
          rows.filter((row) => !matched.has(row.key)),
          { limit: options.candidateLimit },
        )
  const details = options.details !== false
  const results = new Map(
    rows.map((row) => [
      row.key,
      {
        key: row.key,
        matches: new Array<Omit<MusicBrainzLocalMatch, 'key'>>(),
        candidates: new Array<Omit<MusicBrainzLocalCandidate, 'key'>>(),
      },
    ]),
  )
  for (const match of matches) {
    results.get(match.key)?.matches.push({
      entityType: match.entityType,
      mbid: match.mbid,
      method: match.method,
      ended: match.ended,
      releaseGroups: match.releaseGroups,
    })
  }
  for (const candidate of candidates) {
    results.get(candidate.key)?.candidates.push({
      entityType: candidate.entityType,
      mbid: candidate.mbid,
      name: candidate.name,
      artistCredit: candidate.artistCredit,
      method: candidate.method,
      score: candidate.score,
    })
  }
  return {
    results: [...results.values()],
    albums: details
      ? await readMusicBrainzLocalAlbums(
          database,
          matches.flatMap((match) =>
            match.releaseGroups.map((reached) => reached.mbid),
          ),
        )
      : [],
    artists: details
      ? await readMusicBrainzLocalArtists(database, mbidsOf(matches, 'artist'))
      : [],
    recordings: details
      ? await readMusicBrainzLocalRecordings(
          database,
          mbidsOf(matches, 'recording'),
          { appearanceLimit: options.appearanceLimit },
        )
      : [],
  }
}
