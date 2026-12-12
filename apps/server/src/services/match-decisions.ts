import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  sql,
} from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  MATCH_DECISION_CANDIDATE_LIMIT,
  MatchDecisionCandidatesSchema,
  MatchClassificationSchema,
  MatchDecisionDetailsSchema,
  MatchDecisionIdentitySchema,
  MatchDecisionListQuerySchema,
  MatchDecisionPageSchema,
  MatchReportPageSchema,
  MatchReportQuerySchema,
  type MatchReportGroup,
  type MatchReportQuery,
  type MatchChoice,
  type MatchDecisionAction,
  type MatchDecisionCandidate,
  type MatchDecisionDetails,
  type MatchDecisionIdentity,
  type MatchDecisionListQuery,
  type MatchDecisionOrigin,
  type MatchDecisionPage,
  type MatchDecisionSubjectKind,
} from '@repo/schemas/match-decisions'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  artist,
  matchDecision,
  mediaCredit,
  mediaItem,
  scrapeJob,
  scrapeJobItem,
  scrapeJobLog,
} from '@/schemas/db'

/** A transaction, or the pool for a write that is a single statement. */
export type MatchDecisionDatabase =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]

/** What a job recorded about the lookup a decision answers. */
export type MatchDecisionMatcher = {
  jobId?: string | null
  jobItemId?: string | null
  classification?: string | null
  reasonCode?: string | null
  candidates?: MatchDecisionCandidate[] | null
}

export type MatchDecisionInput = {
  subject: {
    kind: MatchDecisionSubjectKind
    id: string
    identity: MatchDecisionIdentity
  }
  provider: string
  step: string
  action: MatchDecisionAction
  /** The identity chosen, entered or rejected. */
  chosen?: {
    referenceType?: string | null
    externalId?: string | null
    identity?: MatchDecisionIdentity | null
  } | null
  origin: MatchDecisionOrigin
  matcher?: MatchDecisionMatcher | null
  details?: MatchDecisionDetails | null
  note?: string | null
  userId: string | null
  /**
   * Which earlier decisions this one replaces or undoes. By default a chosen
   * or entered identity replaces the subject's earlier choices at the same
   * provider and step, a rejection undoes the earlier choice of the same
   * identity, and restoring automatic matching or an undo undoes every
   * earlier one. `detail` names earlier decisions by a value in their
   * details, for an undo of one recorded change.
   */
  supersedes?: 'default' | 'none' | { detail: string; value: string }
}

function clip(value: string | null | undefined, max: number) {
  const text = value?.trim()
  return text ? text.slice(0, max) : null
}

function clipYear(value: number | string | Date | null | undefined) {
  const year =
    value instanceof Date
      ? value.getUTCFullYear()
      : typeof value === 'string'
        ? Number(/^\d{4}/.exec(value.trim())?.[0] ?? Number.NaN)
        : value
  return typeof year === 'number' &&
    Number.isInteger(year) &&
    year >= 0 &&
    year <= 9999
    ? year
    : null
}

/**
 * A title, credits and year as a decision stores them. `year` also accepts a
 * date or the text of one. Over-long text is cut to the stored limits.
 */
export function matchIdentity(input: {
  title?: string | null
  credits?: readonly (string | null | undefined)[]
  year?: number | string | Date | null
}): MatchDecisionIdentity {
  return {
    title: clip(input.title, 1000),
    credits: (input.credits ?? [])
      .flatMap((credit) => clip(credit, 500) ?? [])
      .slice(0, 50),
    year: clipYear(input.year),
  }
}

/** One candidate as a decision stores it, from loosely shaped fields. */
export function matchCandidate(
  rank: number,
  input: {
    referenceType?: string | null
    externalId?: string | number | null
    title?: string | null
    credits?: readonly (string | null | undefined)[]
    year?: number | string | Date | null
    type?: string | null
    url?: string | null
    reason?: string | null
    plausible?: boolean | null
  },
): MatchDecisionCandidate {
  const url = z.string().url().max(2048).safeParse(input.url?.trim())
  return {
    rank,
    referenceType: clip(input.referenceType, 100),
    externalId: clip(
      input.externalId === null || input.externalId === undefined
        ? null
        : String(input.externalId),
      2048,
    ),
    title: clip(input.title, 1000),
    credits: (input.credits ?? [])
      .flatMap((credit) => clip(credit, 500) ?? [])
      .slice(0, 50),
    year: clipYear(input.year),
    type: clip(input.type, 100),
    url: url.success && /^https?:/i.test(url.data) ? url.data : null,
    reason: clip(input.reason, 200),
    plausible: input.plausible ?? null,
  }
}

