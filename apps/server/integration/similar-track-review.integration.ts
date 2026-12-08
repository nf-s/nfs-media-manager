import { randomUUID } from 'node:crypto'
import { asc, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { SimilarMatchRequest } from '@repo/schemas/tidal'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = 'similar_track_review_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

import {
  getLibraryChange,
  redoLibraryChange,
  undoLibraryChange,
} from '@/services/library-changes'
import { readSimilarMatchDecisions } from '@/services/similar-match-decisions'
import {
  planSimilarTrackMatch,
  saveSimilarTrackMatch,
  undoSimilarTrackMatch,
} from '@/services/similar-track-review'
import { getTidalSimilar } from '@/services/tidal-similar'
import { showTrackVersion } from '@/services/track-versions'

const seed = 'similar-seed'
const otherSeed = 'similar-secondary-seed'
const first = 'similar-first'
const second = 'similar-second'
const third = 'similar-third'
const artist = 'Test Artist'
const title = 'Test Song'
const tidalId = '10012'
const lastfmKey = 'test artist/test song'
const isrc = 'GBABC2600123'
const account = 'fixture-similar-tracks'
const individual: SimilarMatchRequest = {
  source: 'tidal',
  key: tidalId,
  trackIds: [first],
  targetId: first,
  expectedChangeId: null,
}
const selection: SimilarMatchRequest = {
  ...individual,
  trackIds: [first, second],
  targetId: second,
}

async function readDecision(
  id = seed,
  source: SimilarMatchRequest['source'] = 'tidal',
) {
  const key = source === 'tidal' ? tidalId : lastfmKey
  return (await readSimilarMatchDecisions(fixture, source, id, [key])).get(key)
}

async function versions() {
  return fixture
    .select({
      id: schema.libraryTrack.mediaItemId,
      group: schema.libraryTrack.versionGroupId,
      shown: schema.libraryTrack.versionShown,
    })
    .from(schema.libraryTrack)
    .orderBy(asc(schema.libraryTrack.mediaItemId))
}

async function name(
  id: string,
  owner: string,
  linked: { id: string; strategy: string }[],
) {
  const keys = { username: account, artistKey: 'fixture artist', trackKey: id }
  await fixture.insert(schema.lastfmScrobble).values({
    id,
    listenedAt: new Date('2026-01-01T00:00:00Z'),
    artistName: 'Fixture Artist',
    trackName: id,
    ...keys,
  })
  await fixture.insert(schema.lastfmTrackSource).values({
    ...keys,
    trackMediaItemId: owner,
    manuallyMatched: true,
  })
  await fixture.insert(schema.lastfmTrackLink).values(
    linked.map(({ id: trackMediaItemId, strategy }) => ({
      ...keys,
      trackMediaItemId,
      strategy,
    })),
  )
}

const ownerId = 'fixture-owner'
const readMatchDecisions = () => fixture.select().from(schema.matchDecision)

let created = false
beforeAll(async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async () => {
      throw new Error('Unexpected provider request')
    }),
  )
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture
    .insert(schema.user)
    .values({ id: ownerId, name: 'Fixture Owner', email: 'owner@example.test' })
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
  vi.unstubAllGlobals()
})

beforeEach(async () => {
  await fixture.delete(schema.matchDecision)
  await fixture.delete(schema.similarMatchDecision)
  await fixture.delete(schema.libraryChange)
  await fixture.delete(schema.lastfmScrobble)
  await fixture.delete(schema.mediaItem)
  await fixture.delete(schema.artist)
  await fixture
    .insert(schema.artist)
    .values({ id: 'test-artist', name: artist })
  const entries = [first, second, third]
  const ids = [seed, otherSeed, ...entries]
  await fixture.insert(schema.mediaItem).values(
    ids.map((id) => ({
      id,
      slug: id,
      title: entries.includes(id) ? title : id,
      mediaType: 'track',
      inLibrary: true,
      sourceLabel: 'spotify',
    })),
  )
  await fixture.insert(schema.libraryTrack).values(
    ids.map((id, index) => ({
      mediaItemId: id,
      spotifyTrackId: String(index + 1).padStart(22, '0'),
      durationSec: 192,
      ...(entries.includes(id) ? { isrc } : {}),
    })),
  )
  await fixture.insert(schema.mediaCredit).values(
    ids.map((id) => ({
      mediaItemId: id,
      artistId: 'test-artist',
      role: 'artist',
    })),
  )
  await fixture.insert(schema.providerReference).values(
    entries.map((id) => ({
      id: `reference-${id}`,
      mediaItemId: id,
      provider: 'tidal',
      referenceType: 'track',
      externalId: tidalId,
    })),
  )
  const readAt = new Date('2026-01-01T00:00:00Z')
  await fixture.insert(schema.tidalSimilar).values([
    ...[seed, otherSeed].map((id) => ({
      mediaItemId: id,
      provider: 'tidal',
      kind: 'track',
      readAt,
      items: [
        {
          tidalId,
          title,
          artists: [artist],
          code: isrc,
          durationSec: 192,
          releaseDate: null,
          version: null,
          url: `https://tidal.com/browse/track/${tidalId}`,
        },
      ],
    })),
    {
      mediaItemId: seed,
      provider: 'lastfm',
      kind: 'track',
      readAt,
      items: [
        {
          provider: 'lastfm',
          lastfmPath: lastfmKey,
          title,
          artists: [artist],
          durationSec: null,
          url: 'https://www.last.fm/music/Test+Artist/_/Test+Song',
          match: 0.96,
        },
      ],
    },
  ])
})

