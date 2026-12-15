import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  ARTIST_ENRICHMENT_TASK,
  ArtistProfileProviderSchema,
} from '@repo/schemas/artist-profiles'
import {
  MatchAvailabilitySchema,
  NeedsMatchPageSchema,
  NeedsMatchQuerySchema,
  type MatchAvailability,
  type NeedsMatchQuery,
} from '@repo/schemas/find-match'
import {
  MATCH_DECISION_CANDIDATE_LIMIT,
  MatchClassificationSchema,
  MatchDecisionCandidatesSchema,
} from '@repo/schemas/match-decisions'
import { taskLookups } from './match-review-tasks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { matchDecision } from '@/schemas/db'
import {
  artistNameKey,
  normalizeArtistProviderId,
} from '@/plugins/builtin/artist-providers'
import { artistCreditEvidenceQuery } from './artist-provider-evidence'
import {
  artistSubject,
  candidatesFromDiagnostics,
  jobMatchEvidence,
  matchIdentity,
  matchCandidate,
  mediaItemSubject,
  mediaItemSubjects,
  recordMatchDecision,
  type MatchDecisionDatabase,
} from './match-decisions'

type ReviewKind = NeedsMatchQuery['kind']
function step(kind: ReviewKind) {
  return kind === 'artist' ? 'artist-profile' : `${kind}-lookup`
}

/** The same active decisions gate individual retries, batch selection and artist bootstrap. */
export async function unavailableMatches(
  database: Pick<MatchDecisionDatabase, 'select'>,
  kind: ReviewKind | 'media',
  provider: string,
  ids: string[],
) {
  if (!ids.length) return new Set<string>()
  const rows = await database
    .select({ id: matchDecision.subjectId })
    .from(matchDecision)
    .where(
      and(
        kind === 'media'
          ? inArray(matchDecision.subjectKind, ['album', 'film'])
          : eq(matchDecision.subjectKind, kind),
        eq(matchDecision.provider, provider),
        eq(matchDecision.action, 'no-match'),
        isNull(matchDecision.supersededById),
        sql`${matchDecision.subjectId} = any(${sql.param(ids)}::text[])`,
      ),
    )
  return new Set(rows.map((row) => row.id))
}

export async function requireMatchAvailable(
  database: Pick<MatchDecisionDatabase, 'select'>,
  kind: 'artist' | 'media',
  provider: string,
  ids: string[],
) {
  if ((await unavailableMatches(database, kind, provider, ids)).size)
    throw new ServerError({
      statusCode: 409,
      data: 'no-match',
      message:
        'No match at this provider. Reopen the decision in Matches before retrying.',
    })
}

/** Mirror candidatesFromDiagnostics for ordering before pagination. Release queries
 * can repeat a group, while indexed searches contribute all of their results. */
const candidateCount = sql`least(${MATCH_DECISION_CANDIDATE_LIMIT}, case
  when reason.stage = 'release.match' then (
    select count(distinct nullif(candidate->>'groupId',''))
    from jsonb_path_query(reason.evidence, '$.queries[*].candidates[*]') candidate
    where jsonb_typeof(candidate->'groupId') in ('string','number')
  )
  when reason.stage in ('artist.candidates','artist.stored-candidates') then
    (select count(*) from jsonb_path_query(reason.evidence, '$.candidates[*]') candidate
     where jsonb_typeof(candidate->'id') in ('string','number')
       and candidate->>'id' <> '' and jsonb_typeof(candidate->'name') = 'string'
       and candidate->>'name' <> '')
  when reason.stage = 'match.candidates' then
    jsonb_array_length(jsonb_path_query_array(reason.evidence,
      '$.candidates[*] ? (@.type() == "object")'))
  else jsonb_array_length(jsonb_path_query_array(coalesce(failure.metadata->'diagnostics','[]'::jsonb),
    '$[*] ? (@.stage == "serply.search").evidence.candidates[*] ? (@.type() == "object")'))
  end)`

/** Rank before filtering by outcome, so a success or a queued retry clears a failure.
 * A legacy log without an item ID is safe only for a single-item job. */
