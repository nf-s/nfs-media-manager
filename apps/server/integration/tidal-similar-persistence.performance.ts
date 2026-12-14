import { eq, inArray } from 'drizzle-orm'
import { expect, it } from 'vitest'
import type { TidalSuggestion } from '@repo/schemas/tidal'
import * as schema from '@/schemas/db'
import { observeTidalSuggestions } from '@/services/music-catalog-observations'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { database, checkBudget } = createTrackPerformanceFixture()

it('saves a TIDAL Similar Tracks page and its evidence within a fixed statement budget', async () => {
  const responseId = 'fixture-tidal-similar-response'
  const jobId = 'fixture-tidal-similar-job'
  await database.insert(schema.scrapeJob).values({
    id: jobId,
    provider: 'tidal',
    scope: {},
    options: {},
  })
  await database.insert(schema.providerResponse).values({
    id: responseId,
    jobId,
    provider: 'tidal',
    phase: 'task',
    attempt: 1,
    ordinal: 1,
    method: 'GET',
    status: 200,
    bodyState: 'captured',
    retainedBytes: 2,
    body: { state: 'captured', text: '{}' },
  })
  const trackId = (index: number) => String(987_650_000 + index)
  await database.insert(schema.providerReference).values([
    {
      id: 'fixture-tidal-exact-track',
      mediaItemId: 'track-1',
      provider: 'tidal',
      referenceType: 'track',
      externalId: trackId(0),
    },
    {
      id: 'fixture-tidal-rejected-track',
      mediaItemId: 'track-2',
      provider: 'tidal',
      referenceType: 'track',
      externalId: trackId(1),
      metadata: { rejected: true },
    },
  ])

  const performers = [{ id: '987660001', name: 'Fixture performer' }]
  const suggestions = Array.from(
    { length: 20 },
    (_, index): TidalSuggestion => {
      const release = Math.floor(index / 4)
      return {
        tidalId: trackId(index),
        title: `Fixture recording ${index}`,
        artists: performers.map(({ name }) => name),
        artistCredits: index === 19 ? undefined : performers,
        linkedAlbums: [
          {
            id: String(987_670_000 + release),
            title: `Fixture release ${release}`,
            artistCredits: performers,
            releaseDate: '2020-01-01',
          },
        ],
        version: null,
        code: null,
        durationSec: 180 + index,
        releaseDate: null,
        url: `https://tidal.com/browse/track/${trackId(index)}`,
      }
    },
  )
  const observedAt = new Date('2026-12-10T00:30:00.000Z')
  const run = () =>
    database.transaction((tx) =>
      observeTidalSuggestions(
        tx,
        'track',
        suggestions.map((item, index) => ({
          item,
          origin: {
            operation: 'similar',
            key: jobId,
            subjectKind: 'track',
            subjectId: 'track-3',
            jobId,
            responseId,
            page: 2,
            position: index + 21,
            observedAt,
          },
        })),
      ),
    )

  const ids = await checkBudget(
    'TIDAL Similar Tracks persistence',
    250,
    110,
    run,
  )
  expect(new Set(ids).size).toBe(20)
  expect(ids[0]).toBe('track-1')
  expect(ids[1]).not.toBe('track-2')
  const readEvidence = () =>
    database
      .select()
      .from(schema.catalogObservation)
      .where(eq(schema.catalogObservation.responseId, responseId))
      .orderBy(schema.catalogObservation.id)
  const evidence = await readEvidence()
  const tracks = evidence.filter(({ targetKind }) => targetKind === 'track')
  tracks.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  expect(
    tracks.map(({ targetId, position }) => ({ targetId, position })),
  ).toEqual(ids.map((targetId, index) => ({ targetId, position: index + 21 })))
  const references = await database
    .select({
      id: schema.providerReference.mediaItemId,
      metadata: schema.providerReference.metadata,
    })
    .from(schema.providerReference)
    .where(eq(schema.providerReference.externalId, trackId(1)))
  expect(references).toEqual(
    expect.arrayContaining([
      { id: 'track-2', metadata: { rejected: true } },
      { id: ids[1], metadata: expect.objectContaining({ durationSec: 181 }) },
    ]),
  )
  for (const row of tracks)
    expect(row).toMatchObject({
      jobId,
      page: 2,
      subjectId: 'track-3',
      observedAt,
    })
  const links = evidence.filter(({ targetKind }) => targetKind === 'album')
  expect(links).toHaveLength(20)
  expect(new Set(links.map(({ targetId }) => targetId)).size).toBe(5)
  for (const [index, id] of ids.entries()) {
    const linked = links.find(({ subjectId }) => subjectId === id)
    expect(linked).toMatchObject({
      relationshipRole: 'release',
      position: 1,
      observedAt,
    })
    expect(linked?.targetId).toBe(
      links.find(
        ({ subjectId }) => subjectId === ids[4 * Math.floor(index / 4)],
      )?.targetId,
    )
  }
  const credits = evidence.filter(({ targetKind }) => targetKind === 'artist')
  expect(credits).toHaveLength(40)
  expect(new Set(credits.map(({ targetId }) => targetId)).size).toBe(2)
  for (const row of credits)
    expect(row).toMatchObject({
      relationshipRole: 'artist',
      position: 1,
      observedAt,
    })

  const retained = await database
    .select({
      id: schema.mediaItem.id,
      inLibrary: schema.mediaItem.inLibrary,
      durationSec: schema.libraryTrack.durationSec,
      albumId: schema.libraryTrack.albumMediaItemId,
    })
    .from(schema.mediaItem)
    .innerJoin(
      schema.libraryTrack,
      eq(schema.libraryTrack.mediaItemId, schema.mediaItem.id),
    )
    .where(
      inArray(
        schema.mediaItem.id,
        ids.flatMap((id) => (id ? [id] : [])),
      ),
    )
  expect(retained).toHaveLength(20)
  expect(
    retained.filter(({ inLibrary }) => inLibrary).map(({ id }) => id),
  ).toEqual(['track-1'])
  expect(retained.find(({ id }) => id === ids[1])).toMatchObject({
    durationSec: 181,
    albumId: null,
  })
  expect(
    await checkBudget('TIDAL Similar Tracks replay', 250, 110, run),
  ).toEqual(ids)
  expect(await readEvidence()).toEqual(evidence)
})
