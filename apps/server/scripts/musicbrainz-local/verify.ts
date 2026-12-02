import { performance } from 'node:perf_hooks'
import pg from 'pg'
import { z } from 'zod'
import {
  MusicBrainzLocalEntityTypeSchema,
  type MusicBrainzLocalInput,
} from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import {
  musicBrainzLocalInputRow,
  readMusicBrainzLocalExport,
  resolveMusicBrainzLocal,
} from '@/services/musicbrainz-local/resolver'
import {
  musicBrainzLocalInputTableSql,
  musicBrainzLocalMatchSql,
  musicBrainzLocalReleaseGroupSql,
} from '@/services/musicbrainz-local/resolver-sql'

const count = z.array(z.object({ count: z.coerce.number() }))
const sampled = z.array(
  z.object({
    type: z.string(),
    entity: MusicBrainzLocalEntityTypeSchema.nullable(),
    value: z.string(),
  }),
)
const external = z.array(
  z.object({ service: z.string(), kind: z.string(), value: z.string() }),
)
const titled = z.array(z.object({ artist: z.string(), title: z.string() }))
const coverage = z.array(
  z.object({
    entity_type: z.string(),
    service: z.string(),
    kind: z.string(),
    ids: z.coerce.number(),
    entities: z.coerce.number(),
  }),
)

/**
 * Samples rows the database itself holds, so the timing needs no outside data.
 * Each MBID carries its entity type, as an ID the app has stored does.
 */
const sampleSql = `
  (select 'mbid' as type, 'release-group' as entity, gid::text as value
    from musicbrainz.release_group tablesample system (2) limit 25000)
  union all (select 'mbid', 'release', gid::text from musicbrainz.release
    tablesample system (1) limit 15000)
  union all (select 'mbid', 'recording', gid::text from musicbrainz.recording
    tablesample system (0.2) limit 15000)
  union all (select 'mbid', 'artist', gid::text from musicbrainz.artist
    tablesample system (1) limit 5000)
  union all (select 'mbid', 'recording', gid::text
    from musicbrainz.recording_gid_redirect
    tablesample system (1) limit 5000)
  union all (select 'isrc', null, isrc::text from musicbrainz.isrc
    tablesample system (1) limit 10000)
  union all (select 'barcode', null, barcode::text from musicbrainz.release
    tablesample system (3)
    where barcode ~ '^[0-9]{8,14}$' limit 5000)`

async function timed<Result>(work: () => Promise<Result>) {
  const start = performance.now()
  const result = await work()
  return { result, milliseconds: Math.round(performance.now() - start) }
}