function failedLookups(
  kind: ReviewKind,
  input: {
    id?: string
    ids?: string[]
    provider?: string
    jobId?: string
    excludeJobId?: string
    countCandidates?: boolean
  },
) {
  const artist = kind === 'artist'
  const scope = artist
    ? sql`
    select a.id, a.name as title, j.id as job_id, j.provider, j.status,
      j.created_at, j.finished_at
    from scrape_job j join artist a on a.id = j.options->>'artistId'
    where j.options->>'task' = ${ARTIST_ENRICHMENT_TASK}
      and j.options->>'verifySnapshotId' is null
      and a.merged_into_id is null
      ${input.id ? sql`and a.id = ${input.id}` : sql``}`
    : sql`
    select m.id, m.title, j.id as job_id, j.provider, j.status,
      j.created_at, j.finished_at
    from scrape_job_item i join scrape_job j on j.id = i.job_id
    join media_item m on m.id = i.media_item_id
    where m.media_type = ${kind}
      ${input.id ? sql`and m.id = ${input.id}` : input.ids ? sql`and m.id = any(${sql.param(input.ids)}::text[])` : sql`and m.in_library`}`
  return sql`
    with latest as (
      select distinct on (id, provider) * from (${scope}) jobs
      where true
        ${input.provider ? sql`and provider = ${input.provider}` : sql``}
        ${input.jobId ? sql`and job_id = ${input.jobId}` : sql``}
        ${input.excludeJobId ? sql`and job_id <> ${input.excludeJobId}` : sql``}
      order by id, provider, created_at desc, job_id desc
    )
    select l.*, failure.metadata->>'classification' as outcome,
      failure.metadata->'diagnostics' as diagnostics,
      reason.value as reason
      ${input.countCandidates ? sql`, ${candidateCount} as candidate_count` : sql``}
    from latest l
    join lateral (
      select log.metadata from scrape_job_log log
      where log.job_id = l.job_id and log.level = 'error'
        and log.metadata->>'classification' = any(${sql.param([...MatchClassificationSchema.options])}::text[])
        ${
          artist
            ? sql``
            : sql`and (log.metadata->>'mediaItemId' = l.id
          or (log.metadata->>'mediaItemId' is null and not exists (
            select 1 from scrape_job_item other where other.job_id = l.job_id
              and other.media_item_id is distinct from l.id)))`
        }
      order by log.created_at desc, log.id desc limit 1
    ) failure on true
    left join lateral (
      select case when entry->>'stage' not in ('artist.candidates','artist.stored-candidates')
        then nullif(btrim(entry->'evidence'->>'reason'),'') end as value,
        entry->>'stage' as stage, entry->'evidence' as evidence
      from jsonb_array_elements(case when jsonb_typeof(failure.metadata->'diagnostics') = 'array'
        then failure.metadata->'diagnostics' else '[]'::jsonb end) with ordinality d(entry, position)
      where entry->>'stage' in ('match.candidates','artist.candidates','artist.stored-candidates','release.match','serply.selection')
        and jsonb_typeof(entry->'evidence') = 'object'
      order by case entry->>'stage' when 'match.candidates' then 1
        when 'artist.candidates' then 2 when 'artist.stored-candidates' then 2
        when 'release.match' then 3 else 4 end, position desc limit 1
    ) reason on true
    where l.status = 'failed' and not exists (
      select 1 from match_decision d where d.subject_kind = ${kind} and d.subject_id = l.id
        and d.superseded_by_id is null and (
          (d.provider = l.provider and d.action = 'no-match') or
          (d.action in ('choose-candidate','enter-identifier') and
            (d.job_id = l.job_id or (d.provider = l.provider and d.decided_at >= coalesce(l.finished_at,l.created_at))))
        )
    )`
}

export async function albumReviewsForItems(
  database: Pick<typeof db, 'execute'>,
  ids: string[],
) {
  if (!ids.length) return []
  return z
    .array(z.object({ id: z.string(), provider: z.string() }))
    .parse(
      (
        await database.execute(
          sql`select id, provider from (${failedLookups('album', { ids })}) failures`,
        )
      ).rows,
    )
}

