import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { asc, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { matchCandidatesDiagnostic } from '@repo/media-plugin-sdk'
import { env } from '@/env'
import { createJobDiagnostics } from '@/lib/job-diagnostics'
import * as schema from '@/schemas/db'

const database = `match_decisions_${randomUUID().replaceAll('-', '')}`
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

const {
  jobMatchEvidence,
  matchDecisionReport,
  completeMatchDecisionReport,
  listMatchDecisions,
  matchChoiceDecision,
  mediaItemSubject,
  artistSubject,
  recordMatchDecision,
} = await import('@/services/match-decisions')

const migrations = readMigrationFiles({ migrationsFolder: './drizzle' })
const backfillIndex = migrations.findIndex((migration) =>
  migration.sql.some((statement) =>
    statement.includes('CREATE TABLE "match_decision"'),
  ),
)
let created = false

async function apply(list: typeof migrations) {
  for (const migration of list) {
    await pool.query('begin')
    for (const statement of migration.sql) await pool.query(statement)
    await pool.query('commit')
  }
}

async function counts() {
  const result = await pool.query<{ overrides: string; edits: string }>(`
    select (select count(*) from provider_reference_override) as overrides,
      (select count(*) from media_override) as edits
  `)
  return result.rows[0]
}

beforeAll(async () => {
  vi.stubGlobal('fetch', () => {
    throw new Error('Network forbidden')
  })
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await apply(migrations.slice(0, backfillIndex))
  await pool.query(`
    insert into "user" (id, name, email) values ('owner', 'Fixture Owner', 'owner@example.test');
    insert into media_item (id, media_type, slug, title, release_date) values
      ('album-one', 'album', 'album-one', '  Fixture Album  ', '2014-03-02'),
      ('album-two', 'album', 'album-two', 'Second Album', null),
      ('film-one', 'film', 'film-one', 'Fixture Film', '1999-10-01'),
      ('track-one', 'track', 'track-one', 'Fixture Track', '2014-03-02');
    insert into artist (id, name) values
      ('artist-one', 'Fixture Artist'),
      ('artist-two', 'Second Artist'),
      ('director-one', 'Fixture Director');
    insert into media_credit (media_item_id, artist_id, role, billing_order, credited_as) values
      ('album-one', 'artist-two', 'artist', 1, 'Second Artist Alias'),
      ('album-one', 'artist-one', 'artist', 0, null),
      ('album-one', 'director-one', 'producer', 0, null),
      ('film-one', 'director-one', 'director', 0, null),
      ('film-one', 'artist-one', 'actor', 0, null),
      ('track-one', 'artist-one', 'artist', 0, null);
    insert into provider_reference_override
      (id, media_item_id, provider, reference_type, external_id, note, created_by_user_id, created_at)
    values
      ('override-first', 'album-one', 'discogs', 'master', '1001', null, 'owner', '2026-01-02 03:04:05'),
      ('override-second', 'album-one', 'discogs', 'release', '2002', ' corrected ', 'owner', '2026-02-02 03:04:05'),
      ('override-other', 'album-one', 'musicbrainz', 'release-group', 'fixture-group', null, null, '2026-01-05 00:00:00'),
      ('override-film', 'film-one', 'imdb', 'imdb', 'tt0000001', null, 'owner', '2026-03-01 00:00:00');
    insert into media_override (id, media_item_id, field, value, note, created_by_user_id, created_at) values
      ('rejection-one', 'album-two', 'albumMatchRejection',
        '{"provider":"discogs","sourceProvider":"discogs","snapshotId":"snapshot-one","referenceType":"master","identifier":"3003","aliases":[]}',
        null, 'owner', '2026-04-01 00:00:00'),
      ('edit-one', 'album-two', 'title', '"Second Album"', null, 'owner', '2026-04-02 00:00:00');
  `)
})

afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
  vi.unstubAllGlobals()
})