async function main() {
  if (!env.MUSICBRAINZ_LOCAL_DATABASE_URL) {
    throw new Error('Set MUSICBRAINZ_LOCAL_DATABASE_URL to the local database')
  }
  const database = new pg.Client({
    connectionString: env.MUSICBRAINZ_LOCAL_DATABASE_URL,
  })
  await database.connect()
  try {
    const exported = await readMusicBrainzLocalExport(database)
    const bytes = count.parse(
      (
        await database.query(
          'select pg_database_size(current_database()) as count',
        )
      ).rows,
    )[0]?.count

    const ids = sampled.parse((await database.query(sampleSql)).rows)
    const externalIds = external.parse(
      (
        await database.query(
          `select service, kind, value from media_manager.external_id
            tablesample system (1) limit 20000`,
        )
      ).rows,
    )
    const inputs: MusicBrainzLocalInput[] = [
      ...ids.map((row, index): MusicBrainzLocalInput => {
        const key = `id-${String(index)}`
        if (row.type === 'isrc') return { type: 'isrc', key, isrc: row.value }
        if (row.type === 'barcode') {
          return { type: 'barcode', key, barcode: row.value }
        }
        return {
          type: 'mbid',
          key,
          mbid: row.value,
          ...(row.entity ? { entityType: row.entity } : {}),
        }
      }),
      ...externalIds.map(
        (row, index): MusicBrainzLocalInput => ({
          type: 'external-id',
          key: `external-${String(index)}`,
          ...row,
        }),
      ),
    ]
    const rows = inputs.map(musicBrainzLocalInputRow)
    await database.query(musicBrainzLocalInputTableSql('resolver_input'))
    await database.query(
      `insert into resolver_input (key, type, entity_type, service, kind, value)
        select * from unnest($1::text[], $2::text[], $3::text[], $4::text[],
          $5::text[], $6::text[])`,
      [
        rows.map((row) => row.key),
        rows.map((row) => row.type),
        rows.map((row) => row.entityType),
        rows.map((row) => row.service),
        rows.map((row) => row.kind),
        rows.map((row) => row.value),
      ],
    )
    await database.query('analyze resolver_input')
    const matching = await timed(() =>
      database.query(
        `create temporary table resolver_match as
          ${musicBrainzLocalMatchSql('resolver_input')}`,
      ),
    )
    await database.query('analyze resolver_match')
    const reaching = await timed(() =>
      database.query(
        `create temporary table resolver_reach as
          ${musicBrainzLocalReleaseGroupSql('resolver_match')}`,
      ),
    )
    const counted = async (sql: string) =>
      count.parse((await database.query(sql)).rows)[0]?.count ?? 0

    const strings = titled.parse(
      (
        await database.query(
          `select credit.name::text as artist, release_group.name::text as title
            from musicbrainz.release_group release_group
              tablesample system (0.2)
            join musicbrainz.artist_credit credit
              on credit.id = release_group.artist_credit
            limit 1000`,
        )
      ).rows,
    )
    const exact = await timed(() =>
      resolveMusicBrainzLocal(
        database,
        strings.map((row, index) => ({
          type: 'album',
          key: `album-${String(index)}`,
          ...row,
        })),
        { details: false },
      ),
    )
    const misspelt = await timed(() =>
      resolveMusicBrainzLocal(
        database,
        strings.map((row, index) => ({
          type: 'album',
          key: `album-${String(index)}`,
          artist: row.artist,
          title: `${row.title.slice(0, Math.max(3, row.title.length - 2))}x`,
        })),
        { details: false },
      ),
    )
    const answered = (resolution: typeof exact.result) => ({
      matched: resolution.results.filter((result) => result.matches.length > 0)
        .length,
      candidatesOnly: resolution.results.filter(
        (result) => result.matches.length === 0 && result.candidates.length > 0,
      ).length,
    })

    const report = {
      export: exported,
      databaseBytes: bytes,
      setBased: {
        inputs: rows.length,
        inputsByType: Object.fromEntries(
          ['mbid', 'external-id', 'isrc', 'barcode'].map((type) => [
            type,
            rows.filter((row) => row.type === type).length,
          ]),
        ),
        matchMilliseconds: matching.milliseconds,
        matchRows: await counted('select count(*) from resolver_match'),
        inputsMatched: await counted(
          'select count(distinct key) from resolver_match',
        ),
        releaseGroupMilliseconds: reaching.milliseconds,
        releaseGroupRows: await counted('select count(*) from resolver_reach'),
      },
      albumStrings: {
        inputs: strings.length,
        exact: { milliseconds: exact.milliseconds, ...answered(exact.result) },
        misspelt: {
          milliseconds: misspelt.milliseconds,
          ...answered(misspelt.result),
        },
      },
      externalIdCoverage: coverage.parse(
        (
          await database.query(
            `select entity_type, service, kind, count(*) as ids,
                count(distinct entity_id) as entities
              from media_manager.external_id
              where entity_type in
                ('release-group', 'release', 'artist', 'recording')
              group by entity_type, service, kind
              order by entity_type, ids desc`,
          )
        ).rows,
      ),
    }
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } finally {
    await database.end()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
