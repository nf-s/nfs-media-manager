import { randomUUID } from 'node:crypto'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import app from '@/app'
import { env } from '@/env'
import * as schema from '@/schemas/db'
import {
  readSeriesRankMatches,
  seriesRankMemberKey,
  undoSeriesRankMatch,
} from '@/services/musicbrainz-series-rank-matches'

const database = 'series_rank_matches_' + randomUUID().replaceAll('-', '')
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const client = drizzle(pool, { schema })

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  roster: vi.fn(),
}))
vi.mock('@/env', async (load) => {
  const { env } = await load<typeof import('@/env')>()
  return {
    env: {
      ...env,
      OWNER_EMAIL: 'fixture@example.invalid',
      OWNER_USER_ID: undefined,
      TRUSTED_ORIGINS: ['http://localhost:3001'],
    },
  }
})
vi.mock('@/lib/auth', () => ({ auth: { api: { getSession: mocks.session } } }))
vi.mock('@/services/pinned-series-roster', () => ({
  readPinnedSeriesRosterPage: mocks.roster,
}))
vi.mock('@/lib/db', () => ({
  get db() {
    return client
  },
}))

beforeAll(async () => {
  if (!['localhost', '127.0.0.1', '::1'].includes(connection.host))
    throw new Error('This suite requires disposable local PostgreSQL')
  await admin.connect()
  await admin.query(`create database "${database}"`)
  await migrate(client, { migrationsFolder: './drizzle' })
})

afterAll(async () => {
  await pool.end()
  await admin.query(`drop database if exists "${database}"`)
  await admin.end()
})

async function putAlbum(
  row: { id: string; title: string } & Partial<
    typeof schema.mediaItem.$inferInsert
  >,
  artists: string[] = [],
) {
  await client.insert(schema.mediaItem).values({
    mediaType: 'album',
    slug: row.id,
    ...row,
  })
  await client.insert(schema.album).values({ mediaItemId: row.id })
  for (const [billingOrder, name] of artists.entries()) {
    const artistId = `artist:${name}`
    await client
      .insert(schema.artist)
      .values({ id: artistId, name })
      .onConflictDoNothing()
    await client.insert(schema.mediaCredit).values({
      mediaItemId: row.id,
      artistId,
      billingOrder,
      role: 'artist',
    })
  }
}

async function groupRef(
  albumId: string,
  groupId: string,
  metadata?: { superseded?: boolean },
) {
  await client.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: albumId,
    provider: 'musicbrainz',
    referenceType: 'release-group',
    externalId: groupId,
    metadata,
  })
}

function rank(
  title: string,
  artist: string | null = 'Glass Quartet',
  relationId = 1,
) {
  return {
    id: randomUUID(),
    entityType: 'release_group',
    title,
    artist,
    relationId,
    uniqueCreditTitle: true,
  }
}

it('uses one current identity before checking the name and includes shadow albums', async () => {
  const native = rank('Harbor Scores')
  await putAlbum({ id: 'name-decoy', title: native.title }, ['Glass Quartet'])
  await putAlbum({
    id: 'native-shadow',
    title: 'Harbor Studio Sessions',
    inLibrary: false,
  })
  await groupRef('native-shadow', ` ${native.id.toUpperCase()} `)
  const core = rank('Bells')
  await putAlbum({ id: 'accepted-core', title: 'Handbell Recital' })
  await client.insert(schema.musicBrainzCoreMatch).values({
    id: randomUUID(),
    mediaItemId: 'accepted-core',
    status: 'automatic',
    evidence: {
      revision: 'fixture',
      snapshotDate: '2026-01-01',
      matchedBy: 'native',
      identities: [
        {
          provider: 'musicbrainz',
          referenceType: 'release-group',
          externalId: core.id,
        },
      ],
    },
  })
  const manual = rank('Open Lantern')
  await putAlbum({ id: 'manual', title: 'The Lantern' })
  await client.insert(schema.providerReferenceOverride).values({
    id: randomUUID(),
    mediaItemId: 'manual',
    provider: 'musicbrainz',
    referenceType: 'release-group',
    externalId: manual.id,
  })

  const matches = await readSeriesRankMatches(
    randomUUID(),
    [native, core, manual],
    1,
  )
  expect([...matches.values()].map(({ albumId }) => albumId)).toEqual([
    'native-shadow',
    'accepted-core',
    'manual',
  ])
  expect(matches.get(seriesRankMemberKey(native))?.reason).toContain(
    'release-group ID',
  )
})