const mediaSubjectKinds: Record<string, MatchDecisionSubjectKind | undefined> =
  { album: 'album', film: 'film', track: 'track' }

/**
 * The stored identity of library albums, films and tracks: title, billed
 * artists (directors for a film) and release year. Missing items are absent.
 */
export async function mediaItemSubjects(
  database: MatchDecisionDatabase,
  ids: readonly string[],
) {
  const subjects = new Map<
    string,
    {
      kind: MatchDecisionSubjectKind
      id: string
      identity: MatchDecisionIdentity
    }
  >()
  const unique = [...new Set(ids)]
  if (!unique.length) return subjects
  const [items, credits] = await Promise.all([
    database
      .select({
        id: mediaItem.id,
        mediaType: mediaItem.mediaType,
        title: mediaItem.title,
        releaseDate: mediaItem.releaseDate,
      })
      .from(mediaItem)
      .where(inArray(mediaItem.id, unique)),
    database
      .select({
        mediaItemId: mediaCredit.mediaItemId,
        role: mediaCredit.role,
        name: sql<string>`coalesce(${mediaCredit.creditedAs}, ${artist.name})`,
      })
      .from(mediaCredit)
      .innerJoin(artist, eq(artist.id, mediaCredit.artistId))
      .where(
        and(
          inArray(mediaCredit.mediaItemId, unique),
          inArray(mediaCredit.role, ['artist', 'director']),
        ),
      )
      .orderBy(
        asc(mediaCredit.mediaItemId),
        asc(mediaCredit.billingOrder),
        asc(artist.name),
      ),
  ])
  for (const item of items) {
    const kind = mediaSubjectKinds[item.mediaType]
    if (!kind) continue
    const role = kind === 'film' ? 'director' : 'artist'
    subjects.set(item.id, {
      kind,
      id: item.id,
      identity: matchIdentity({
        title: item.title,
        credits: credits
          .filter((credit) => credit.mediaItemId === item.id)
          .filter((credit) => credit.role === role)
          .map((credit) => credit.name),
        year: item.releaseDate,
      }),
    })
  }
  return subjects
}

/** One library album, film or track as a decision's subject, if it exists. */
export async function mediaItemSubject(
  database: MatchDecisionDatabase,
  id: string,
) {
  return (await mediaItemSubjects(database, [id])).get(id) ?? null
}

/** One library artist as a decision's subject, if it exists. */
export async function artistSubject(
  database: MatchDecisionDatabase,
  id: string,
) {
  const [row] = await database
    .select({ id: artist.id, name: artist.name })
    .from(artist)
    .where(eq(artist.id, id))
  return row
    ? {
        kind: 'artist' as const,
        id: row.id,
        identity: matchIdentity({ title: row.name }),
      }
    : null
}

const DiagnosticSchema = z.object({
  stage: z.string(),
  evidence: z.record(z.string(), z.unknown()),
})

const optionalText = z.string().nullish().catch(null)

/**
 * The shared candidate list a lookup records when it ends without a match:
 * `{ stage: 'match.candidates', evidence: { reason?, candidates } }`, each
 * candidate with the fields of `MatchDecisionCandidateSchema` except `rank`,
 * in the matcher's own order.
 */
const SharedCandidateSchema = z.object({
  referenceType: optionalText,
  externalId: z.union([z.string(), z.number()]).nullish().catch(null),
  title: optionalText,
  credits: z.array(z.string()).catch([]),
  year: z.union([z.number(), z.string()]).nullish().catch(null),
  type: optionalText,
  url: optionalText,
  reason: optionalText,
  plausible: z.boolean().nullish().catch(null),
})

const ArtistCandidateSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  name: z.string().min(1),
})