const failureSchema = z.object({
  id: z.string(),
  title: z.string(),
  job_id: z.string(),
  provider: z.string(),
  outcome: MatchClassificationSchema,
  diagnostics: z.array(z.unknown()).nullish().catch(null),
  created_at: z.coerce.date(),
  finished_at: z.coerce.date().nullable(),
})

export async function unresolvedFailures(
  kind: ReviewKind,
  id: string,
  jobId?: string,
) {
  return z.array(failureSchema).parse(
    (
      await db.execute(sql`
    select * from (${failedLookups(kind, { id, jobId })}) failures order by provider limit 100`)
    ).rows,
  )
}

type Failure = z.infer<typeof failureSchema>
const creditSchema = z.object({
  artist_id: z.string(),
  provider: ArtistProfileProviderSchema,
  id: z.string(),
  title: z.string(),
  external_id: z.string(),
  name: z.string(),
})

/** Match by independent library track credits, never by a unique-looking name alone. */
async function recordingMatches(
  database: MatchDecisionDatabase,
  rows: Failure[],
) {
  const eligible = rows.filter(
    (row) =>
      row.outcome === 'ambiguous' &&
      ArtistProfileProviderSchema.safeParse(row.provider).success,
  )
  const matches = new Map<
    string,
    {
      externalId: string
      title: string
      tracks: { id: string; title: string }[]
    }
  >()
  if (!eligible.length) return matches
  const providers = ArtistProfileProviderSchema.options.filter((provider) =>
    eligible.some((row) => row.provider === provider),
  )
  const targets = sql`select id,name from artist where id=any(${sql.param(eligible.map((row) => row.id))}::text[])`
  const credits = z.array(creditSchema).parse(
    (
      await database.execute(sql`
    select distinct credit.artist_id,credit.provider,credit.id,credit.title,credit.external_id,credit.name
    from (${artistCreditEvidenceQuery(targets, providers)}) credit
    join media_item track on track.id=credit.id and track.in_library and track.media_type='track'
    where credit.kind='track' and credit.external_id is not null and credit.name is not null
    order by credit.artist_id,credit.provider,credit.id,credit.external_id,credit.name,credit.title
  `)
    ).rows,
  )
  for (const row of eligible) {
    const evidence = candidatesFromDiagnostics(row.diagnostics ?? [])
    if (evidence.reasonCode === 'recording-conflict') continue
    const linked = credits.filter(
      (credit) =>
        credit.artist_id === row.id &&
        credit.provider === row.provider &&
        artistNameKey(credit.name) === artistNameKey(row.title),
    )
    const ids = new Set(
      linked.map((credit) =>
        normalizeArtistProviderId(credit.provider, credit.external_id),
      ),
    )
    const [externalId] = ids
    if (!externalId || ids.size !== 1) continue
    const matched = evidence.candidates?.filter(
      (candidate) =>
        candidate.externalId === externalId &&
        candidate.plausible !== false &&
        candidate.referenceType === 'artist',
    )
    const candidate = matched?.[0]
    if (
      !candidate?.title ||
      matched?.length !== 1 ||
      artistNameKey(candidate.title) !== artistNameKey(row.title)
    )
      continue
    const tracks = [
      ...new Map(linked.map(({ id, title }) => [id, { id, title }])).values(),
    ].slice(0, 20)
    matches.set(row.job_id, { externalId, title: candidate.title, tracks })
  }
  return matches
}

export async function verifyBulkArtistChoice(
  database: MatchDecisionDatabase,
  input: { artistId: string; provider: string },
  jobId: string | undefined,
  newJobId: string,
  externalId: string,
) {
  const rows = z.array(failureSchema).parse(
    (
      await database.execute(
        failedLookups('artist', {
          id: input.artistId,
          provider: input.provider,
          excludeJobId: newJobId,
        }),
      )
    ).rows,
  )
  if (!jobId || rows[0]?.job_id !== jobId) throw changed()
  const verified = (await recordingMatches(database, rows)).get(jobId)
  if (verified?.externalId !== externalId) throw changed()
  return verified
}

const taskRowSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  job_id: z.string().nullable(),
  provider: z.string(),
  created_at: z.coerce.date().nullable(),
  reason: z.string(),
  candidate_count: z.coerce.number(),
  step: z.string(),
  source_id: z.string(),
  revision: z.string(),
  identity: z
    .object({
      title: z.string().nullable(),
      credits: z.array(z.string()),
      year: z.number().nullable(),
    })
    .nullable(),
  source_name: z.string().nullable(),
  candidates: z
    .union([
      MatchDecisionCandidatesSchema,
      z.array(z.object({ id: z.string(), reason: z.string().optional() })),
    ])
    .nullable(),
})
const reviewRowSchema = z.union([taskRowSchema, failureSchema])
export async function listNeedsMatch(
  query: NeedsMatchQuery,
  userId: string | null = null,
) {
  const { kind, provider, reason, page, size, q, sortBy, direction } =
    NeedsMatchQuerySchema.parse(query)
  const order = {
    item: sql`lower(title)`,
    provider: sql`provider`,
    reason: sql`coalesce(reason,outcome)`,
    candidates: sql`candidate_count`,
    when: sql`coalesce(finished_at,created_at)`,
  }[sortBy ?? 'when']
  const ordering = sql`${order} ${direction === 'asc' ? sql`asc` : sql`desc`} nulls last, job_id desc, id, step, source_name`
  const [result] = z
    .array(
      z.object({
        total: z.coerce.number(),
        items: z.array(reviewRowSchema).nullable(),
      }),
    )
    .parse(
      (
        await db.execute(sql`
    with failures as (
      select t.*,null::timestamp finished_at, 'needs-review' outcome, null::jsonb diagnostics
      from (${taskLookups(kind, userId)}) t
      ${provider ? sql`where provider=${provider}` : sql``}
      ${
        kind === 'track'
          ? sql``
          : sql`union all select id,title,job_id,provider,created_at,reason,
         ${sortBy === 'candidates' ? sql`candidate_count` : sql`0`},null,null,null,null,null,null,finished_at,outcome,diagnostics
         from (${failedLookups(kind, { provider, countCandidates: sortBy === 'candidates' })}) f`
      }
    ),
    filtered as (select *
      from failures where true
        ${reason ? sql`and coalesce(reason,outcome) = ${reason}` : sql``}
        ${q ? sql`and strpos(lower(title),lower(${q})) > 0` : sql``}),
    slice as (select * from filtered order by ${ordering} limit ${size} offset ${(page - 1) * size})
    select (select count(*) from filtered) as total, (select json_agg(slice order by ${ordering}) from slice) as items`)
      ).rows,
    )
  const rows = result?.items ?? []
  const recordings = await recordingMatches(
    db,
    kind === 'artist'
      ? rows.filter((row): row is Failure => !('step' in row))
      : [],
  )
  const subjects = await mediaItemSubjects(
    db,
    kind === 'artist'
      ? []
      : rows.flatMap((row) => [
          row.id,
          ...('step' in row
            ? (row.candidates?.flatMap((candidate) =>
                'id' in candidate
                  ? [candidate.id]
                  : (candidate.referenceType === 'library-album' ||
                        candidate.referenceType === 'library-film') &&
                      candidate.externalId
                    ? [candidate.externalId]
                    : [],
              ) ?? [])
            : []),
        ]),
  )
  const totalCount = result?.total ?? 0
  return NeedsMatchPageSchema.parse({
    page,
    size,
    totalCount,
    pageCount: Math.ceil(totalCount / size),
    items: rows.map((row) => {
      if ('step' in row) {
        const candidates =
          row.candidates?.map((entry, index) => {
            if ('id' in entry)
              return matchCandidate(index + 1, {
                ...subjects.get(entry.id)?.identity,
                referenceType:
                  kind === 'album' ? 'library-album' : 'library-track',
                externalId: entry.id,
                reason: entry.reason ?? row.reason,
              })
            const identity =
              entry.externalId &&
              (entry.referenceType === 'library-album' ||
                entry.referenceType === 'library-film')
                ? subjects.get(entry.externalId)?.identity
                : undefined
            return { ...entry, ...identity }
          }) ?? []
        return {
          id: row.id,
          identity: row.identity
            ? matchIdentity(row.identity)
            : (subjects.get(row.id)?.identity ??
              matchIdentity({ title: row.title })),
          jobId: row.job_id,
          provider: row.provider,
          step: row.step,
          outcome: 'needs-review',
          reason: row.reason,
          candidateCount: row.candidate_count,
          attemptedAt: row.created_at?.toISOString() ?? null,
          review: {
            sourceId: row.source_id,
            revision: row.revision,
            sourceName: row.source_name,
            scrobble:
              row.step === 'scrobble-track-match'
                ? JSON.parse(row.revision)
                : undefined,
            target:
              row.step === 'mix-billing'
                ? 'artist'
                : row.step === 'film-person'
                  ? 'person'
                  : row.step === 'film-collection'
                    ? 'collection'
                    : row.step === 'film-import'
                      ? 'film'
                      : [
                            'series-member',
                            'collection-member',
                            'scrobble-album-link',
                          ].includes(row.step)
                        ? 'album'
                        : null,
            candidates,
          },
        }
      }
      const evidence = candidatesFromDiagnostics(row.diagnostics ?? [])
      return {
        id: row.id,
        identity:
          subjects.get(row.id)?.identity ?? matchIdentity({ title: row.title }),
        jobId: row.job_id,
        provider: row.provider,
        step: step(kind),
        outcome: row.outcome,
        reason: evidence.reasonCode,
        candidateCount: evidence.candidates?.length ?? 0,
        recordingMatch: recordings.get(row.job_id),
        attemptedAt: (row.finished_at ?? row.created_at).toISOString(),
      }
    }),
  })
}

