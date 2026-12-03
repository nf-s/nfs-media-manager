import { z } from 'zod'
import {
  artistNameKey,
  baseTitleKey,
  plainKey,
} from '@/lib/lastfm-album-matching'
import { musicBrainzUrlIdentity } from '@/lib/musicbrainz-url-identities'
import {
  musicBrainzEntityTable,
  musicBrainzLinkedEntityTypes,
  musicBrainzUrlRelationship,
  type MusicBrainzLocalDatabase,
} from './database'

/** Link types that make an entity a member of a series, by member type. */
export const seriesMembershipLinkTypes = {
  artist: 'd1a845d1-8c03-3191-9454-e4e8d37fa5e0',
  event: '707d947d-9563-328a-9a7d-0c5b9c3a9791',
  recording: 'ea6f0698-6782-30d6-b16d-293081b66774',
  release: '3fa29f01-8e13-3e49-9b0a-ad212aa2f81d',
  'release-group': '01018437-91d8-36b9-bf89-3f885d53b5bd',
  series: '8fe04b66-fe39-40ce-a28f-76b816d3f55a',
  work: 'b0d44366-cdf0-3acb-bee6-0f65a77a6ef0',
} as const

/**
 * Series-to-series `subseries`: entity0 is the parent and entity1 the child.
 * These carry no position or number and are not series members.
 */
export const subseriesLinkType = 'a3af4c16-de83-4d63-b9b8-77e074c9babe'

/** The text attribute that holds a member's number as the source wrote it. */
export const seriesNumberAttribute = 'a59c5830-5ec7-38fe-9a21-c7ea54f6650a'

const batchSize = 20000

type Column = { name: string; type: 'integer' | 'text' }

/**
 * Reads `query` through a cursor and writes the rows `transform` returns, in
 * the caller's transaction, so one session streams a whole table in bounded memory.
 */
async function transformRows<Row>(
  database: MusicBrainzLocalDatabase,
  options: {
    name: string
    query: string
    row: z.ZodType<Row>
    target: string
    columns: Column[]
    transform: (row: Row) => (string | number)[][]
  },
) {
  const rows = z.array(options.row)
  const cursor = `media_manager_${options.name}`
  const placeholders = options.columns
    .map((column, index) => `$${String(index + 1)}::${column.type}[]`)
    .join(', ')
  const insert = `insert into ${options.target} (${options.columns
    .map((column) => column.name)
    .join(', ')}) select * from unnest(${placeholders})`
  await database.query(
    `declare ${cursor} no scroll cursor for ${options.query}`,
  )
  for (;;) {
    const batch = rows.parse(
      (
        await database.query(
          `fetch forward ${String(batchSize)} from ${cursor}`,
        )
      ).rows,
    )
    if (batch.length === 0) break
    const values: (string | number)[][] = options.columns.map(() => [])
    for (const row of batch) {
      for (const output of options.transform(row)) {
        for (const [index, value] of output.entries()) {
          values[index]?.push(value)
        }
      }
    }
    if (values[0]?.length) await database.query(insert, values)
  }
  await database.query(`close ${cursor}`)
}

const named = z.object({ id: z.number().int(), name: z.string() })

function urlIdentitySql() {
  return musicBrainzLinkedEntityTypes
    .map((type) => {
      const relationship = musicBrainzUrlRelationship(type)
      return `select identity.service, identity.kind, identity.value,
          '${type}'::text as entity_type, entity.id as entity_id,
          entity.gid as entity_gid, link_type.name::text as link_type,
          link_type.gid as link_type_gid, link.ended,
          identity.url_id, relationship.id as relationship_id
        from musicbrainz.${relationship.table} relationship
        join media_manager.url_identity identity
          on identity.url_id = relationship.${relationship.url}
        join musicbrainz.${musicBrainzEntityTable(type)} entity
          on entity.id = relationship.${relationship.entity}
        join musicbrainz.link link on link.id = relationship.link
        join musicbrainz.link_type link_type on link_type.id = link.link_type`
    })
    .join('\nunion all\n')
}

function entityUrlSql() {
  return musicBrainzLinkedEntityTypes
    .map((type) => {
      const relationship = musicBrainzUrlRelationship(type)
      return `select '${type}'::text as entity_type,
          relationship.${relationship.entity} as entity_id,
          relationship.${relationship.url} as url_id,
          relationship.link as link_id, relationship.id as relationship_id
        from musicbrainz.${relationship.table} relationship`
    })
    .join('\nunion all\n')
}