const SerplyCandidateSchema = z.object({
  reason: optionalText,
  response: z
    .object({ title: optionalText, link: optionalText })
    .nullish()
    .catch(null),
})

const ReleaseCandidateSchema = z.object({
  groupId: z.union([z.string().min(1), z.number()]),
  title: optionalText,
  year: z.union([z.number(), z.string()]).nullish().catch(null),
  releaseType: optionalText,
  artist: optionalText,
})

const ReleaseQuerySchema = z.object({ candidates: z.array(z.unknown()) })

function parsed<T>(schema: z.ZodType<T>, values: unknown): T[] {
  return (Array.isArray(values) ? values : []).flatMap((value) => {
    const result = schema.safeParse(value)
    return result.success ? [result.data] : []
  })
}

/**
 * The candidates and reason a job's saved diagnostics hold, in the stored
 * shape. It reads the shared `match.candidates` list when a lookup recorded
 * one, and otherwise the lists three lookups keep today: an artist lookup's
 * `artist.candidates`, an album lookup's `release.match` and the indexed
 * search's `serply.search`. Fields those lists lack stay null.
 */
export function candidatesFromDiagnostics(diagnostics: readonly unknown[]): {
  reasonCode: string | null
  candidates: MatchDecisionCandidate[] | null
} {
  const entries = parsed(DiagnosticSchema, diagnostics)
  const last = (...stages: string[]) =>
    entries.filter(({ stage }) => stages.includes(stage)).at(-1)
  const ranked = (
    values: Parameters<typeof matchCandidate>[1][],
  ): MatchDecisionCandidate[] =>
    values
      .slice(0, MATCH_DECISION_CANDIDATE_LIMIT)
      .map((value, index) => matchCandidate(index + 1, value))
  const reason = (value: unknown) =>
    typeof value === 'string' ? clip(value, 200) : null

  const shared = last('match.candidates')
  if (shared)
    return {
      reasonCode: reason(shared.evidence['reason']),
      candidates: ranked(
        parsed(SharedCandidateSchema, shared.evidence['candidates']),
      ),
    }

  const artists = last('artist.candidates', 'artist.stored-candidates')
  if (artists)
    return {
      reasonCode: null,
      candidates: ranked(
        parsed(ArtistCandidateSchema, artists.evidence['candidates']).map(
          (candidate) => ({
            referenceType: 'artist',
            externalId: candidate.id,
            title: candidate.name,
          }),
        ),
      ),
    }

  const release = last('release.match')
  if (release) {
    const seen = new Set<string>()
    const rows = parsed(ReleaseQuerySchema, release.evidence['queries'])
      .flatMap((query) => parsed(ReleaseCandidateSchema, query.candidates))
      .filter((candidate) => {
        const id = String(candidate.groupId)
        if (seen.has(id)) return false
        seen.add(id)
        return true
      })
    return {
      reasonCode: reason(release.evidence['reason']),
      candidates: ranked(
        rows.map((candidate) => ({
          referenceType: 'group',
          externalId: candidate.groupId,
          title: candidate.title,
          credits: [candidate.artist],
          year: candidate.year,
          type: candidate.releaseType,
        })),
      ),
    }
  }

  const searches = entries.filter(({ stage }) => stage === 'serply.search')
  if (searches.length)
    return {
      reasonCode: reason(last('serply.selection')?.evidence['reason']),
      candidates: ranked(
        searches
          .flatMap((search) =>
            parsed(SerplyCandidateSchema, search.evidence['candidates']),
          )
          .map((candidate) => ({
            referenceType: 'rym-url',
            externalId: candidate.response?.link,
            title: candidate.response?.title,
            url: candidate.response?.link,
            reason: candidate.reason,
          })),
      ),
    }

  return { reasonCode: null, candidates: null }
}

const FailureLogSchema = z.object({
  classification: MatchClassificationSchema.optional().catch(undefined),
  diagnostics: z.array(z.unknown()).optional().catch(undefined),
})

/**
 * What a job recorded about its lookup of one subject: its classification,
 * reason and the candidates it kept, copied so the decision keeps them after
 * the job's diagnostics are pruned. The job must be one that looked the
 * subject up: an item job with that media item, or a task job whose options
 * name the artist or track. Anything else is refused.
 */