const changed = () =>
  new ServerError({
    statusCode: 409,
    message: 'This match has changed. Refresh and try again.',
  })

export async function setMatchAvailability(
  input: MatchAvailability,
  userId: string,
) {
  const action = MatchAvailabilitySchema.parse(input)
  return db.transaction(async (tx) => {
    // Serialise dismissal with job creation and retry.
    await tx.execute(sql`select pg_advisory_xact_lock(614104)`)
    if (action.action === 'restore-automatic') {
      const [previous] = await tx
        .select()
        .from(matchDecision)
        .where(
          and(
            eq(matchDecision.id, action.decisionId),
            eq(matchDecision.action, 'no-match'),
            isNull(matchDecision.supersededById),
          ),
        )
        .for('update')
      if (!previous) throw changed()
      const kind = NeedsMatchQuerySchema.shape.kind.parse(previous.subjectKind)
      const decisionId = await recordMatchDecision(tx, {
        subject: {
          kind,
          id: previous.subjectId,
          identity: previous.subjectIdentity,
        },
        provider: previous.provider,
        step: previous.step,
        action: action.action,
        origin: 'current-match',
        userId,
        supersedes: 'none',
        details: { reopened: previous.id },
      })
      await tx
        .update(matchDecision)
        .set({ supersededById: decisionId })
        .where(eq(matchDecision.id, previous.id))
      return { decisionId }
    }
    const { kind, id, provider, jobId } = action
    const [current] = z
      .array(failureSchema)
      .parse((await tx.execute(failedLookups(kind, { id, provider }))).rows)
    if (!current || current.job_id !== jobId) throw changed()
    const subject =
      kind === 'artist'
        ? await artistSubject(tx, id)
        : await mediaItemSubject(tx, id)
    if (!subject || subject.kind !== kind) throw changed()
    const matcher = await jobMatchEvidence(tx, jobId, subject)
    if (!matcher.classification) throw changed()
    const decisionId = await recordMatchDecision(tx, {
      subject,
      provider,
      step: step(kind),
      action: action.action,
      origin: 'job-candidates',
      matcher,
      userId,
    })
    return { decisionId }
  })
}
