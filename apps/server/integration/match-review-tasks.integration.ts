import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import * as schema from '@/schemas/db'

const database = 'review_tasks_' + randomUUID().replaceAll('-', '')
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
const { listNeedsMatch } = await import('@/services/match-review')
const { chooseReviewTarget, listReviewTargets } =
  await import('@/services/match-review-choices')
const { storeReviewItems } = await import('@/services/match-review-items')
const { listMatchDecisions, matchIdentity } =
  await import('@/services/match-decisions')
let created = false
beforeAll(async () => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Unexpected request')
  })
  await admin.connect()
  await admin.query('create database ' + database)
  created = true
  const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
  const upgrade = migrations.findIndex((m) =>
    m.sql.some((statement) =>
      statement.includes('CREATE TABLE "match_review_item"'),
    ),
  )
  expect(upgrade).toBeGreaterThan(0)
  const client = await pool.connect()
  try {
    for (const [index, migration] of migrations.entries()) {
      if (index === upgrade)
        await client.query(`
     insert into "user" (id,name,email) values ('owner','Fixture','owner@example.test');
     insert into media_item (id,slug,media_type,title) values ('a','a','album','A record'),('t','t','track','Title'),('u','u','track','Other'),('v','v','track','Version');
     insert into library_track (media_item_id) values ('t'),('u'),('v');
     insert into lastfm_track_source(username,artist_key,track_key,track_media_item_id) values('fixture','credit','title','t');
     insert into scrape_job(id,provider,status,scope,options,requested_by_user_id) values
       ('j','spotify','succeeded','{}','{"task":"spotify-track-search","trackId":"t","resultCount":0}','owner'),
       ('k','tidal','succeeded','{}','{"task":"tidal-track-match","trackId":"t","candidateCount":2,"reason":"ambiguous"}',null);
   `)
      await client.query('begin')
      for (const statement of migration.sql) await client.query(statement)
      await client.query('commit')
    }
  } finally {
    client.release()
  }
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query('drop database ' + database)
  await admin.end()
  vi.unstubAllGlobals()
})

it('preserves older evidence on upgrade and keeps Spotify results scoped to the requesting owner', async () => {
  expect(await fixture.select().from(schema.lastfmTrackSource)).toMatchObject([
    { trackMediaItemId: 't', candidateIds: null },
  ])
  expect(await fixture.select().from(schema.matchReviewItem)).toHaveLength(0)
  expect(await fixture.select().from(schema.scrapeJob)).toHaveLength(2)
  const grants =
    await pool.query(`select privilege_type from information_schema.role_table_grants
     where grantee='media_runtime' and table_name='match_review_item' order by 1`)
  if (
    (await pool.query("select 1 from pg_roles where rolname='media_runtime'"))
      .rowCount
  )
    expect(grants.rows.map((row) => row.privilege_type)).toEqual([
      'DELETE',
      'INSERT',
      'SELECT',
      'UPDATE',
    ])
  const query = { kind: 'track', page: 1, size: 10 } satisfies Parameters<
    typeof listNeedsMatch
  >[0]
  expect(
    (await listNeedsMatch(query, 'owner')).items
      .map((item) => item.reason)
      .sort(),
  ).toEqual(['no-results', 'several-matches'])
  expect(
    (await listNeedsMatch(query, 'other')).items.map((item) => item.provider),
  ).toEqual(['tidal'])
  await fixture
    .update(schema.lastfmTrackSource)
    .set({ candidateIds: ['u', 'v'] })
  const review = await listNeedsMatch({
    ...query,
    provider: 'lastfm',
    sortBy: 'candidates',
  })
  expect(review.items[0]?.review?.candidates.map((c) => c.title)).toEqual([
    'Other',
    'Version',
  ])
  expect(JSON.stringify(review)).not.toContain('fixture')
  await fixture.update(schema.lastfmTrackSource).set({ manuallyMatched: true })
  expect(
    (await listNeedsMatch({ ...query, provider: 'lastfm' })).totalCount,
  ).toBe(0)
})