export async function jobMatchEvidence(
  database: MatchDecisionDatabase,
  jobId: string,
  subject: { kind: MatchDecisionSubjectKind; id: string },
): Promise<MatchDecisionMatcher> {
  const [job] = await database
    .select({ id: scrapeJob.id, options: scrapeJob.options })
    .from(scrapeJob)
    .where(eq(scrapeJob.id, jobId))
  const [item] = job
    ? await database
        .select({ id: scrapeJobItem.id })
        .from(scrapeJobItem)
        .where(
          and(
            eq(scrapeJobItem.jobId, jobId),
            eq(scrapeJobItem.mediaItemId, subject.id),
          ),
        )
        .orderBy(desc(scrapeJobItem.createdAt), desc(scrapeJobItem.id))
        .limit(1)
    : []
  const named =
    job &&
    [job.options['artistId'], job.options['trackId']].includes(subject.id)
  if (!job || (!item && !named))
    throw new ServerError({
      statusCode: 422,
      message: 'The job did not look up this item.',
    })
  const logs = await database
    .select({ metadata: scrapeJobLog.metadata })
    .from(scrapeJobLog)
    .where(
      and(
        eq(scrapeJobLog.jobId, jobId),
        eq(scrapeJobLog.level, 'error'),
        item
          ? sql`(${scrapeJobLog.metadata}->>'mediaItemId' = ${subject.id}
        or (${scrapeJobLog.metadata}->>'mediaItemId' is null and not exists (
          select 1 from scrape_job_item other where other.job_id = ${jobId} and other.id <> ${item.id}
        )))`
          : undefined,
      ),
    )
    .orderBy(desc(scrapeJobLog.createdAt), desc(scrapeJobLog.id))
  const failure = logs
    .map((log) => FailureLogSchema.safeParse(log.metadata))
    .flatMap((log) => (log.success ? [log.data] : []))
    .find((log) => log.classification || log.diagnostics)
  const evidence = candidatesFromDiagnostics(failure?.diagnostics ?? [])
  return {
    jobId,
    jobItemId: item?.id ?? null,
    classification: failure?.classification ?? null,
    ...evidence,
  }
}

/**
 * The action, origin, chosen identity and matcher evidence of a request that
 * stores an identifier. A request that says nothing about the choice is an
 * identifier the caller supplied.
 */
export async function matchChoiceDecision(
  database: MatchDecisionDatabase,
  choice: MatchChoice | undefined,
  subject: { kind: MatchDecisionSubjectKind; id: string },
): Promise<
  Pick<MatchDecisionInput, 'action' | 'origin' | 'matcher' | 'details'> & {
    identity: MatchDecisionIdentity | null
  }
> {
  const origin = choice?.origin ?? 'identifier'
  return {
    action: origin === 'identifier' ? 'enter-identifier' : 'choose-candidate',
    origin,
    matcher: choice?.jobId
      ? await jobMatchEvidence(database, choice.jobId, subject)
      : null,
    details: choice?.query ? { query: choice.query } : null,
    identity: choice?.candidate
      ? matchIdentity({
          title: choice.candidate.title,
          credits: choice.candidate.credits,
          year: choice.candidate.releaseDate,
        })
      : null,
  }
}

const choices: MatchDecisionAction[] = ['choose-candidate', 'enter-identifier']

/**
 * Records one manual matching decision. Call it in the transaction of the
 * write the decision describes, so neither exists without the other. It
 * changes nothing a lookup reads. Returns the decision's ID.
 */