describe('backfill', () => {
  it('writes one decision per override and per album match rejection and changes no existing row', async () => {
    const before = await counts()
    const existing = await pool.query(
      `select id, updated_at from provider_reference_override
       union all select id, updated_at from media_override order by 1`,
    )
    await apply(migrations.slice(backfillIndex))
    expect(await counts()).toEqual(before)
    expect(
      (
        await pool.query(
          `select id, updated_at from provider_reference_override
           union all select id, updated_at from media_override order by 1`,
        )
      ).rows,
    ).toEqual(existing.rows)

    const rows = await fixture
      .select()
      .from(schema.matchDecision)
      .orderBy(asc(schema.matchDecision.decidedAt))
    expect(rows).toHaveLength(5)
    expect(rows.every((row) => row.origin === 'unrecorded')).toBe(true)
    expect(rows.every((row) => row.candidates === null)).toBe(true)
    expect(rows.every((row) => row.jobId === null)).toBe(true)

    const byDetail = (key: string, value: string) =>
      rows.find((row) => row.details?.[key] === value)
    const first = byDetail('overrideId', 'override-first')
    const second = byDetail('overrideId', 'override-second')
    expect(first).toMatchObject({
      subjectKind: 'album',
      subjectId: 'album-one',
      subjectIdentity: {
        title: 'Fixture Album',
        credits: ['Fixture Artist', 'Second Artist Alias'],
        year: 2014,
      },
      provider: 'discogs',
      step: 'album-lookup',
      action: 'enter-identifier',
      chosenReferenceType: 'master',
      chosenExternalId: '1001',
      note: null,
      decidedByUserId: 'owner',
      decidedAt: new Date('2026-01-02T03:04:05Z'),
      supersededById: second?.id,
    })
    expect(second).toMatchObject({
      chosenExternalId: '2002',
      note: 'corrected',
      supersededById: null,
    })
    expect(byDetail('overrideId', 'override-other')).toMatchObject({
      provider: 'musicbrainz',
      decidedByUserId: null,
      supersededById: null,
    })
    expect(byDetail('overrideId', 'override-film')).toMatchObject({
      subjectKind: 'film',
      subjectIdentity: {
        title: 'Fixture Film',
        credits: ['Fixture Director'],
        year: 1999,
      },
      provider: 'imdb',
      step: 'film-lookup',
    })
    expect(byDetail('mediaOverrideId', 'rejection-one')).toMatchObject({
      subjectKind: 'album',
      subjectId: 'album-two',
      subjectIdentity: { title: 'Second Album', credits: [], year: null },
      provider: 'discogs',
      step: 'album-lookup',
      action: 'reject-match',
      chosenReferenceType: 'master',
      chosenExternalId: '3003',
      details: {
        mediaOverrideId: 'rejection-one',
        sourceProvider: 'discogs',
        snapshotId: 'snapshot-one',
      },
      decidedByUserId: 'owner',
      decidedAt: new Date('2026-04-01T00:00:00Z'),
    })
    const page = await listMatchDecisions({ page: 1, size: 100 })
    expect(page.totalCount).toBe(5)
  })
})