it('uses the complete locally credited title and artist in order across alternate years', async () => {
  const alternate = rank('FATHOMS   OF SOUND', 'Glass Quartet feat. Dusk Choir')
  await putAlbum(
    {
      id: 'alternate-year',
      title: 'Fathoms of Sound',
      releaseDate: new Date('1987-01-01'),
      metadata: {
        [coreSeriesCreditsMetadataKey]: {
          revision: 'fixture',
          mirrorCommit: '0'.repeat(40),
          snapshotDate: '2026-01-01',
          credits: [
            {
              name: 'Dusk Choir',
              musicbrainzId: randomUUID(),
              billingOrder: 1,
            },
          ],
        },
      },
    },
    ['Glass Quartet'],
  )
  await putAlbum({ id: 'partial-credit', title: 'Fathoms of Sound' }, [
    'Glass Quartet',
  ])
  const reverse = rank('FATHOMS OF SOUND', 'Dusk Choir feat. Glass Quartet')
  const notUnique = {
    ...rank('Fathoms of Sound', alternate.artist),
    uniqueCreditTitle: false,
  }
  const nonAlbums = { ...alternate, entityType: 'recording' }
  const matches = await readSeriesRankMatches(
    randomUUID(),
    [alternate, reverse, notUnique, nonAlbums],
    3,
  )
  expect([...matches.keys()]).toEqual([seriesRankMemberKey(alternate)])
  expect(matches.get(seriesRankMemberKey(alternate))).toMatchObject({
    albumId: 'alternate-year',
    reason: 'The title and complete artist credit match uniquely.',
  })
})

it('keeps competing IDs, duplicate credits, incompatible identities and rejections open', async () => {
  const competing = rank('Competing IDs')
  const ambiguous = rank('Competing Names')
  const incompatible = rank('Wrong Group')
  const dismissed = rank('Dismissed Identity')
  const rejected = rank('Rejected Identity')
  const superseded = rank('Superseded Identity')
  const edition = rank('Manual Edition')
  const hidden = rank('Hidden Owner')
  const missing = rank('No Local Album')
  for (const { id, member, extra } of [
    { id: 'competing-a', member: competing },
    { id: 'competing-b', member: competing, extra: { inLibrary: false } },
    { id: 'ambiguous-a', member: ambiguous },
    { id: 'ambiguous-b', member: ambiguous },
    { id: 'incompatible', member: incompatible },
    { id: 'dismissed-decoy', member: dismissed },
    { id: 'rejected', member: rejected },
    { id: 'superseded', member: superseded },
    { id: 'edition', member: edition },
    {
      id: 'hidden',
      member: hidden,
      extra: { metadata: { legacyHidden: true } },
    },
    { id: 'hidden-decoy', member: hidden },
  ]) {
    await putAlbum({ id, title: member.title, ...extra }, ['Glass Quartet'])
  }
  await putAlbum({ id: 'dismissed', title: 'A Changed Title' })
  await groupRef('competing-a', competing.id)
  await groupRef('competing-b', competing.id)
  await groupRef('incompatible', randomUUID())
  await groupRef('hidden', hidden.id)
  await groupRef('superseded', superseded.id, { superseded: true })
  await groupRef('edition', edition.id)
  await client.insert(schema.musicBrainzCoreMatch).values({
    id: randomUUID(),
    mediaItemId: 'dismissed',
    status: 'dismissed',
    evidence: {
      revision: 'fixture',
      snapshotDate: '2026-01-01',
      matchedBy: 'native',
      identities: [
        {
          provider: 'musicbrainz',
          referenceType: 'release-group',
          externalId: dismissed.id,
        },
      ],
    },
  })
  await client.insert(schema.providerReferenceOverride).values({
    id: randomUUID(),
    mediaItemId: 'edition',
    provider: 'musicbrainz',
    referenceType: 'release',
    externalId: randomUUID(),
  })
  await client.insert(schema.mediaOverride).values({
    id: randomUUID(),
    mediaItemId: 'rejected',
    field: 'albumMatchRejection',
    value: {
      provider: 'musicbrainz-core',
      sourceProvider: 'musicbrainz',
      referenceType: 'url',
      snapshotId: 'fixture',
      identifier: `https://musicbrainz.org/release-group/${rejected.id}`,
    },
  })
  expect(
    await readSeriesRankMatches(
      randomUUID(),
      [
        competing,
        ambiguous,
        incompatible,
        dismissed,
        rejected,
        superseded,
        edition,
        hidden,
        missing,
      ],
      2,
    ),
  ).toEqual(new Map())
})