function seriesMemberSql() {
  const members = Object.entries(seriesMembershipLinkTypes)
    .map(([type, linkType]) => {
      const table = type.replace('-', '_')
      const [relationship, member, series] =
        table < 'series'
          ? [`l_${table}_series`, 'entity0', 'entity1']
          : table === 'series'
            ? ['l_series_series', 'entity0', 'entity1']
            : [`l_series_${table}`, 'entity1', 'entity0']
      return `select '${type}'::text as member_type,
          relationship.${series} as series_id,
          member.id as member_id, member.gid as member_gid,
          member.name::text as member_name, relationship.id as relationship_id,
          relationship.link as link_id, relationship.link_order
        from musicbrainz.${relationship} relationship
        join musicbrainz.${table} member on member.id = relationship.${member}
        join musicbrainz.link link on link.id = relationship.link
        join musicbrainz.link_type link_type
          on link_type.id = link.link_type and link_type.gid = '${linkType}'`
    })
    .join('\nunion all\n')
  return `with member as (${members})
    select series.id as series_id, series.gid as series_gid,
      member.member_type, member.member_id, member.member_gid,
      row_number() over (
        partition by member.series_id
        order by member.link_order,
          member.member_name collate musicbrainz.musicbrainz,
          member.relationship_id
      )::integer as position,
      member.link_order, number.text_value as number,
      member.relationship_id, link.ended
    from member
    join musicbrainz.series series on series.id = member.series_id
    join musicbrainz.link link on link.id = member.link_id
    left join musicbrainz.link_attribute_text_value number
      on number.link = member.link_id
      and number.attribute_type = (
        select id from musicbrainz.link_attribute_type
        where gid = '${seriesNumberAttribute}'
      )`
}

const derivedViews = ['entity_url', 'album_external_id']

const derivedTableNames = [
  'url_identity',
  'external_id',
  'series_member',
  'artist_name_key',
  'artist_credit_key',
  'release_group_key',
  'release_key',
  'recording_key',
]

const derivedIndexes = [
  'create index external_id_value_idx on media_manager.external_id (service, kind, value)',
  'create index external_id_entity_idx on media_manager.external_id (entity_type, entity_id)',
  'create index artist_name_key_key_idx on media_manager.artist_name_key (name_key)',
  'create index artist_name_key_artist_idx on media_manager.artist_name_key (artist_id)',
  'create index artist_name_key_trgm_idx on media_manager.artist_name_key using gin (name_key public.gin_trgm_ops)',
  'create index artist_credit_key_key_idx on media_manager.artist_credit_key (name_key)',
  'create index release_group_key_title_idx on media_manager.release_group_key (title_key)',
  'create index release_group_key_base_idx on media_manager.release_group_key (base_title_key)',
  'create index release_group_key_trgm_idx on media_manager.release_group_key using gin (title_key public.gin_trgm_ops)',
  'create index release_key_title_idx on media_manager.release_key (title_key)',
  'create index recording_key_title_idx on media_manager.recording_key (title_key)',
  'create index series_member_series_idx on media_manager.series_member (series_id, position)',
  'create index series_member_member_idx on media_manager.series_member (member_type, member_id)',
]

/**
 * Builds the `media_manager` schema inside a loaded MusicBrainz database: typed
 * external IDs parsed from every URL, name keys computed with the app's own key
 * functions, and series members in display order. `database` must be one session.
 */