it('binds a single choice to its provider and seed and rejects stale or foreign choices', async () => {
  const before = await versions()
  await expect(
    saveSimilarTrackMatch(seed, {
      ...individual,
      trackIds: [otherSeed],
      targetId: otherSeed,
    }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  const results = await Promise.allSettled([
    saveSimilarTrackMatch(seed, individual),
    saveSimilarTrackMatch(seed, individual),
  ])
  expect(results.map(({ status }) => status).sort()).toEqual([
    'fulfilled',
    'rejected',
  ])
  const rejected = results.find((result) => result.status === 'rejected')
  expect(rejected?.reason).toMatchObject({ response: { statusCode: 409 } })
  expect(await readDecision()).toMatchObject({
    targetId: first,
    trackIds: [first],
    basis: 'tidal-id',
    value: tidalId,
    scrobbles: null,
  })
  expect(await readDecision(otherSeed)).toBeUndefined()
  expect(await readDecision(seed, 'lastfm')).toBeUndefined()
  await saveSimilarTrackMatch(seed, {
    ...individual,
    source: 'lastfm',
    key: lastfmKey,
  })
  expect(await readDecision(seed, 'lastfm')).toMatchObject({
    targetId: first,
    basis: 'track-name',
  })
  const verified = await readDecision()
  if (!verified) throw new Error('Missing saved TIDAL decision')
  await expect(
    undoSimilarTrackMatch(otherSeed, {
      source: 'tidal',
      key: tidalId,
      expectedChangeId: verified.changeId,
    }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await undoSimilarTrackMatch(seed, {
    source: 'tidal',
    key: tidalId,
    expectedChangeId: verified.changeId,
  })
  expect(await readDecision()).toBeUndefined()
  expect(await readDecision(seed, 'lastfm')).toBeDefined()
  expect(await versions()).toEqual(before)
})

it('accepts a new choice after the previous edition is deleted and checks competing revisions', async () => {
  await saveSimilarTrackMatch(seed, individual)
  const previous = await readDecision()
  if (!previous) throw new Error('Missing saved TIDAL decision')
  await fixture.delete(schema.mediaItem).where(eq(schema.mediaItem.id, first))

  const input = { kind: 'tracks', id: seed } satisfies Parameters<
    typeof getTidalSimilar
  >[0]
  const [item] = (await getTidalSimilar(input)).items
  expect(item?.matchReview).toMatchObject({
    decision: null,
    candidates: [{ id: second }, { id: third }],
  })
  expect(await readDecision()).toBeUndefined()
  const replacement = { ...individual, trackIds: [second], targetId: second }
  await expect(
    saveSimilarTrackMatch(seed, {
      ...replacement,
      expectedChangeId: previous.changeId,
    }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })

  const writes = await Promise.allSettled([
    saveSimilarTrackMatch(seed, replacement),
    saveSimilarTrackMatch(seed, {
      ...replacement,
      trackIds: [third],
      targetId: third,
    }),
  ])
  expect(writes.map(({ status }) => status).sort()).toEqual([
    'fulfilled',
    'rejected',
  ])
  expect(
    writes.find((result) => result.status === 'rejected')?.reason,
  ).toMatchObject({
    response: { statusCode: 409 },
  })
  const [saved] = (await getTidalSimilar(input)).items
  expect(saved?.matchReview?.decision).toMatchObject({
    targetId: expect.stringMatching(/^similar-(second|third)$/),
    changeId: expect.any(String),
  })
  expect(saved?.matchReview?.decision?.changeId).not.toEqual(previous.changeId)
})

it.each(['hidden', 'deleted'])(
  'keeps an existing merge reviewable when its retained edition is %s',
  async (outcome) => {
    await saveSimilarTrackMatch(seed, selection)
    const previous = await readDecision()
    if (!previous) throw new Error('Missing saved TIDAL merge')
    if (outcome === 'hidden') {
      await fixture
        .update(schema.mediaItem)
        .set({ metadata: { legacyHidden: true } })
        .where(eq(schema.mediaItem.id, second))
    } else {
      await fixture
        .delete(schema.mediaItem)
        .where(eq(schema.mediaItem.id, second))
    }

    const input = { kind: 'tracks', id: seed } satisfies Parameters<
      typeof getTidalSimilar
    >[0]
    const [item] = (await getTidalSimilar(input)).items
    expect(item).toMatchObject({
      library: null,
      libraryMatch: null,
      track: { id: first },
      matchReview: {
        targetId: first,
        decision: {
          targetId: second,
          trackIds: [first, second],
          changeId: previous.changeId,
        },
        candidates: expect.arrayContaining([
          expect.objectContaining({ id: first }),
          expect.objectContaining({ id: third }),
        ]),
      },
    })
    await expect(
      saveSimilarTrackMatch(seed, {
        ...individual,
        expectedChangeId: previous.changeId,
      }),
    ).rejects.toMatchObject({
      response: {
        statusCode: 409,
        message:
          'Undo the existing recommendation merge before choosing new entries.',
      },
    })

    const undo = {
      source: selection.source,
      key: tidalId,
      expectedChangeId: previous.changeId,
    }
    const kept = item?.matchReview?.candidates.find(({ id }) => id === second)
    if (outcome === 'hidden') {
      expect(kept).toMatchObject({ id: second, spotifyTrackId: null })
      await expect(undoSimilarTrackMatch(seed, undo)).resolves.toEqual({
        updated: true,
      })
      expect(
        (await getTidalSimilar(input)).items[0]?.matchReview?.decision,
      ).toBeNull()
      await expect(saveSimilarTrackMatch(seed, individual)).resolves.toEqual({
        updated: true,
      })
    } else {
      expect(kept).toBeUndefined()
      const before = await versions()
      const message = 'A track in this change is no longer in the library.'
      await expect(undoSimilarTrackMatch(seed, undo)).rejects.toMatchObject({
        response: { statusCode: 409, message },
      })
      expect(await getLibraryChange(previous.changeId)).toMatchObject({
        blocked: message,
        canUndo: false,
        undoneAt: null,
      })
      expect(await versions()).toEqual(before)
      expect(await readDecision()).toEqual(previous)
    }
  },
)

it('counts distinct events and journals only the selected editions, with reversible binding', async () => {
  await fixture
    .update(schema.libraryTrack)
    .set({ spotifyTrackId: null })
    .where(eq(schema.libraryTrack.mediaItemId, first))
  await fixture
    .update(schema.mediaItem)
    .set({ sourceLabel: 'lastfm' })
    .where(eq(schema.mediaItem.id, first))
  for (const id of [first, second, third]) {
    await fixture
      .update(schema.libraryTrack)
      .set({ versionGroupId: 'existing-group', versionShown: id === third })
      .where(eq(schema.libraryTrack.mediaItemId, id))
  }
  await name('shared-name', first, [
    { id: first, strategy: 'manual' },
    { id: second, strategy: 'exact' },
  ])
  await name('second-name', second, [{ id: second, strategy: 'manual' }])
  await name('unselected-name', third, [
    { id: third, strategy: 'manual' },
    { id: first, strategy: 'record' },
  ])
  const before = await versions()
  const providerEvidence = await fixture
    .select()
    .from(schema.providerReference)
    .orderBy(schema.providerReference.id)
  expect(await planSimilarTrackMatch(seed, selection)).toEqual({ scrobbles: 2 })
  expect(await versions()).toEqual(before)
  await expect(
    saveSimilarTrackMatch(seed, selection, ownerId),
  ).resolves.toEqual({
    updated: true,
  })
  const merged = await versions()
  const kept = merged.find(({ id }) => id === second)
  expect(kept).toMatchObject({ group: expect.any(String), shown: true })
  expect(kept?.group).not.toBe('existing-group')
  expect(merged.find(({ id }) => id === first)).toMatchObject({
    group: kept?.group,
    shown: false,
  })
  expect(merged.find(({ id }) => id === third)).toEqual(
    before.find(({ id }) => id === third),
  )
  const verified = await readDecision()
  if (!verified) throw new Error('Missing saved merge decision')
  expect(verified).toMatchObject({
    targetId: second,
    trackIds: [first, second],
    scrobbles: 2,
  })
  // The review records its own decision; the merge it makes records none.
  const suggestion = JSON.stringify(['tidal', seed, tidalId])
  const [saved, ...others] = await readMatchDecisions()
  expect(others).toEqual([])
  expect(saved).toMatchObject({
    subjectKind: 'similar-suggestion',
    subjectId: suggestion,
    subjectIdentity: { title: null, credits: [], year: null },
    provider: 'tidal',
    step: 'similar-edition-review',
    action: 'choose-candidate',
    origin: 'stored-candidates',
    chosenReferenceType: 'library-track',
    chosenExternalId: second,
    chosenIdentity: expect.objectContaining({ title }),
    decidedByUserId: ownerId,
    details: {
      basis: expect.any(String),
      value: expect.any(String),
      trackIds: [first, second],
      libraryChangeId: verified.changeId,
    },
    supersededById: null,
  })
  expect(saved?.candidates?.map(({ rank }) => rank)).toEqual(
    saved?.candidates?.map((_, index) => index + 1),
  )
  expect(saved?.candidates).toEqual(
    expect.arrayContaining(
      [first, second].map((externalId) =>
        expect.objectContaining({
          referenceType: 'library-track',
          externalId,
          title,
        }),
      ),
    ),
  )
  await expect(
    saveSimilarTrackMatch(
      seed,
      { ...individual, expectedChangeId: verified.changeId },
      ownerId,
    ),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await readMatchDecisions()).toHaveLength(1)
  const undo = {
    source: selection.source,
    key: tidalId,
    expectedChangeId: verified.changeId,
  }
  await undoSimilarTrackMatch(seed, undo, ownerId)
  expect(await versions()).toEqual(before)
  expect(await readDecision()).toBeUndefined()
  // One undo decision for the review, none for the change it undid.
  const undone = (await readMatchDecisions()).filter(
    ({ id }) => id !== saved?.id,
  )
  expect(undone).toEqual([
    expect.objectContaining({
      subjectKind: 'similar-suggestion',
      subjectId: suggestion,
      provider: 'tidal',
      step: 'similar-edition-review',
      action: 'undo',
      origin: 'current-match',
      decidedByUserId: ownerId,
      details: { libraryChangeId: verified.changeId },
    }),
  ])
  expect(await readMatchDecisions()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: saved?.id,
        supersededById: undone[0]?.id,
      }),
    ]),
  )
  expect(
    await fixture
      .select()
      .from(schema.providerReference)
      .orderBy(schema.providerReference.id),
  ).toEqual(providerEvidence)
  expect(await fixture.select().from(schema.tidalSimilar)).toHaveLength(3)

  await redoLibraryChange(verified.changeId)
  expect(await versions()).toEqual(merged)
  expect(await readDecision()).toEqual(verified)
  await undoLibraryChange(verified.changeId)
  expect(await readDecision()).toBeUndefined()
  await saveSimilarTrackMatch(seed, individual)
  await expect(redoLibraryChange(verified.changeId)).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  expect(await versions()).toEqual(before)
})