it('undos only the requested rank and leaves the album and other ranks intact on replay', async () => {
  const solo = rank('One Song', 'Dusk Choir', 198)
  const repeat = { ...solo, relationId: 199 }
  await putAlbum({ id: 'solo', title: solo.title }, ['Dusk Choir'])
  const series = randomUUID()
  const matches = await readSeriesRankMatches(series, [solo, repeat], 2)
  const match = matches.get(seriesRankMemberKey(solo))
  expect(match?.albumId).toBe('solo')
  if (!match) throw new Error('Expected a reversible association')

  const before = await client
    .select()
    .from(schema.mediaItem)
    .where(eq(schema.mediaItem.id, 'solo'))
  expect(
    await undoSeriesRankMatch(match.matchId, async () => ({
      members: [repeat],
      verified: false,
    })),
  ).toEqual({ undone: false })
  expect(
    await undoSeriesRankMatch(match.matchId, async () => ({
      members: [solo],
      verified: true,
    })),
  ).toEqual({ undone: false })
  const read = async (id: string, page: number, groupId: string) => {
    expect([id, page, groupId]).toEqual([series, 2, solo.id])
    return { members: [solo, repeat], verified: false }
  }
  const undos = await Promise.all([
    undoSeriesRankMatch(match.matchId, read),
    undoSeriesRankMatch(match.matchId, read),
  ])
  expect(undos.filter(({ undone }) => undone)).toHaveLength(1)
  expect(await undoSeriesRankMatch(match.matchId, read)).toEqual({
    undone: false,
  })
  expect(
    await client.select().from(schema.musicBrainzSeriesMatchVeto),
  ).toMatchObject([
    { seriesId: series, relationId: 198, groupId: solo.id, albumId: 'solo' },
  ])
  expect(
    await client
      .select()
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, 'solo')),
  ).toEqual(before)
  expect([
    ...(await readSeriesRankMatches(series, [solo, repeat], 1)).keys(),
  ]).toEqual([seriesRankMemberKey(repeat)])
  expect(
    (await readSeriesRankMatches(randomUUID(), [solo], 2)).has(
      seriesRankMemberKey(solo),
    ),
  ).toBe(true)
})