it('chooses a saved album once without changing library membership and keeps its evidence on refresh', async () => {
  await fixture
    .insert(schema.playlist)
    .values({ id: 'p', kind: 'collection', name: 'Fixture list' })
  const item = {
    id: 'r',
    step: 'collection-member',
    sourceId: 'p',
    sourceKey: 'entry',
    library: 'album',
    provider: 'discogs',
    reason: 'no-match',
    position: 4,
    revision: 'one',
    candidates: [],
    identity: matchIdentity({ title: 'Source record' }),
  }
  await fixture.transaction((tx) => storeReviewItems(tx, [item, item]))
  const query = { kind: 'album', page: 1, size: 10 } satisfies Parameters<
    typeof listNeedsMatch
  >[0]
  expect((await listNeedsMatch(query)).items).toMatchObject([
    { id: 'r', review: { sourceName: 'Fixture list' } },
  ])
  expect(
    (
      await listReviewTargets({
        target: 'album',
        q: 'record',
        page: 1,
        size: 10,
      })
    ).items,
  ).toMatchObject([{ id: 'a' }])
  const choice = { id: 'r', revision: 'one', targetId: 'a' }
  await expect(
    chooseReviewTarget({ ...choice, revision: 'old' }, 'owner'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await expect(
    chooseReviewTarget({ ...choice, targetId: 't' }, 'owner'),
  ).rejects.toMatchObject({ response: { statusCode: 409 } })
  await chooseReviewTarget(choice, 'owner')
  await fixture.transaction((tx) => storeReviewItems(tx, [item]))
  await expect(chooseReviewTarget(choice, 'owner')).rejects.toMatchObject({
    response: { statusCode: 409 },
  })
  expect((await listNeedsMatch(query)).totalCount).toBe(0)
  expect(await fixture.select().from(schema.playlistItem)).toMatchObject([
    { playlistId: 'p', mediaItemId: 'a', position: 4, admitsToLibrary: false },
  ])
  expect(
    (await listMatchDecisions({ page: 1, size: 10, library: 'album' })).items,
  ).toMatchObject([
    {
      subject: { kind: 'collection-member', id: 'r' },
      matcher: { reasonCode: 'no-match' },
      chosen: { externalId: 'a' },
    },
  ])
})

it('projects an earlier collection review from the stored occurrence and replaces only the provisional membership', async () => {
  await fixture.insert(schema.playlist).values({
    id: 'old',
    kind: 'collection',
    catalogProvider: 'fixture',
    catalogExternalId: 'collection',
    name: 'Earlier scan',
  })
  await fixture.insert(schema.mediaItem).values({
    id: 'shadow',
    mediaType: 'album',
    slug: 'shadow',
    title: 'Earlier release',
    inLibrary: false,
  })
  await fixture.insert(schema.playlistItem).values({
    playlistId: 'old',
    mediaItemId: 'shadow',
    position: 3,
    admitsToLibrary: false,
  })
  await fixture.insert(schema.catalogObservation).values({
    id: 'review-evidence',
    targetId: 'shadow',
    mediaItemId: 'shadow',
    targetKind: 'album',
    provider: 'fixture',
    operation: 'album-collection-scan',
    relationshipRole: 'collection-member',
    subjectKind: 'collection',
    subjectId: 'old',
    position: 3,
    details: {
      title: 'Earlier release',
      artists: ['Credit'],
      year: 2000,
      needsReview: true,
      source: { groupId: 'group' },
      reason: 'title-mismatch',
      candidates: [{ id: 'a', reason: 'different title' }],
    },
  })
  const query = {
    kind: 'album',
    page: 1,
    size: 5,
    provider: 'fixture',
  } satisfies Parameters<typeof listNeedsMatch>[0]
  const [row] = (await listNeedsMatch(query)).items
  if (!row?.review) throw new Error('Missing previous review')
  expect(row.review.candidates[0]).toMatchObject({
    externalId: 'a',
    title: 'A record',
    reason: 'different title',
  })
  await chooseReviewTarget(
    { id: row.id, revision: row.review.revision, targetId: 'a' },
    'owner',
  )
  expect((await listNeedsMatch(query)).totalCount).toBe(0)
  expect(
    (
      await pool.query(
        "select media_item_id from playlist_item where playlist_id='old'",
      )
    ).rows,
  ).toEqual([{ media_item_id: 'a' }])
})

it('refreshes ID-pass misses in place and removes them on resolution', async () => {
  const { retainIdPassReviews } = await import('@/services/match-review-items')
  const decision = {
    kind: 'track',
    id: 'u',
    inLibrary: true,
    unresolved: 'ambiguous-id',
    basis: null,
    identity: null,
    evidence: [],
    selections: [],
    review: {
      title: 'Other',
      artist: 'Credit',
      targets: [
        {
          entityType: 'recording',
          mbid: '11111111-1111-4111-8111-111111111111',
        },
      ],
    },
  } satisfies Parameters<typeof retainIdPassReviews>[1][number]
  const query = {
    kind: 'track',
    page: 1,
    size: 5,
    provider: 'musicbrainz',
  } satisfies Parameters<typeof listNeedsMatch>[0]
  await fixture.transaction((tx) => retainIdPassReviews(tx, [decision], null))
  await fixture.transaction((tx) => retainIdPassReviews(tx, [decision], null))
  expect((await listNeedsMatch(query)).items).toMatchObject([
    { step: 'id-pass', candidateCount: 1, review: { sourceId: 'u' } },
  ])
  await fixture.transaction((tx) =>
    retainIdPassReviews(tx, [{ ...decision, unresolved: null }], null),
  )
  expect((await listNeedsMatch(query)).totalCount).toBe(0)
})

it('links one unlinked release to a saved album in its series', async () => {
  const id = '11111111-1111-4111-8111-111111111111'
  await fixture.insert(schema.musicBrainzSeries).values({
    id,
    name: 'Album series',
    type: 'Release',
    typeId: 'type',
    entityType: 'release',
    ordering: 'automatic',
    disambiguation: '',
    aliases: [],
    revision: 'one',
    snapshotDate: '2026-01-01',
  })
  await fixture.insert(schema.typedSeriesMember).values({
    seriesId: id,
    relationId: 1,
    ordinal: 1,
    entityType: 'release',
    entityId: 'entity',
    title: 'Release',
    linkOrder: 1,
    ended: false,
  })
  const query = {
    kind: 'album',
    page: 1,
    size: 10,
    reason: 'unlinked-member',
  } satisfies Parameters<typeof listNeedsMatch>[0]
  const [row] = (await listNeedsMatch(query)).items
  if (!row?.review) throw new Error('Missing release')
  await chooseReviewTarget(
    { id: row.id, revision: row.review.revision, targetId: 'a' },
    'owner',
  )
  expect((await listNeedsMatch(query)).totalCount).toBe(0)
  expect(await fixture.select().from(schema.typedSeriesMember)).toMatchObject([
    { albumId: 'a' },
  ])
  expect(
    (
      await pool.query(
        "select i.media_item_id from playlist p join playlist_item i on i.playlist_id=p.id where p.catalog_provider='musicbrainz' and p.catalog_external_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ media_item_id: 'a' }])
})

it('keeps mix choices per billing in both directions, even after a refresh', async () => {
  const { retainMixBillings } = await import('@/services/match-aliases')
  const { mixPageMetadata } = await import('@/services/mix-library-metadata')
  const { countMixesNamingArtist } =
    await import('@/services/subscription-library')
  await pool.query(`
 insert into artist(id,name,sort_name) values('performer','An artist','An artist');
 insert into media_credit(media_item_id,artist_id,role,billing_order) values('t','performer','artist',0);
 insert into subscription_source(id,type,title,subscribed) values('nts.series','nts','Fixture show',true);
 insert into subscription_item(id,source_id,type,title,artists,published_at,search) values
 ('nts.mix','nts.series','nts','Fixture mix','["A. Artist","An artist"]',now(),to_tsvector('simple','Fixture mix')),
 ('nts.mix2','nts.series','nts','Other mix','["A. Artist"]',now(),to_tsvector('simple','Other mix'))`)
  const refresh = () =>
    fixture.transaction((tx) => retainMixBillings(tx, ['nts.mix', 'nts.mix2']))
  await refresh()
  const read = () =>
    listNeedsMatch({ kind: 'artist', provider: 'nts', page: 1, size: 10 })
  const page = await read()
  expect(page.totalCount).toBe(2)
  const row = page.items.find((r) => r.review?.sourceId === 'nts.mix2')
  if (!row?.review) throw new Error('Missing billing')
  expect(row.review.sourceName).toBe('Other mix')
  const choice = {
    id: row.id,
    revision: row.review.revision,
    targetId: 'performer',
  }
  await chooseReviewTarget(choice, 'owner')
  await expect(chooseReviewTarget(choice, 'owner')).rejects.toThrow()
  await refresh()
  expect((await read()).totalCount).toBe(1)
  const result = await fixture.execute(
    mixPageMetadata(sql`(select 'nts.mix2' id)`),
  )
  expect(result.rows[0]?.artists).toEqual([
    { id: 'performer', name: 'An artist', matchedName: 'a. artist' },
  ])
  expect(await countMixesNamingArtist('An artist', [], 'performer')).toBe(2)
})

it('keeps a film billing and collection separate from the name-only identities', async () => {
  const { retainFilmRelations } = await import('@/services/match-aliases')
  await pool.query(`
 insert into media_item (id,slug,media_type,title) values ('f','f','film','A film');
 insert into artist(id,name,sort_name,catalog_provider,catalog_external_id) values('legacy','A person','A person',null,null),('person','A person','A person','tmdb','451');
 insert into media_credit(media_item_id,artist_id,role,billing_order) values('f','legacy','actor',0),('f','legacy','director',0);
 insert into catalog_observation(id,target_kind,target_id,provider,operation,subject_kind,subject_id) values ('credit','person','person','tmdb','film-details','film','f');
 insert into playlist(id,kind,name) values('original','collection','Original'),('replacement','collection','Replacement');
 insert into playlist_item(playlist_id,media_item_id) values('original','f'),('replacement','f')`)
  const refresh = (name = 'A person', collection = 'Original') =>
    fixture.transaction((tx) =>
      retainFilmRelations(tx, 'f', 'tmdb', [
        {
          filmId: 'f',
          provider: 'tmdb',
          role: 'actor',
          name,
          externalId: '451',
          observedId: 'person',
          position: 0,
        },
        {
          filmId: 'f',
          provider: 'tmdb',
          role: 'collection',
          name: collection,
          externalId: '100',
          observedId: 'original',
          position: 0,
        },
      ]),
    )
  await refresh()
  const read = () =>
    listNeedsMatch({ kind: 'film', provider: 'tmdb', page: 1, size: 10 })
  const page = await read()
  expect(page.totalCount).toBe(2)
  for (const row of page.items) {
    if (!row.review?.target) throw new Error('Missing review')
    const targetId =
      row.review.target === 'collection' ? 'replacement' : 'person'
    const targets = await listReviewTargets({
      target: row.review.target,
      page: 1,
      size: 10,
      q: targetId,
    })
    expect(targets.items.some((t) => t.id === targetId)).toBe(true)
    await chooseReviewTarget(
      { id: row.id, revision: row.review.revision, targetId },
      'owner',
    )
  }
  await pool.query(`
    delete from media_credit where media_item_id='f' and role='actor';
    insert into artist(id,name,sort_name) values('renamed','New name','New name');
    insert into media_credit(media_item_id,artist_id,role,billing_order) values('f','renamed','actor',0);
    update playlist set name='New collection' where id='original';
    insert into playlist_item(playlist_id,media_item_id) values ('original','f')`)
  await refresh('New name', 'New collection')
  expect((await read()).totalCount).toBe(0)
  expect(
    (
      await pool.query(
        "select credited_as from media_credit where media_item_id='f' and role='actor'",
      )
    ).rows,
  ).toEqual([{ credited_as: 'New name' }])
  const decisions = await listMatchDecisions({
    page: 1,
    size: 10,
    library: 'film',
  })
  expect(decisions.items.map((d) => d.subject.identity.title).sort()).toEqual([
    'A person',
    'Original',
  ])
  expect(
    (
      await pool.query(
        "select artist_id,role from media_credit where media_item_id='f' order by role",
      )
    ).rows,
  ).toEqual([
    { artist_id: 'person', role: 'actor' },
    { artist_id: 'legacy', role: 'director' },
  ])
  expect(
    (
      await pool.query(
        "select playlist_id from playlist_item where media_item_id='f'",
      )
    ).rows,
  ).toEqual([{ playlist_id: 'replacement' }])
  expect(
    (await listMatchDecisions({ page: 1, size: 10, library: 'film' }))
      .totalCount,
  ).toBe(2)
})

it('supersedes the manual series choice when a release group is undone', async () => {
  const { undoSeriesMemberMatch } =
    await import('@/services/musicbrainz-series-members')
  const { completeMatchDecisionReport } =
    await import('@/services/match-decisions')
  const seriesId = '22222222-2222-4222-8222-222222222222'
  await fixture.insert(schema.musicBrainzSeries).values({
    id: seriesId,
    name: 'Groups',
    type: 'Release group',
    typeId: 'type',
    entityType: 'release_group',
    ordering: 'automatic',
    disambiguation: '',
    aliases: [],
    revision: 'two',
    snapshotDate: '2026-01-02',
  })
  await fixture.insert(schema.typedSeriesMember).values({
    seriesId,
    relationId: 2,
    ordinal: 1,
    entityType: 'release_group',
    entityId: '33333333-3333-4333-8333-333333333333',
    title: 'Manual group',
    linkOrder: 1,
    ended: false,
  })
  const [pending] = (
    await listNeedsMatch({
      kind: 'album',
      page: 1,
      size: 10,
      q: 'Manual group',
    })
  ).items
  if (!pending?.review) throw new Error('Missing group')
  await chooseReviewTarget(
    { id: pending.id, revision: pending.review.revision, targetId: 'a' },
    'owner',
  )
  const undoId = Buffer.from(JSON.stringify([seriesId, 2, 'a'])).toString(
    'base64url',
  )
  expect(await undoSeriesMemberMatch(undoId, 'owner')).toEqual({ undone: true })
  const decisions = (await completeMatchDecisionReport()).items
    .flatMap((group) => group.decisions)
    .filter((d) => d.library.title === 'Manual group')
  expect(decisions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ action: 'choose-candidate', superseded: true }),
      expect.objectContaining({ action: 'reject-match', superseded: false }),
    ]),
  )
})
