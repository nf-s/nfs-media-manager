import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  getJobProviderResponse,
  listJobProviderResponses,
} from '@/services/provider-response-history'
import { refreshMixMetadata } from '@/services/refresh-mix-metadata'
import { getSubscriptionItem } from '@/services/subscription-library'

const name = `refresh_mix_${randomUUID().replaceAll('-', '')}`
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database: name })
const db = drizzle(pool, { schema })
const request = vi.fn<typeof fetch>()

vi.mock('@/lib/db', () => ({
  get db() {
    return db
  },
}))

const mixId = 'rinse.fixture'
const showId = 'rinse.fixture-show'
const url = 'https://www.rinse.fm/episodes/synthetic-episode'
const listened = new Date('2026-01-09T00:00:00Z')
const tracklist = 'Fixture Artist - Fixture Track'

beforeAll(async () => {
  vi.stubGlobal('fetch', request)
  await admin.connect()
  await admin.query(`create database ${name}`)
  await migrate(db, { migrationsFolder: './drizzle' })
  await db
    .insert(schema.subscriptionSource)
    .values({ id: showId, type: 'rinse', title: 'Fixture Show' })
  await db.insert(schema.subscriptionItem).values({
    id: mixId,
    sourceId: showId,
    type: 'rinse',
    title: 'Stored fixture title',
    url,
    watchedAt: listened,
    description: 'An outdated description',
    artists: ['Fixture Lead'],
    publishedAt: new Date('2026-01-08T00:00:00Z'),
    search: sql`to_tsvector('simple', 'fixture')`,
  })
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await pool.end()
  await admin.query(`drop database if exists ${name}`)
  await admin.end()
})

function episodeResponse() {
  return Response.json({
    entry: {
      id: 'fixture',
      slug: 'synthetic-episode',
      artistTitle: 'Fixture Lead',
      displayTitle: 'with Fixture Guest',
      extract: 'Synthetic station description',
      episodeDate: '2026-01-08',
      episodeTime: '12:00',
      fileUrl: 'https://recordings.example/fixture.mp3',
      genreTag: [{ title: 'Dub Techno' }],
      parentShow: [
        { id: 'fixture-show', slug: 'fixture-show', title: 'Fixture Show' },
      ],
    },
  })
}

it('replaces Rinse prose, preserves the listened date, and saves readable evidence', async () => {
  request.mockImplementationOnce(async (input) => {
    expect(String(input)).toBe(
      'https://www.rinse.fm/api/query/v1/episodes/synthetic-episode',
    )
    return episodeResponse()
  })
  const { jobId, updated } = await refreshMixMetadata(mixId)
  expect(updated).toBe(true)
  expect(request).toHaveBeenCalledTimes(1)

  const [item] = await db
    .select({
      artists: schema.subscriptionItem.artists,
      tags: schema.subscriptionItem.tags,
      watchedAt: schema.subscriptionItem.watchedAt,
      description: schema.subscriptionItem.description,
      searchable: sql<boolean>`${schema.subscriptionItem.search} @@ plainto_tsquery('simple','fixture guest dub techno synthetic station description')`,
    })
    .from(schema.subscriptionItem)
    .where(eq(schema.subscriptionItem.id, mixId))
  expect(item).toEqual({
    artists: ['Fixture Lead', 'Fixture Guest'],
    tags: ['Dub Techno'],
    watchedAt: listened,
    description: 'Synthetic station description',
    searchable: true,
  })

  const list = await listJobProviderResponses(jobId, { page: 1, size: 10 })
  expect(list.totalCount).toBe(1)
  const response = list.items[0]
  if (!response) throw new Error('Expected one saved response.')
  const evidence = await getJobProviderResponse(jobId, response.id)
  expect(evidence.body).toMatchObject({
    state: 'captured',
    text: expect.stringContaining('Fixture Guest'),
  })
  const [observation] = await db
    .select()
    .from(schema.catalogObservation)
    .where(eq(schema.catalogObservation.responseId, response.id))
  expect(observation).toMatchObject({
    jobId,
    targetKind: 'subscription-item',
    targetId: mixId,
    operation: 'mix-metadata-refresh',
    details: {
      episodeMetadata: {
        description: 'Synthetic station description',
        artists: ['Fixture Lead', 'Fixture Guest'],
        tags: ['Dub Techno'],
      },
    },
  })
})