it('requires a signed-in owner to undo the current rank from the API', async () => {
  const source = rank('Window Scene', 'Dusk Choir', 300)
  const series = randomUUID()
  await putAlbum({ id: 'window-scene', title: source.title }, ['Dusk Choir'])
  const matches = await readSeriesRankMatches(series, [source], 1)
  const match = matches.get(seriesRankMemberKey(source))
  if (!match) throw new Error('Expected a reversible association')
  const post = (origin = 'http://localhost:3001') =>
    app.request(`/api/v1/musicbrainz-series-matches/${match.matchId}/undo`, {
      method: 'POST',
      headers: { origin },
    })

  mocks.session.mockResolvedValue(null)
  expect((await post()).status).toBe(401)
  expect(mocks.roster).not.toHaveBeenCalled()
  mocks.session.mockResolvedValue({
    user: { id: 'owner', email: 'fixture@example.invalid', role: 'admin' },
    session: { id: 'session', userId: 'owner' },
  })
  expect((await post('https://untrusted.invalid')).status).toBe(403)
  mocks.roster.mockResolvedValue({
    series: { collectionId: null },
    roster: { members: [source] },
  })

  await groupRef('window-scene', randomUUID())
  expect(await (await post()).json()).toMatchObject({ data: { undone: false } })
  await client
    .delete(schema.providerReference)
    .where(eq(schema.providerReference.mediaItemId, 'window-scene'))
  expect(await (await post()).json()).toMatchObject({ data: { undone: true } })
  expect(await (await post()).json()).toMatchObject({ data: { undone: false } })
  expect(mocks.roster).toHaveBeenCalledWith(series, 1)
})

async function importCollection(seriesId: string) {
  const id = `imported:${seriesId}`
  await client.insert(schema.playlist).values({
    id,
    name: 'Fixture source collection',
    kind: 'collection',
    catalogProvider: 'musicbrainz',
    catalogExternalId: seriesId,
  })
  return id
}

function importObservation(
  collectionId: string,
  albumId: string,
  groupId: string,
  overrides: Partial<typeof schema.catalogObservation.$inferInsert> = {},
) {
  return client.insert(schema.catalogObservation).values({
    id: randomUUID(),
    mediaItemId: albumId,
    targetKind: 'album',
    targetId: albumId,
    subjectKind: 'collection',
    subjectId: collectionId,
    provider: 'musicbrainz-core',
    relationshipRole: 'collection-member',
    operation: 'musicbrainz-core-series-import',
    importId: 'fixture',
    ...overrides,
    details: {
      source: 'MusicBrainz Core dump',
      revision: 'fixture',
      snapshotDate: '2026-01-01',
      mirrorCommit: '0'.repeat(40),
      groupId,
      ...overrides.details,
    },
  })
}

it('uses the scoped collection import before considering the displayed name and undoes only the rank link', async () => {
  const member = rank('Salt Air Source Title', 'Dusk Choir', 700)
  const seriesId = randomUUID()
  const collectionId = await importCollection(seriesId)
  const albumId = 'import-observation-only'
  await putAlbum({ id: albumId, title: 'Salt Air Expanded', inLibrary: false })
  await putAlbum({ id: 'import-name-decoy', title: member.title }, [
    'Dusk Choir',
  ])
  await client
    .insert(schema.playlistItem)
    .values({ playlistId: collectionId, mediaItemId: albumId })
  for (const outcome of ['reuse', 'existing', 'shadow'])
    await importObservation(collectionId, albumId, member.id, {
      details: { albumId, seriesId, outcome },
    })
  await importObservation(collectionId, albumId, randomUUID(), {
    targetId: 'another-album',
  })
  const candidates = () =>
    readSeriesRankMatches(seriesId, [member], 2, collectionId)
  const match = (await candidates()).get(seriesRankMemberKey(member))
  expect(match).toMatchObject({
    albumId,
    reason: expect.stringContaining('collection import'),
  })
  if (!match) throw new Error('Expected the saved collection import')

  const read = async () => ({
    members: [member],
    verified: false,
    collectionId,
  })
  await client
    .delete(schema.playlistItem)
    .where(eq(schema.playlistItem.playlistId, collectionId))
  expect(await undoSeriesRankMatch(match.matchId, read)).toEqual({
    undone: false,
  })
  await client
    .insert(schema.playlistItem)
    .values({ playlistId: collectionId, mediaItemId: albumId })

  const before = await client
    .select()
    .from(schema.mediaItem)
    .where(eq(schema.mediaItem.id, albumId))
  const evidence = await client
    .select()
    .from(schema.catalogObservation)
    .where(eq(schema.catalogObservation.mediaItemId, albumId))
  const memberships = await client
    .select()
    .from(schema.playlistItem)
    .where(eq(schema.playlistItem.playlistId, collectionId))
  expect(await undoSeriesRankMatch(match.matchId, read)).toEqual({
    undone: true,
  })
  expect(await undoSeriesRankMatch(match.matchId, read)).toEqual({
    undone: false,
  })
  expect(await candidates()).toEqual(new Map())
  expect(
    await client
      .select()
      .from(schema.mediaItem)
      .where(eq(schema.mediaItem.id, albumId)),
  ).toEqual(before)
  expect(
    await client
      .select()
      .from(schema.catalogObservation)
      .where(eq(schema.catalogObservation.mediaItemId, albumId)),
  ).toEqual(evidence)
  expect(
    await client
      .select()
      .from(schema.playlistItem)
      .where(eq(schema.playlistItem.playlistId, collectionId)),
  ).toEqual(memberships)
})