describe('decision service', () => {
  beforeEach(async () => {
    await fixture.delete(schema.matchDecision)
    await fixture.delete(schema.scrapeJob)
  })

  it('groups every decision without user, note or raw evidence fields and preserves counts across pages', async () => {
    const subject = await mediaItemSubject(fixture, 'album-one')
    if (!subject) throw new Error('Missing album')
    for (const reasonCode of [
      'title-mismatch',
      'title-mismatch',
      'credit-mismatch',
    ]) {
      await recordMatchDecision(fixture, {
        subject,
        provider: 'discogs',
        step: 'album-lookup',
        action: 'choose-candidate',
        origin: 'search',
        userId: 'owner',
        chosen: {
          referenceType: 'release',
          externalId: '123',
          identity: { title: 'Fixture release', year: 2014, credits: [] },
        },
        matcher: { reasonCode },
        note: 'Excluded from report',
      })
    }
    const report = await completeMatchDecisionReport()
    expect(report.items.map((g) => [g.reason, g.count])).toEqual([
      ['credit-mismatch', 1],
      ['title-mismatch', 2],
    ])
    expect(report.totalCount).toBe(3)
    expect(JSON.stringify(report)).not.toMatch(
      /owner|Excluded from report|decidedByUserId/,
    )
    const page = await matchDecisionReport({
      provider: 'discogs',
      step: 'album-lookup',
      reason: 'title-mismatch',
      page: 2,
      size: 1,
    })
    expect(page).toMatchObject({
      totalCount: 2,
      pageCount: 2,
      items: [
        {
          count: 2,
          decisions: [
            {
              library: { title: 'Fixture Album' },
              chosen: {
                externalId: '123',
                identity: { title: 'Fixture release' },
              },
              superseded: true,
            },
          ],
        },
      ],
    })
    expect(await matchDecisionReport({ page: 5, size: 1 })).toMatchObject({
      totalCount: 3,
      items: [],
    })
  })

  it('reads a library item and an artist as subjects', async () => {
    expect(await mediaItemSubject(fixture, 'album-one')).toEqual({
      kind: 'album',
      id: 'album-one',
      identity: {
        title: 'Fixture Album',
        credits: ['Fixture Artist', 'Second Artist Alias'],
        year: 2014,
      },
    })
    expect(await mediaItemSubject(fixture, 'track-one')).toMatchObject({
      kind: 'track',
      identity: { credits: ['Fixture Artist'] },
    })
    expect(await mediaItemSubject(fixture, 'missing')).toBeNull()
    expect(await artistSubject(fixture, 'artist-one')).toEqual({
      kind: 'artist',
      id: 'artist-one',
      identity: { title: 'Fixture Artist', credits: [], year: null },
    })
  })

  it('copies the candidates of a failed job that looked the item up and refuses any other job', async () => {
    await fixture.insert(schema.scrapeJob).values([
      {
        id: 'job-one',
        provider: 'serply',
        status: 'failed',
        scope: {},
        options: {},
      },
      {
        id: 'job-other',
        provider: 'serply',
        status: 'failed',
        scope: {},
        options: {},
      },
      {
        id: 'job-artist',
        provider: 'spotify',
        status: 'failed',
        scope: {},
        options: { artistId: 'artist-one' },
      },
    ])
    await fixture.insert(schema.scrapeJobItem).values([
      {
        id: 'item-one',
        jobId: 'job-one',
        mediaItemId: 'album-one',
        provider: 'serply',
        status: 'failed',
      },
      {
        id: 'item-other',
        jobId: 'job-other',
        mediaItemId: 'album-two',
        provider: 'serply',
        status: 'failed',
      },
    ])
    await fixture.insert(schema.scrapeJobLog).values([
      {
        id: 'log-one',
        jobId: 'job-one',
        level: 'error',
        message: 'No match',
        metadata: {
          classification: 'not-found',
          diagnostics: [
            {
              stage: 'serply.search',
              evidence: {
                candidates: [
                  {
                    index: 0,
                    reason: 'title-mismatch',
                    response: {
                      title: 'Fixture Album by Fixture Artist',
                      link: 'https://rateyourmusic.com/release/album/fixture-artist/fixture-album/',
                      metadata: { account: 'not-copied' },
                    },
                  },
                ],
              },
            },
            { stage: 'serply.selection', evidence: { reason: 'no-match' } },
          ],
        },
      },
      {
        id: 'log-artist',
        jobId: 'job-artist',
        level: 'error',
        message: 'Several artists',
        metadata: {
          classification: 'ambiguous',
          diagnostics: [
            {
              stage: 'artist.candidates',
              evidence: {
                total: 2,
                candidates: [
                  {
                    id: 'provider-artist-1',
                    name: 'Fixture Artist',
                    details: 'pop',
                  },
                  { id: 'provider-artist-2', name: 'Fixture Artist' },
                ],
              },
            },
          ],
        },
      },
    ])
    const album = { kind: 'album' as const, id: 'album-one' }
    expect(await jobMatchEvidence(fixture, 'job-one', album)).toEqual({
      jobId: 'job-one',
      jobItemId: 'item-one',
      classification: 'not-found',
      reasonCode: 'no-match',
      candidates: [
        {
          rank: 1,
          referenceType: 'rym-url',
          externalId:
            'https://rateyourmusic.com/release/album/fixture-artist/fixture-album/',
          title: 'Fixture Album by Fixture Artist',
          credits: [],
          year: null,
          type: null,
          url: 'https://rateyourmusic.com/release/album/fixture-artist/fixture-album/',
          reason: 'title-mismatch',
          plausible: null,
        },
      ],
    })
    expect(
      await jobMatchEvidence(fixture, 'job-artist', {
        kind: 'artist',
        id: 'artist-one',
      }),
    ).toMatchObject({
      jobItemId: null,
      classification: 'ambiguous',
      reasonCode: null,
      candidates: [
        { rank: 1, referenceType: 'artist', externalId: 'provider-artist-1' },
        { rank: 2, referenceType: 'artist', externalId: 'provider-artist-2' },
      ],
    })
    await expect(
      jobMatchEvidence(fixture, 'job-other', album),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    await expect(
      jobMatchEvidence(fixture, 'job-missing', album),
    ).rejects.toMatchObject({ response: { statusCode: 422 } })
    expect(
      await matchChoiceDecision(
        fixture,
        {
          origin: 'job-candidates',
          jobId: 'job-one',
          candidate: {
            title: 'Fixture Album',
            credits: ['Fixture Artist'],
            releaseDate: '2014-03-02',
          },
        },
        album,
      ),
    ).toMatchObject({
      action: 'choose-candidate',
      origin: 'job-candidates',
      matcher: { jobId: 'job-one' },
      identity: {
        title: 'Fixture Album',
        credits: ['Fixture Artist'],
        year: 2014,
      },
    })
    expect(await matchChoiceDecision(fixture, undefined, album)).toMatchObject({
      action: 'enter-identifier',
      origin: 'identifier',
      matcher: null,
      identity: null,
    })
  })

  it('stores the shared candidate list of a job that declined a likely match with the choice', async () => {
    const diagnostics = createJobDiagnostics([])
    diagnostics.recordDiagnostic({
      stage: 'lookup.search',
      evidence: { query: 'Fixture Album' },
    })
    diagnostics.recordDiagnostic(
      matchCandidatesDiagnostic({
        reason: 'detail-mismatch',
        total: 3,
        candidates: [
          {
            referenceType: 'master',
            externalId: 2002,
            title: 'Fixture Album (Live)',
            credits: ['Fixture Artist'],
            year: '2015',
            type: 'Album',
            url: 'https://provider.example/master/2002',
            reason: 'title-mismatch',
            plausible: false,
          },
          {
            referenceType: 'master',
            externalId: 1001,
            title: 'Fixture Album',
            credits: ['Fixture Artist', 'Second Artist'],
            year: 2014,
            type: 'Album',
            url: 'https://provider.example/master/1001',
            reason: 'detail-mismatch',
            plausible: true,
          },
        ],
      }),
    )
    await fixture.insert(schema.scrapeJob).values({
      id: 'job-review',
      provider: 'discogs',
      status: 'failed',
      scope: {},
      options: {},
    })
    await fixture.insert(schema.scrapeJobItem).values({
      id: 'item-review',
      jobId: 'job-review',
      mediaItemId: 'album-one',
      provider: 'discogs',
      status: 'failed',
    })
    await fixture.insert(schema.scrapeJobLog).values({
      id: 'log-review',
      jobId: 'job-review',
      level: 'error',
      message: 'Release details do not match',
      metadata: {
        classification: 'needs-review',
        diagnostics: diagnostics.snapshot(),
      },
    })
    const subject = await mediaItemSubject(fixture, 'album-one')
    if (!subject) throw new Error('fixture album missing')
    const choice = await matchChoiceDecision(
      fixture,
      { origin: 'job-candidates', jobId: 'job-review' },
      subject,
    )
    const id = await recordMatchDecision(fixture, {
      subject,
      provider: 'discogs',
      step: 'album-lookup',
      userId: 'owner',
      action: choice.action,
      origin: choice.origin,
      matcher: choice.matcher,
      chosen: { referenceType: 'master', externalId: '1001' },
    })

    const stored = (
      await listMatchDecisions({
        page: 1,
        size: 10,
        reason: 'detail-mismatch',
      })
    ).items.find((decision) => decision.id === id)
    expect(stored).toMatchObject({
      action: 'choose-candidate',
      origin: 'job-candidates',
      matcher: {
        jobId: 'job-review',
        jobItemId: 'item-review',
        classification: 'needs-review',
        reasonCode: 'detail-mismatch',
        candidates: [
          {
            rank: 1,
            referenceType: 'master',
            externalId: '1001',
            title: 'Fixture Album',
            credits: ['Fixture Artist', 'Second Artist'],
            year: 2014,
            type: 'Album',
            url: 'https://provider.example/master/1001',
            reason: 'detail-mismatch',
            plausible: true,
          },
          {
            rank: 2,
            referenceType: 'master',
            externalId: '2002',
            title: 'Fixture Album (Live)',
            credits: ['Fixture Artist'],
            year: 2015,
            type: 'Album',
            url: 'https://provider.example/master/2002',
            reason: 'title-mismatch',
            plausible: false,
          },
        ],
      },
    })
  })

  it('links the decisions a later one replaces or undoes, and rolls back with its transaction', async () => {
    const subject = await mediaItemSubject(fixture, 'album-one')
    if (!subject) throw new Error('fixture album missing')
    const base = {
      subject,
      provider: 'discogs',
      step: 'album-lookup',
      userId: 'owner',
    }
    const superseded = async (id: string) =>
      (
        await fixture
          .select({ by: schema.matchDecision.supersededById })
          .from(schema.matchDecision)
          .where(eq(schema.matchDecision.id, id))
      )[0]?.by

    const first = await recordMatchDecision(fixture, {
      ...base,
      action: 'choose-candidate',
      origin: 'search',
      chosen: { referenceType: 'master', externalId: '1001' },
    })
    const elsewhere = await recordMatchDecision(fixture, {
      ...base,
      provider: 'musicbrainz',
      action: 'enter-identifier',
      origin: 'identifier',
      chosen: { referenceType: 'release-group', externalId: 'fixture-group' },
    })
    const second = await recordMatchDecision(fixture, {
      ...base,
      action: 'enter-identifier',
      origin: 'identifier',
      chosen: { referenceType: 'release', externalId: '2002' },
      details: { libraryChangeId: 'change-one' },
    })
    expect(await superseded(first)).toBe(second)
    expect(await superseded(elsewhere)).toBeNull()

    const otherRejection = await recordMatchDecision(fixture, {
      ...base,
      action: 'reject-match',
      origin: 'current-match',
      chosen: { referenceType: 'master', externalId: '9009' },
    })
    expect(await superseded(second)).toBeNull()
    const rejection = await recordMatchDecision(fixture, {
      ...base,
      action: 'reject-match',
      origin: 'current-match',
      chosen: { referenceType: 'release', externalId: '2002' },
    })
    expect(await superseded(second)).toBe(rejection)

    const restored = await recordMatchDecision(fixture, {
      ...base,
      action: 'restore-automatic',
      origin: 'current-match',
    })
    expect(await superseded(otherRejection)).toBe(restored)
    expect(await superseded(rejection)).toBe(restored)
    expect(await superseded(first)).toBe(second)

    const kept = await recordMatchDecision(fixture, {
      ...base,
      step: 'album-merge',
      provider: 'library',
      action: 'choose-candidate',
      origin: 'unspecified',
      details: { libraryChangeId: 'change-two' },
    })
    const undone = await recordMatchDecision(fixture, {
      ...base,
      subject: { ...subject, id: 'album-two' },
      step: 'album-change',
      provider: 'library',
      action: 'undo',
      origin: 'current-match',
      supersedes: { detail: 'libraryChangeId', value: 'change-two' },
    })
    expect(await superseded(kept)).toBe(undone)
    expect(await superseded(elsewhere)).toBeNull()

    const before = await fixture.$count(schema.matchDecision)
    await expect(
      fixture.transaction(async (tx) => {
        await recordMatchDecision(tx, {
          ...base,
          action: 'enter-identifier',
          origin: 'identifier',
          chosen: { referenceType: 'release', externalId: '4004' },
        })
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')
    expect(await fixture.$count(schema.matchDecision)).toBe(before)
    expect(await superseded(restored)).toBeNull()
  })

  it('lists decisions newest first with filters and pages', async () => {
    const album = await mediaItemSubject(fixture, 'album-one')
    const film = await mediaItemSubject(fixture, 'film-one')
    if (!album || !film) throw new Error('fixtures missing')
    const ids: string[] = []
    for (const [index, input] of [
      {
        subject: album,
        provider: 'discogs',
        step: 'album-lookup',
        reasonCode: 'title-mismatch',
      },
      {
        subject: album,
        provider: 'spotify',
        step: 'album-lookup',
        reasonCode: null,
      },
      {
        subject: film,
        provider: 'tmdb',
        step: 'film-lookup',
        reasonCode: 'year-mismatch',
      },
    ].entries()) {
      const id = await recordMatchDecision(fixture, {
        subject: input.subject,
        provider: input.provider,
        step: input.step,
        action: index === 1 ? 'reject-match' : 'choose-candidate',
        origin: index === 0 ? 'job-candidates' : 'search',
        chosen: {
          referenceType: 'fixture',
          externalId: `fixture-${index}`,
          identity: {
            title: 'Provider Title',
            credits: ['Provider Artist'],
            year: 2014,
          },
        },
        matcher: {
          jobId: index === 0 ? 'job-pruned' : null,
          classification:
            index === 0 ? 'not-found' : index === 1 ? 'ambiguous' : null,
          reasonCode: input.reasonCode,
          candidates:
            index === 0
              ? [
                  {
                    rank: 1,
                    referenceType: 'master',
                    externalId: 'fixture-0',
                    title: 'Provider Title',
                    credits: ['Provider Artist'],
                    year: 2014,
                    type: 'Album',
                    url: 'https://example.test/master/fixture-0',
                    reason: 'title-mismatch',
                    plausible: true,
                  },
                ]
              : null,
        },
        note: index === 2 ? 'checked by hand' : null,
        userId: 'owner',
        supersedes: 'none',
      })
      await fixture
        .update(schema.matchDecision)
        .set({ decidedAt: new Date(`2026-05-0${index + 1}T12:00:00Z`) })
        .where(eq(schema.matchDecision.id, id))
      ids.push(id)
    }
    const all = await listMatchDecisions({ page: 1, size: 2 })
    expect(all).toMatchObject({ page: 1, size: 2, totalCount: 3, pageCount: 2 })
    expect(all.items.map((item) => item.id)).toEqual([ids[2], ids[1]])
    expect(
      (await listMatchDecisions({ page: 2, size: 2 })).items.map(
        (item) => item.id,
      ),
    ).toEqual([ids[0]])
    const only = async (query: Record<string, string>) =>
      (await listMatchDecisions({ page: 1, size: 24, ...query })).items.map(
        (item) => item.id,
      )
    expect(await only({ provider: 'discogs' })).toEqual([ids[0]])
    expect(await only({ step: 'film-lookup' })).toEqual([ids[2]])
    expect(await only({ reason: 'year-mismatch' })).toEqual([ids[2]])
    expect(await only({ reason: 'ambiguous' })).toEqual([ids[1]])
    expect(await only({ reason: 'not-found' })).toEqual([])
    expect(await only({ action: 'reject-match' })).toEqual([ids[1]])
    expect(await only({ origin: 'job-candidates' })).toEqual([ids[0]])
    expect(await only({ subjectKind: 'film' })).toEqual([ids[2]])
    expect(
      await only({ subjectKind: 'album', subjectId: 'album-one' }),
    ).toEqual([ids[1], ids[0]])
    expect(await only({ from: '2026-05-02' })).toEqual([ids[2], ids[1]])
    expect(await only({ to: '2026-05-02' })).toEqual([ids[1], ids[0]])
    expect(
      await only({ from: '2026-05-02T00:00:00Z', to: '2026-05-02T12:00:00Z' }),
    ).toEqual([])
    expect(all.items[0]).toMatchObject({
      subject: {
        kind: 'film',
        id: 'film-one',
        identity: {
          title: 'Fixture Film',
          credits: ['Fixture Director'],
          year: 1999,
        },
      },
      provider: 'tmdb',
      step: 'film-lookup',
      action: 'choose-candidate',
      chosen: { referenceType: 'fixture', externalId: 'fixture-2' },
      origin: 'search',
      note: 'checked by hand',
      decidedByUserId: 'owner',
      decidedAt: '2026-05-03T12:00:00.000Z',
      supersededById: null,
    })
    const [stored] = (
      await listMatchDecisions({ page: 1, size: 24, provider: 'discogs' })
    ).items
    expect(stored?.matcher).toMatchObject({
      jobId: 'job-pruned',
      classification: 'not-found',
      reasonCode: 'title-mismatch',
      candidates: [{ rank: 1, reason: 'title-mismatch', plausible: true }],
    })
  })
})