export async function recordMatchDecision(
  database: MatchDecisionDatabase,
  input: MatchDecisionInput,
): Promise<string> {
  const id = nanoid()
  const chosenIdentity = input.chosen?.identity
    ? MatchDecisionIdentitySchema.parse(input.chosen.identity)
    : null
  const candidates = input.matcher?.candidates
    ? MatchDecisionCandidatesSchema.parse(
        input.matcher.candidates.slice(0, MATCH_DECISION_CANDIDATE_LIMIT),
      )
    : null
  const details =
    input.details && Object.keys(input.details).length
      ? MatchDecisionDetailsSchema.parse(input.details)
      : null
  const chosenExternalId = clip(input.chosen?.externalId, 2048)
  await database.insert(matchDecision).values({
    id,
    subjectKind: input.subject.kind,
    subjectId: input.subject.id,
    subjectIdentity: MatchDecisionIdentitySchema.parse(input.subject.identity),
    provider: input.provider,
    step: input.step,
    action: input.action,
    chosenReferenceType: clip(input.chosen?.referenceType, 100),
    chosenExternalId,
    chosenIdentity,
    origin: input.origin,
    jobId: input.matcher?.jobId ?? null,
    jobItemId: input.matcher?.jobItemId ?? null,
    classification: input.matcher?.classification ?? null,
    reasonCode: clip(input.matcher?.reasonCode, 200),
    candidates,
    details,
    note: clip(input.note, 4000),
    decidedByUserId: input.userId,
  })

  const supersedes = input.supersedes ?? 'default'
  if (supersedes === 'none') return id
  const earlier = and(
    isNull(matchDecision.supersededById),
    sql`${matchDecision.id} <> ${id}`,
  )
  const sameStep = and(
    eq(matchDecision.subjectKind, input.subject.kind),
    eq(matchDecision.subjectId, input.subject.id),
    eq(matchDecision.provider, input.provider),
    eq(matchDecision.step, input.step),
  )
  const replaced =
    supersedes !== 'default'
      ? and(
          earlier,
          sql`${matchDecision.details}->>${supersedes.detail} = ${supersedes.value}`,
        )
      : choices.includes(input.action)
        ? and(
            earlier,
            sameStep,
            inArray(matchDecision.action, [...choices, 'no-match']),
          )
        : input.action === 'restore-automatic' || input.action === 'undo'
          ? and(earlier, sameStep)
          : input.action === 'reject-match' && chosenExternalId
            ? and(
                earlier,
                sameStep,
                inArray(matchDecision.action, choices),
                eq(matchDecision.chosenExternalId, chosenExternalId),
              )
            : null
  if (replaced)
    await database
      .update(matchDecision)
      .set({ supersededById: id })
      .where(replaced)
  return id
}

function endOfRange(value: string) {
  const date = new Date(value)
  // A plain date includes the whole of that day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) date.setUTCDate(date.getUTCDate() + 1)
  return date
}

/** Recorded decisions, newest first. */
export async function listMatchDecisions(
  query: MatchDecisionListQuery,
): Promise<MatchDecisionPage> {
  const { page, size, ...filters } = MatchDecisionListQuerySchema.parse(query)
  const libraries = {
    album: ['album', 'collection-member', 'series-member', 'scrobble-album'],
    track: ['track', 'scrobble-track'],
    artist: ['artist', 'mix-billing'],
    film: ['film', 'film-person', 'film-collection', 'film-import'],
  }
  const where = and(
    filters.library
      ? inArray(matchDecision.subjectKind, libraries[filters.library])
      : undefined,
    filters.q
      ? sql`strpos(lower(${matchDecision.subjectIdentity}->>'title'),lower(${filters.q})) > 0`
      : undefined,
    filters.provider ? eq(matchDecision.provider, filters.provider) : undefined,
    filters.step ? eq(matchDecision.step, filters.step) : undefined,
    filters.reason
      ? sql`coalesce(${matchDecision.reasonCode},${matchDecision.classification}) = ${filters.reason}`
      : undefined,
    filters.action ? eq(matchDecision.action, filters.action) : undefined,
    filters.origin ? eq(matchDecision.origin, filters.origin) : undefined,
    filters.subjectKind
      ? eq(matchDecision.subjectKind, filters.subjectKind)
      : undefined,
    filters.subjectId
      ? eq(matchDecision.subjectId, filters.subjectId)
      : undefined,
    filters.from
      ? gte(matchDecision.decidedAt, new Date(filters.from))
      : undefined,
    filters.to
      ? lt(matchDecision.decidedAt, endOfRange(filters.to))
      : undefined,
  )
  const sort = {
    item: sql`lower(${matchDecision.subjectIdentity}->>'title')`,
    provider: matchDecision.provider,
    step: matchDecision.step,
    action: matchDecision.action,
    candidates: sql`coalesce(jsonb_array_length(${matchDecision.candidates}),0)`,
    reason: sql`coalesce(${matchDecision.reasonCode},${matchDecision.classification})`,
    when: matchDecision.decidedAt,
  }[filters.sortBy ?? 'when']
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(matchDecision)
      .where(where)
      .orderBy(
        sql`${filters.direction === 'asc' ? asc(sort) : desc(sort)} nulls last`,
        desc(matchDecision.id),
      )
      .limit(size)
      .offset((page - 1) * size),
    db.select({ count: count() }).from(matchDecision).where(where),
  ])
  const totalCount = total?.count ?? 0
  return MatchDecisionPageSchema.parse({
    page,
    size,
    totalCount,
    pageCount: Math.ceil(totalCount / size),
    items: rows.map((row) => ({
      id: row.id,
      subject: {
        kind: row.subjectKind,
        id: row.subjectId,
        identity: row.subjectIdentity,
      },
      provider: row.provider,
      step: row.step,
      action: row.action,
      chosen:
        row.chosenReferenceType || row.chosenExternalId || row.chosenIdentity
          ? {
              referenceType: row.chosenReferenceType,
              externalId: row.chosenExternalId,
              identity: row.chosenIdentity,
            }
          : null,
      origin: row.origin,
      matcher: {
        jobId: row.jobId,
        jobItemId: row.jobItemId,
        classification: row.classification,
        reasonCode: row.reasonCode,
        candidates: row.candidates,
      },
      details: row.details,
      note: row.note,
      decidedByUserId: row.decidedByUserId,
      decidedAt: row.decidedAt.toISOString(),
      supersededById: row.supersededById,
    })),
  })
}

