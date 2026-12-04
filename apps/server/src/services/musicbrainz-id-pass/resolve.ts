import { MusicBrainzIdSchema } from '@repo/schemas/musicbrainz-core'
import {
  MusicBrainzIdPassMatchSchema,
  MusicBrainzIdPassReleaseSchema,
  type MusicBrainzIdPassIdentity,
  type MusicBrainzIdPassItem,
  type MusicBrainzIdPassMatch,
  type MusicBrainzIdPassResolution,
} from '@repo/schemas/musicbrainz-id-pass'
import {
  MusicBrainzLocalEntityTypeSchema,
  MusicBrainzLocalInputSchema,
  MusicBrainzLocalMatchMethodSchema,
  type MusicBrainzLocalInput,
  type MusicBrainzLocalInputRow,
} from '@repo/schemas/musicbrainz-local'
import { z } from 'zod'
import { type MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import {
  loadMusicBrainzLocalInputRows,
  musicBrainzLocalInputRow,
} from '@/services/musicbrainz-local/resolver'
import {
  musicBrainzLocalIdCandidateSql,
  musicBrainzLocalInputTableSql,
  musicBrainzLocalMatchSql,
  musicBrainzLocalRecordingIdentityTableSql,
  musicBrainzLocalReleaseFactsSql,
  musicBrainzLocalReleaseGroupSql,
  musicBrainzLocalSharedRecordingSql,
} from '@/services/musicbrainz-local/resolver-sql'
import type { MusicBrainzIdPassRecordingFacts } from './held-mbid'

const tables = {
  input: 'musicbrainz_id_pass_input',
  name: 'musicbrainz_id_pass_name',
  track: 'musicbrainz_id_pass_track',
  target: 'musicbrainz_id_pass_target',
  candidate: 'musicbrainz_id_pass_candidate',
}

/*
 * Input keys are `<kind>:<index>#<n>` for the item's nth identity and
 * `<kind>:<index>#name` for its artist and title; `<kind>:<index>` is the
 * owner of the item's track identities. The SQL below reads the kind and owner
 * back with split_part.
 */
const ownerKey = (item: MusicBrainzIdPassItem, index: number) =>
  `${item.kind}:${String(index)}`
const nameSuffix = 'name'

/** An identity as a resolver input, or null when it cannot be one. */
function identityInput(
  key: string,
  identity: MusicBrainzIdPassIdentity,
): MusicBrainzLocalInput | null {
  const entityType = MusicBrainzLocalEntityTypeSchema.safeParse(identity.kind)
  const input: MusicBrainzLocalInput =
    identity.service === 'musicbrainz' && entityType.success
      ? {
          type: 'mbid',
          key,
          mbid: identity.value,
          entityType: entityType.data,
        }
      : identity.service === 'isrc' && identity.kind === 'isrc'
        ? { type: 'isrc', key, isrc: identity.value }
        : identity.service === 'barcode' && identity.kind === 'barcode'
          ? { type: 'barcode', key, barcode: identity.value }
          : {
              type: 'external-id',
              key,
              service: identity.service,
              kind: identity.kind,
              value: identity.value,
            }
  const parsed = MusicBrainzLocalInputSchema.safeParse(input)
  return parsed.success ? parsed.data : null
}

function nameInput(
  key: string,
  item: MusicBrainzIdPassItem,
): MusicBrainzLocalInput | null {
  const input: MusicBrainzLocalInput | null =
    item.artist === null
      ? null
      : item.kind === 'artist'
        ? { type: 'artist', key, name: item.artist }
        : item.title === null
          ? null
          : {
              type: item.kind === 'album' ? 'album' : 'recording',
              key,
              artist: item.artist,
              title: item.title,
            }
  const parsed = MusicBrainzLocalInputSchema.safeParse(input)
  return parsed.success ? parsed.data : null
}

type InputSource = {
  index: number
  order: number
  identity: MusicBrainzIdPassIdentity | null
}

function inputs(items: readonly MusicBrainzIdPassItem[]) {
  const rows: MusicBrainzLocalInputRow[] = []
  const names: MusicBrainzLocalInputRow[] = []
  const tracks: MusicBrainzLocalInputRow[] = []
  const owners: string[] = []
  const sources = new Map<string, InputSource>()
  for (const [index, item] of items.entries()) {
    const owner = ownerKey(item, index)
    item.identities.forEach((held, order) => {
      const identity = {
        service: held.service,
        kind: held.kind,
        value: held.value,
      }
      const input = identityInput(`${owner}#${String(order)}`, identity)
      if (!input) return
      rows.push(musicBrainzLocalInputRow(input))
      sources.set(input.key, { index, order, identity })
    })
    const named = nameInput(`${owner}#${nameSuffix}`, item)
    if (named) {
      names.push(musicBrainzLocalInputRow(named))
      sources.set(named.key, {
        index,
        order: item.identities.length,
        identity: null,
      })
    }
    if (item.kind !== 'album') continue
    item.trackIdentities.forEach((identity, order) => {
      const input = identityInput(`${owner}#t${String(order)}`, identity)
      if (!input) return
      const row = musicBrainzLocalInputRow(input)
      if (row.type !== 'isrc' && row.type !== 'external-id') return
      tracks.push(row)
      owners.push(owner)
    })
  }
  return { rows, names, tracks, owners, sources }
}

/** The matches of `input` that identify an item of their kind, with that target. */
const targetSelectSql = (input: string) => `
  with matched as materialized (${musicBrainzLocalMatchSql(input)}),
    album_matched as materialized (
      select * from matched
      where entity_type in ('release-group', 'release')
        and split_part(key, ':', 1) = 'album'),
    -- Materialised so it runs once: CTE row estimates are poor, and a nested
    -- loop would rerun it for every match.
    reached as materialized (
      ${musicBrainzLocalReleaseGroupSql('album_matched')})
  select reached.key, split_part(reached.key, '#', 1) as owner,
    album_matched.entity_type, album_matched.mbid, album_matched.method,
    album_matched.ended, 'release-group'::text as target_type,
    reached.release_group_id as target_id,
    reached.release_group_mbid as target_mbid
  from album_matched
  join reached on reached.key = album_matched.key
    and reached.entity_type = album_matched.entity_type
    and reached.entity_id = album_matched.entity_id
  union all
  select key, split_part(key, '#', 1), entity_type, mbid, method, ended,
    entity_type, entity_id, mbid
  from matched
  where (entity_type = 'recording' and split_part(key, ':', 1) = 'track')
    or (entity_type = 'artist' and split_part(key, ':', 1) = 'artist')`

const targetType = MusicBrainzIdPassMatchSchema.shape.target.shape.entityType

const matchRows = z.array(
  z.object({
    key: z.string(),
    entity_type: MusicBrainzLocalEntityTypeSchema,
    mbid: MusicBrainzIdSchema,
    method: MusicBrainzLocalMatchMethodSchema,
    ended: z.boolean().nullable(),
    target_type: targetType,
    target_mbid: MusicBrainzIdSchema,
  }),
)

/** Every candidate of every target, one row per ID and the entity that supplies it. */
const candidateTableSql = `create temporary table ${tables.candidate} as
  with target as materialized (
    select distinct target_type, target_id from ${tables.target}),
  album_target as (
    select target_id as entity_id from target
    where target_type = 'release-group'),
  recording_target as (
    select target_id as entity_id from target where target_type = 'recording'),
  artist_target as (
    select target_id as entity_id from target where target_type = 'artist')
  select 'release-group'::text as target_type, found.*
  from (${musicBrainzLocalIdCandidateSql('release-group', 'album_target')}) found
  union all
  select 'recording'::text, found.*
  from (${musicBrainzLocalIdCandidateSql('recording', 'recording_target')}) found
  union all
  select 'artist'::text, found.*
  from (${musicBrainzLocalIdCandidateSql('artist', 'artist_target')}) found`

// Materialised so each release's facts are read once, not once per candidate.
const candidateSql = `with release_facts as materialized (
    ${musicBrainzLocalReleaseFactsSql(tables.candidate)})
  select candidate.target_type,
    candidate.entity_mbid as target_mbid, candidate.service, candidate.kind,
    candidate.value, candidate.source_type, candidate.source_mbid,
    candidate.link_type, candidate.ended, release_facts.facts as release
  from ${tables.candidate} candidate
  left join release_facts on release_facts.release_id = candidate.release_id
  order by candidate.target_type, candidate.entity_mbid, candidate.service,
    candidate.kind, candidate.value, candidate.source_type,
    candidate.source_mbid, candidate.link_type nulls first, candidate.ended`

const candidateRows = z.array(
  z.object({
    target_type: targetType,
    target_mbid: MusicBrainzIdSchema,
    service: z.string(),
    kind: z.string(),
    value: z.string(),
    source_type: MusicBrainzLocalEntityTypeSchema,
    source_mbid: MusicBrainzIdSchema,
    link_type: z.string().nullable(),
    ended: z.boolean(),
    release: MusicBrainzIdPassReleaseSchema.omit({
      sharedTrackIdentities: true,
    }).nullable(),
  }),
)

const sharedSql = `with owned as (
    select distinct owner, target_id as release_group_id
    from ${tables.target} where target_type = 'release-group')
  select owner, release_id, shared
  from (${musicBrainzLocalSharedRecordingSql(tables.track, 'owned')}) counted`

const sharedRows = z.array(
  z.object({
    owner: z.string(),
    release_id: z.number().int(),
    shared: z.number().int(),
  }),
)

const targetKey = (target: MusicBrainzIdPassMatch['target']) =>
  `${target.entityType}:${target.mbid}`

function groupBy<Value>(
  values: Iterable<Value>,
  key: (value: Value) => string,
) {
  const groups = new Map<string, Value[]>()
  for (const value of values) {
    const name = key(value)
    const group = groups.get(name)
    if (group) group.push(value)
    else groups.set(name, [value])
  }
  return groups
}

/**
 * Resolves one window of library items against the local MusicBrainz
 * database in a fixed number of statements. Every identity of every item goes
 * into one temporary table and is matched in one statement; then the artist
 * and title of each item that no ID identified are matched the same way. Each
 * item comes back, in input order, with its matches and the candidate IDs of
 * every entity they reach. `session` must be one read-write session; the
 * temporary tables are dropped before returning, so the session can resolve
 * the next window.
 */
export async function resolveMusicBrainzIdPass(
  session: MusicBrainzLocalDatabase,
  items: readonly MusicBrainzIdPassItem[],
): Promise<MusicBrainzIdPassResolution[]> {
  if (items.length === 0) return []
  const { rows, names, tracks, owners, sources } = inputs(items)
  try {
    await session.query(musicBrainzLocalInputTableSql(tables.input))
    await loadMusicBrainzLocalInputRows(session, tables.input, rows)
    await session.query(`analyze ${tables.input}`)
    await session.query(
      `create temporary table ${tables.target} as
        ${targetSelectSql(tables.input)}`,
    )
    // Names are matched only for items that no ID identified: an item with an
    // ID match never needs its name.
    await session.query(musicBrainzLocalInputTableSql(tables.name))
    await loadMusicBrainzLocalInputRows(session, tables.name, names)
    await session.query(
      `delete from ${tables.name} named
        using (select distinct owner from ${tables.target}) identified
        where split_part(named.key, '#', 1) = identified.owner`,
    )
    await session.query(`analyze ${tables.name}`)
    await session.query(
      `insert into ${tables.target} ${targetSelectSql(tables.name)}`,
    )
    await session.query(`analyze ${tables.target}`)
    const matches = matchRows.parse(
      (
        await session.query(
          `select key, entity_type, mbid, method, ended, target_type,
            target_mbid
          from ${tables.target}
          order by key, target_type, target_mbid, entity_type, mbid, method,
            ended nulls first`,
        )
      ).rows,
    )
    await session.query(candidateTableSql)
    await session.query(`analyze ${tables.candidate}`)
    const candidates = candidateRows.parse(
      (await session.query(candidateSql)).rows,
    )
    await session.query(musicBrainzLocalRecordingIdentityTableSql(tables.track))
    await session.query(
      `insert into ${tables.track} (owner, key, type, service, kind, value)
        select * from unnest($1::text[], $2::text[], $3::text[],
          $4::text[], $5::text[], $6::text[])`,
      [
        owners,
        tracks.map((row) => row.key),
        tracks.map((row) => row.type),
        tracks.map((row) => row.service),
        tracks.map((row) => row.kind),
        tracks.map((row) => row.value),
      ],
    )
    await session.query(`analyze ${tables.track}`)
    const shared = new Map<string, number>()
    for (const row of sharedRows.parse((await session.query(sharedSql)).rows)) {
      shared.set(`${row.owner}/${String(row.release_id)}`, row.shared)
    }
    return assemble(items, sources, matches, candidates, shared)
  } finally {
    await session.query(
      `drop table if exists ${Object.values(tables).join(', ')}`,
    )
  }
}

const recordingFactRows = z.array(
  z.object({
    mbid: MusicBrainzIdSchema,
    name: z.string(),
    comment: z.string(),
    length: z.number().int().nullable(),
  }),
)

/** Name, disambiguation and length of each recording, by MBID. */
export async function readMusicBrainzIdPassRecordingFacts(
  session: MusicBrainzLocalDatabase,
  mbids: readonly string[],
): Promise<Map<string, MusicBrainzIdPassRecordingFacts>> {
  if (mbids.length === 0) return new Map()
  const rows = recordingFactRows.parse(
    (
      await session.query(
        `select r.gid::text as mbid, r.name::text as name,
          r.comment::text as comment, r.length
        from musicbrainz.recording r where r.gid = any($1::uuid[])`,
        [[...new Set(mbids)]],
      )
    ).rows,
  )
  return new Map(
    rows.map((row) => [
      row.mbid,
      { name: row.name, comment: row.comment, length: row.length },
    ]),
  )
}

function assemble(
  items: readonly MusicBrainzIdPassItem[],
  sources: ReadonlyMap<string, InputSource>,
  matchRowsFound: z.infer<typeof matchRows>,
  candidateRowsFound: z.infer<typeof candidateRows>,
  shared: ReadonlyMap<string, number>,
): MusicBrainzIdPassResolution[] {
  const matched = new Map<
    number,
    { order: number; match: MusicBrainzIdPassMatch }[]
  >()
  for (const row of matchRowsFound) {
    const source = sources.get(row.key)
    if (!source) throw new Error(`Unknown resolver key ${row.key}`)
    const found = matched.get(source.index) ?? []
    found.push({
      order: source.order,
      match: {
        entityType: row.entity_type,
        mbid: row.mbid,
        method: row.method,
        ended: row.ended,
        input: source.identity,
        target: { entityType: row.target_type, mbid: row.target_mbid },
      },
    })
    matched.set(source.index, found)
  }
  const candidatesByTarget = groupBy(candidateRowsFound, (row) =>
    targetKey({ entityType: row.target_type, mbid: row.target_mbid }),
  )
  return items.map((item, index) => {
    const owner = ownerKey(item, index)
    const matches = (matched.get(index) ?? [])
      .sort((a, b) => a.order - b.order)
      .map((found) => found.match)
    const targets = [
      ...new Map(
        matches.map((match) => [targetKey(match.target), match.target]),
      ).values(),
    ]
    return {
      kind: item.kind,
      id: item.id,
      matches,
      candidates: targets.flatMap((target) =>
        (candidatesByTarget.get(targetKey(target)) ?? []).map((row) => ({
          service: row.service,
          kind: row.kind,
          value: row.value,
          source: { entityType: row.source_type, mbid: row.source_mbid },
          linkType: row.link_type,
          ended: row.ended,
          release: row.release
            ? {
                ...row.release,
                sharedTrackIdentities:
                  shared.get(`${owner}/${String(row.release.rowId)}`) ?? 0,
              }
            : null,
          target: target.mbid,
        })),
      ),
    }
  })
}