it('retains the response but does not overwrite a concurrent sync update', async () => {
  request.mockImplementationOnce(async () => {
    await db
      .update(schema.subscriptionItem)
      .set({
        artists: ['Concurrent Billing'],
        description: 'Concurrent description',
      })
      .where(eq(schema.subscriptionItem.id, mixId))
    return episodeResponse()
  })
  await expect(refreshMixMetadata(mixId)).rejects.toThrow('saved mix changed')
  const [item] = await db
    .select()
    .from(schema.subscriptionItem)
    .where(eq(schema.subscriptionItem.id, mixId))
  expect(item).toMatchObject({
    artists: ['Concurrent Billing'],
    description: 'Concurrent description',
  })
  const [observation] = await db
    .select()
    .from(schema.catalogObservation)
    .where(
      eq(schema.catalogObservation.operation, 'mix-metadata-refresh-failed'),
    )
  expect(observation).toMatchObject({
    targetId: mixId,
    responseId: expect.any(String),
  })
})

it('refreshes Lot Radio credits and genres from the exact session while retaining its tracklist', async () => {
  const lotId = 'lotradio.fixture'
  const lotShow = 'lotradio.fixture-show'
  const lotUrl =
    'https://www.thelotradio.com/shows/synthetic-show/synthetic-session'
  const lotTracklist = `${tracklist}\nUnidentified Track\n${tracklist}`
  const prose =
    'This set has a rare instrumentation.\nGenres: Electronica, Downtempo'
  const expectedDescription = `${prose}\n\n${lotTracklist}`
  await db
    .insert(schema.subscriptionSource)
    .values({ id: lotShow, type: 'lotradio', title: 'Fixture Show' })
  await db.insert(schema.subscriptionItem).values({
    id: lotId,
    sourceId: lotShow,
    type: 'lotradio',
    title: 'Fixture Session',
    url: lotUrl,
    description: lotTracklist,
    watchedAt: listened,
    publishedAt: new Date('2026-01-08T00:00:00Z'),
    search: sql`to_tsvector('simple', 'fixture')`,
  })
  const element = (type: string, props: Record<string, unknown>) => [
    '$',
    type,
    null,
    props,
  ]
  const sessionResponse =
    (description: string, artist = 'Fixture Guest'): typeof fetch =>
    async (input) => {
      expect(String(input)).toBe(lotUrl)
      const session = element('div', {
        children: [
          element('div', {
            children: [
              element('h2', { children: 'The session' }),
              element('$L2', {
                text: {
                  json: {
                    nodeType: 'document',
                    content: [
                      {
                        nodeType: 'paragraph',
                        content: [
                          {
                            nodeType: 'text',
                            value: description,
                          },
                        ],
                      },
                    ],
                  },
                },
              }),
            ],
          }),
          ...(artist
            ? [
                element('ul', {
                  children: element('li', {
                    children: element('$L3', {
                      href: '/artists/fixture-guest',
                      children: `View artist: ${artist}`,
                    }),
                  }),
                }),
              ]
            : []),
        ],
      })
      const frames = `f:${JSON.stringify(session)}\n`
      return new Response(
        `<script>self.__next_f.push(${JSON.stringify([1, frames])})</script>`,
        {
          headers: { 'content-type': 'text/html' },
        },
      )
    }
  request.mockImplementationOnce(sessionResponse(prose))
  const { jobId, updated } = await refreshMixMetadata(lotId)
  expect(updated).toBe(true)
  const [item] = await db
    .select({
      artists: schema.subscriptionItem.artists,
      tags: schema.subscriptionItem.tags,
      description: schema.subscriptionItem.description,
      watchedAt: schema.subscriptionItem.watchedAt,
      searchable: sql<boolean>`${schema.subscriptionItem.search} @@ plainto_tsquery('simple', 'rare instrumentation unidentified track')`,
    })
    .from(schema.subscriptionItem)
    .where(eq(schema.subscriptionItem.id, lotId))
  expect(item).toMatchObject({
    artists: ['Fixture Guest'],
    tags: ['Electronica', 'Downtempo'],
    description: expectedDescription,
    watchedAt: listened,
    searchable: true,
  })
  expect((await getSubscriptionItem(lotId))?.description).toContain(prose)
  request.mockImplementationOnce(sessionResponse(prose))
  await expect(refreshMixMetadata(lotId)).resolves.toMatchObject({
    updated: false,
  })
  request.mockImplementationOnce(sessionResponse(''))
  await expect(refreshMixMetadata(lotId)).resolves.toMatchObject({
    updated: false,
  })
  const replacement = 'A new session description.\nGenres: Techno, Acid'
  request.mockImplementationOnce(sessionResponse(replacement, 'Revised Guest'))
  const replaced = await refreshMixMetadata(lotId)
  expect(replaced.updated).toBe(true)
  const [latest] = await db
    .select({
      description: schema.subscriptionItem.description,
      artists: schema.subscriptionItem.artists,
      tags: schema.subscriptionItem.tags,
      searchable: sql<boolean>`${schema.subscriptionItem.search} @@ plainto_tsquery('simple', 'new session unidentified track')`,
      staleSearchable: sql<boolean>`${schema.subscriptionItem.search} @@ plainto_tsquery('simple', 'rare instrumentation')`,
    })
    .from(schema.subscriptionItem)
    .where(eq(schema.subscriptionItem.id, lotId))
  expect(latest).toEqual({
    description: `${replacement}\n\n${lotTracklist}`,
    artists: ['Revised Guest'],
    tags: ['Techno', 'Acid'],
    searchable: true,
    staleSearchable: false,
  })
  const [latestObservation] = await db
    .select({ details: schema.catalogObservation.details })
    .from(schema.catalogObservation)
    .where(eq(schema.catalogObservation.jobId, replaced.jobId))
  expect(latestObservation?.details).toEqual({
    episodeMetadata: {
      description: replacement,
      artists: ['Revised Guest'],
      tags: ['Techno', 'Acid'],
    },
    lotRadioDetailFields: {
      artists: ['Revised Guest'],
      tags: ['Techno', 'Acid'],
    },
    lotRadioRefreshFields: {
      artists: ['Revised Guest'],
      tags: ['Techno', 'Acid'],
    },
  })
  const list = await listJobProviderResponses(jobId, { page: 1, size: 10 })
  const response = list.items[0]
  if (!response) throw new Error('Expected the saved session response.')
  const evidence = await getJobProviderResponse(jobId, response.id)
  expect(evidence.body).toMatchObject({
    state: 'captured',
    retainedRepresentation: 'station-episode-data',
    text: expect.stringContaining('Genres: Electronica, Downtempo'),
  })

  const sourceFields = {
    artists: ['Structured Guest'],
    tags: ['Structured Genre'],
    showArtists: ['Show Guest'],
    showTags: ['Show Genre'],
  }
  const lotArrays = async () => {
    const [saved] = await db
      .select({
        artists: schema.subscriptionItem.artists,
        tags: schema.subscriptionItem.tags,
      })
      .from(schema.subscriptionItem)
      .where(eq(schema.subscriptionItem.id, lotId))
    return saved
  }
  await db.insert(schema.catalogObservation).values({
    id: 'fixture-lot-index',
    targetKind: 'subscription-item',
    targetId: lotId,
    provider: 'lotradio',
    operation: 'subscription-sync',
    details: { lotRadioEpisodeFields: sourceFields },
  })
  request.mockImplementationOnce(
    sessionResponse(replacement, 'Conflicting Guest'),
  )
  await refreshMixMetadata(lotId)
  expect(await lotArrays()).toEqual({
    artists: sourceFields.artists,
    tags: sourceFields.tags,
  })

  await db
    .update(schema.catalogObservation)
    .set({
      details: {
        lotRadioEpisodeFields: {
          ...sourceFields,
          artists: [],
          tags: [],
        },
      },
    })
    .where(eq(schema.catalogObservation.id, 'fixture-lot-index'))
  request.mockImplementationOnce(
    sessionResponse('This session has no billed guests.', ''),
  )
  await refreshMixMetadata(lotId)
  expect(await lotArrays()).toEqual({
    artists: sourceFields.showArtists,
    tags: sourceFields.showTags,
  })

  await db
    .delete(schema.catalogObservation)
    .where(eq(schema.catalogObservation.targetId, lotId))
  await db
    .update(schema.subscriptionItem)
    .set({ artists: ['Legacy Guest'], tags: ['Legacy Genre'] })
    .where(eq(schema.subscriptionItem.id, lotId))
  request.mockImplementationOnce(
    sessionResponse(replacement, 'Conflicting Guest'),
  )
  await refreshMixMetadata(lotId)
  expect(await lotArrays()).toEqual({
    artists: ['Legacy Guest'],
    tags: ['Legacy Genre'],
  })
})