export async function buildDerivedTables(
  database: MusicBrainzLocalDatabase,
  onStep: (step: string) => void = () => undefined,
) {
  const transaction = async (step: string, work: () => Promise<void>) => {
    onStep(step)
    await database.query('begin')
    try {
      await work()
      await database.query('commit')
    } catch (error) {
      await database.query('rollback')
      throw error
    }
  }

  await database.query(
    'create extension if not exists pg_trgm with schema public',
  )
  // The schema also holds `export_info`, written before this runs; replace only
  // what this function builds.
  await database.query('create schema if not exists media_manager')
  await database.query(
    `drop view if exists ${derivedViews.map((view) => `media_manager.${view}`).join(', ')}`,
  )
  await database.query(
    `drop table if exists ${derivedTableNames.map((table) => `media_manager.${table}`).join(', ')}`,
  )

  await transaction('url identities', async () => {
    await database.query(`create table media_manager.url_identity (
      url_id integer primary key, service text not null,
      kind text not null, value text not null)`)
    await transformRows(database, {
      name: 'url',
      query: 'select id, url as name from musicbrainz.url',
      row: named,
      target: 'media_manager.url_identity',
      columns: [
        { name: 'url_id', type: 'integer' },
        { name: 'service', type: 'text' },
        { name: 'kind', type: 'text' },
        { name: 'value', type: 'text' },
      ],
      transform: (row) => {
        const identity = musicBrainzUrlIdentity(row.name)
        return identity
          ? [[row.id, identity.service, identity.kind, identity.value]]
          : []
      },
    })
  })

  await transaction('external ids', async () => {
    await database.query(
      `create table media_manager.external_id as ${urlIdentitySql()}`,
    )
    // Every recognised URL is now a row of external_id; the per-URL table was
    // only the parser's output.
    await database.query('drop table media_manager.url_identity')
    await database.query(
      `create view media_manager.entity_url as
        select entity.entity_type, entity.entity_id, entity.relationship_id,
          url.id as url_id, url.url, link_type.name::text as link_type,
          link_type.gid as link_type_gid, link.ended,
          identity.service, identity.kind, identity.value
        from (${entityUrlSql()}) entity
        join musicbrainz.url url on url.id = entity.url_id
        join musicbrainz.link link on link.id = entity.link_id
        join musicbrainz.link_type link_type on link_type.id = link.link_type
        left join media_manager.external_id identity
          on identity.entity_type = entity.entity_type
          and identity.entity_id = entity.entity_id
          and identity.relationship_id = entity.relationship_id`,
    )
    await database.query(
      `create view media_manager.album_external_id as
        select release_group.id as release_group_id,
          release_group.gid as release_group_gid,
          'release-group'::text as source_type, release_group.gid as source_gid,
          id.service, id.kind, id.value, id.link_type, id.ended, id.url_id
        from media_manager.external_id id
        join musicbrainz.release_group release_group
          on id.entity_type = 'release-group' and id.entity_id = release_group.id
        union all
        select release_group.id, release_group.gid, 'release'::text, release.gid,
          id.service, id.kind, id.value, id.link_type, id.ended, id.url_id
        from media_manager.external_id id
        join musicbrainz.release release
          on id.entity_type = 'release' and id.entity_id = release.id
        join musicbrainz.release_group release_group
          on release_group.id = release.release_group`,
    )
  })

  await transaction('series members', async () => {
    await database.query(
      `create table media_manager.series_member as ${seriesMemberSql()}`,
    )
  })

  await transaction('artist name keys', async () => {
    await database.query(`create table media_manager.artist_name_key (
      artist_id integer not null, name_key text not null, source text not null)`)
    const sources = [
      ['name', 'select id, name::text as name from musicbrainz.artist'],
      [
        'alias',
        'select artist as id, name::text as name from musicbrainz.artist_alias',
      ],
      [
        'credit',
        `select distinct credit.artist as id, credit.name::text as name
          from musicbrainz.artist_credit_name credit
          join musicbrainz.artist artist on artist.id = credit.artist
          where credit.name <> artist.name`,
      ],
    ] as const
    for (const [source, query] of sources) {
      await transformRows(database, {
        name: `artist_${source}`,
        query,
        row: named,
        target: 'media_manager.artist_name_key',
        columns: [
          { name: 'artist_id', type: 'integer' },
          { name: 'name_key', type: 'text' },
          { name: 'source', type: 'text' },
        ],
        transform: (row) => [[row.id, artistNameKey(row.name), source]],
      })
    }
    await database.query(`create table media_manager.artist_credit_key (
      artist_credit_id integer primary key, name_key text not null)`)
    await transformRows(database, {
      name: 'artist_credit',
      query: 'select id, name::text as name from musicbrainz.artist_credit',
      row: named,
      target: 'media_manager.artist_credit_key',
      columns: [
        { name: 'artist_credit_id', type: 'integer' },
        { name: 'name_key', type: 'text' },
      ],
      transform: (row) => [[row.id, artistNameKey(row.name)]],
    })
  })

  for (const table of ['release_group', 'release'] as const) {
    await transaction(`${table} title keys`, async () => {
      await database.query(`create table media_manager.${table}_key (
        ${table}_id integer primary key, title_key text not null,
        base_title_key text not null)`)
      await transformRows(database, {
        name: table,
        query: `select id, name::text as name from musicbrainz.${table}`,
        row: named,
        target: `media_manager.${table}_key`,
        columns: [
          { name: `${table}_id`, type: 'integer' },
          { name: 'title_key', type: 'text' },
          { name: 'base_title_key', type: 'text' },
        ],
        transform: (row) => [
          [row.id, plainKey(row.name), baseTitleKey(row.name)],
        ],
      })
    })
  }

  await transaction('recording title keys', async () => {
    await database.query(`create table media_manager.recording_key (
      recording_id integer not null, title_key text not null)`)
    await transformRows(database, {
      name: 'recording',
      query: 'select id, name::text as name from musicbrainz.recording',
      row: named,
      target: 'media_manager.recording_key',
      columns: [
        { name: 'recording_id', type: 'integer' },
        { name: 'title_key', type: 'text' },
      ],
      transform: (row) => [[row.id, plainKey(row.name)]],
    })
  })

  for (const statement of derivedIndexes) {
    onStep(statement.slice(0, statement.indexOf(' on ')))
    await database.query(statement)
  }
  onStep('vacuum and analyze')
  await database.query('vacuum (analyze)')
}