it('keeps an import link open when owners, pinned identities or current decisions conflict', async () => {
  const seriesId = randomUUID()
  const collectionId = await importCollection(seriesId)
  const otherCollection = await importCollection(randomUUID())
  const competitors = rank('Import competitors', null)
  const inconsistent = rank('Inconsistent group pins', null)
  const wrongId = rank('Current group differs', null)
  const rejected = rank('Rejected import group', null)
  const manual = rank('Manual release differs', null)
  const wrongScope = rank('Evidence from another collection', null)
  const wrongTarget = rank('Observation has a different target', null)
  const invalidPin = rank('Observation has an invalid pin', null)
  const wrongDetailsAlbum = rank(
    'Observation details name a different album',
    null,
  )
  const wrongDetailsSeries = rank(
    'Observation details name a different series',
    null,
  )
  const unknownOutcome = rank('Observation has an unsupported outcome', null)
  const held = rank('Held collection import', null)
  const cases = [
    competitors,
    inconsistent,
    wrongId,
    rejected,
    manual,
    wrongScope,
    wrongTarget,
    invalidPin,
    wrongDetailsAlbum,
    wrongDetailsSeries,
    unknownOutcome,
    held,
  ]
  const overrides = new Map<
    string,
    Partial<typeof schema.catalogObservation.$inferInsert>
  >([
    [wrongScope.id, { subjectId: otherCollection }],
    [wrongTarget.id, { targetId: 'different-target' }],
    [invalidPin.id, { details: { snapshotDate: 'not-a-date' } }],
    [wrongDetailsAlbum.id, { details: { albumId: 'different-target' } }],
    [wrongDetailsSeries.id, { details: { seriesId: randomUUID() } }],
    [unknownOutcome.id, { details: { outcome: 'unsupported' } }],
    [held.id, { details: { outcome: 'held' } }],
  ])
  for (const member of cases) {
    const albumId = member.title
    await putAlbum({ id: albumId, title: member.title })
    await client
      .insert(schema.playlistItem)
      .values({ playlistId: collectionId, mediaItemId: albumId })
    await importObservation(
      collectionId,
      albumId,
      member.id,
      overrides.get(member.id),
    )
  }
  await putAlbum({ id: 'historical-import-owner', title: 'Historical member' })
  await importObservation(
    collectionId,
    'historical-import-owner',
    competitors.id,
  )
  await importObservation(otherCollection, inconsistent.title, randomUUID())
  await groupRef(wrongId.title, randomUUID())
  await client.insert(schema.providerReferenceOverride).values({
    id: randomUUID(),
    mediaItemId: manual.title,
    provider: 'musicbrainz',
    referenceType: 'release',
    externalId: randomUUID(),
  })
  await client.insert(schema.mediaOverride).values({
    id: randomUUID(),
    mediaItemId: rejected.title,
    field: 'albumMatchRejection',
    value: {
      provider: 'musicbrainz',
      sourceProvider: 'musicbrainz',
      referenceType: 'release-group',
      snapshotId: 'fixture',
      identifier: rejected.id,
    },
  })
  expect(await readSeriesRankMatches(seriesId, cases, 1, collectionId)).toEqual(
    new Map(),
  )
})