/** Page by decision, keeping the group's full count even when it spans pages. */
async function readReport(query?: MatchReportQuery) {
  const { page, size, provider, step, reason } = MatchReportQuerySchema.parse(
    query ?? {},
  )
  const d = matchDecision
  const reasonKey = sql<
    string | null
  >`coalesce(${d.reasonCode},${d.classification})`
  const where = and(
    provider ? eq(d.provider, provider) : undefined,
    step ? eq(d.step, step) : undefined,
    reason ? sql`${reasonKey}=${reason}` : undefined,
  )
  const selection = db
    .select({
      provider: d.provider,
      step: d.step,
      reason: reasonKey,
      count: sql<number>`count(*) over(partition by ${d.provider},${d.step},${reasonKey})::int`,
      total: sql<number>`count(*) over()::int`,
      kind: d.subjectKind,
      library: d.subjectIdentity,
      action: d.action,
      referenceType: d.chosenReferenceType,
      externalId: d.chosenExternalId,
      identity: d.chosenIdentity,
      superseded: sql<boolean>`${d.supersededById} is not null`,
    })
    .from(d)
    .where(where)
    .orderBy(d.provider, d.step, reasonKey, desc(d.decidedAt), d.id)
  const rows = await (query
    ? selection.limit(size).offset((page - 1) * size)
    : selection)
  const totalCount =
    rows[0]?.total ??
    (page === 1
      ? 0
      : ((await db.select({ total: count() }).from(d).where(where))[0]?.total ??
        0))
  const items: MatchReportGroup[] = []
  for (const row of rows) {
    const {
      provider,
      step,
      reason,
      count,
      kind,
      library,
      action,
      referenceType,
      externalId,
      identity,
      superseded,
    } = row
    let group = items.at(-1)
    if (
      !group ||
      group.provider !== provider ||
      group.step !== step ||
      group.reason !== reason
    ) {
      group = { provider, step, reason, count, decisions: [] }
      items.push(group)
    }
    group.decisions.push({
      kind,
      library,
      action,
      superseded,
      chosen:
        referenceType || externalId || identity
          ? { referenceType, externalId, identity }
          : null,
    })
  }
  const limit = query ? size : Math.max(totalCount, 1)
  return MatchReportPageSchema.parse({
    page,
    size: limit,
    totalCount,
    pageCount: Math.ceil(totalCount / limit),
    items,
  })
}
export function matchDecisionReport(query: MatchReportQuery) {
  return readReport(query)
}

/** One consistent snapshot for the command, including choices since superseded. */
export async function completeMatchDecisionReport() {
  const { totalCount, items } = await readReport()
  return { totalCount, items }
}