it('validates fresh candidates before applying a reviewed merge', async () => {
  const before = await versions()
  expect(await planSimilarTrackMatch(seed, selection)).toEqual({ scrobbles: 0 })
  await fixture
    .update(schema.mediaItem)
    .set({ inLibrary: false })
    .where(eq(schema.mediaItem.id, first))
  await expect(
    saveSimilarTrackMatch(seed, selection, ownerId),
  ).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  expect(await versions()).toEqual(before)
  expect(await readDecision()).toBeUndefined()
  expect(await fixture.select().from(schema.libraryChange)).toEqual([])
  expect(await readMatchDecisions()).toEqual([])
})

it('rolls back a library merge if saving the recommendation binding fails', async () => {
  const before = await versions()
  await fixture.execute(sql`
    alter table similar_match_decision
      add constraint test_block_decision check (false) not valid`)
  try {
    await expect(saveSimilarTrackMatch(seed, selection)).rejects.toMatchObject({
      cause: { constraint: 'test_block_decision' },
    })
  } finally {
    await fixture.execute(sql`
      alter table similar_match_decision drop constraint test_block_decision`)
  }
  expect(await versions()).toEqual(before)
  expect(await readDecision()).toBeUndefined()
  expect(await fixture.select().from(schema.libraryChange)).toEqual([])
})

it('keeps a newer shown-version choice when the recommendation merge can no longer be undone', async () => {
  for (const id of [first, second, third, otherSeed]) {
    await fixture
      .update(schema.libraryTrack)
      .set({ versionGroupId: 'existing-group', versionShown: id === first })
      .where(eq(schema.libraryTrack.mediaItemId, id))
  }
  await saveSimilarTrackMatch(seed, selection)
  const verified = await readDecision()
  if (!verified) throw new Error('Missing saved merge decision')
  await showTrackVersion(third)
  const later = await versions()
  await expect(
    undoSimilarTrackMatch(seed, {
      source: 'tidal',
      key: tidalId,
      expectedChangeId: verified.changeId,
    }),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  expect(await versions()).toEqual(later)
  expect(await readDecision()).toEqual(verified)
})
