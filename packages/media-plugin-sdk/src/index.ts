import { z } from 'zod'
import {
  ArtistProfileSchema,
  ArtistSimilarCandidateSchema,
  type ArtistProfile,
} from '@repo/schemas/artist-profiles'
import { EntityRelationshipCandidateSchema } from '@repo/schemas/entity-relationships'
import {
  ProviderIconUrlSchema,
  ProviderLocalWorkerModeSchema,
  ProviderRequestDiagnosticsSchema,
  ProviderSiteUrlSchema,
  type ProviderLocalWorkerMode,
  type ProviderRequestDiagnostics,
} from '@repo/schemas/provider'
import {
  MATCH_CANDIDATES_LIMIT,
  MATCH_CANDIDATES_STAGE,
  type MatchCandidateRecord,
  type MatchCandidatesEvidence,
  type MatchClassification,
} from '@repo/schemas/match-decisions'
import {
  LocalWorkerPolicySchema,
  type LocalWorkerPolicy,
} from './local-worker.js'

export {
  MATCH_CANDIDATES_LIMIT,
  MATCH_CANDIDATES_STAGE,
  MatchCandidateRecordSchema,
  MatchCandidatesEvidenceSchema,
  MatchClassificationSchema,
  type MatchCandidateRecord,
  type MatchCandidatesEvidence,
  type MatchClassification,
} from '@repo/schemas/match-decisions'
export {
  ProviderRequestDiagnosticsSchema,
  type ProviderRequestDiagnostics,
} from '@repo/schemas/provider'

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
)

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

export const PluginDiagnosticSchema = z.object({
  stage: z.string().min(1).max(80),
  evidence: JsonValueSchema,
})
export type PluginDiagnostic = z.infer<typeof PluginDiagnosticSchema>

export const PluginMediaTypeSchema = z.enum(['album', 'film'])
export type PluginMediaType = z.infer<typeof PluginMediaTypeSchema>

export const PluginRequestBudgetSchema = z.object({
  // A rolling hour, or the current UTC day or calendar month.
  period: z.enum(['hour', 'day', 'month']),
  limit: z.number().int().positive().max(100000),
})

export const PluginRequestTimeoutSchema = z
  .number()
  .int()
  .positive()
  .max(180000)

export const PluginRateLimitSchema = z.object({
  maxConcurrent: z.number().int().positive(),
  concurrentRequests: z.boolean().optional(),
  /**
   * With `concurrentRequests`: space request starts from their reservations
   * instead of holding the provider's dispatch lock until each request has
   * started. A request must start within the 4 s dispatch window, so starts
   * in any span of T ms are at most (T + 4000) / minTimeMs + 1. For a limit
   * counted per minute only; a per-second limit should not use it.
   */
  paceFromReservation: z.boolean().optional(),
  fixedWindow: z
    .object({
      durationMs: z.number().int().positive(),
      reads: z.number().int().positive(),
      writes: z.number().int().positive(),
    })
    .optional(),
  minTimeMs: z.number().int().nonnegative(),
  requestTimeoutMs: PluginRequestTimeoutSchema.optional(),
  maxRequestsPerHour: z.number().int().positive().optional(),
  requestBudget: PluginRequestBudgetSchema.optional(),
  configurableRequestBudget: z.boolean().optional(),
  respectRateLimitHeaders: z.boolean().optional(),
  /**
   * Read `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`
   * (seconds until the window resets) instead of the `X-RateLimit-*` headers.
   * A 429 without `Retry-After` then waits the `RateLimit-Reset` seconds.
   */
  ietfRateLimitHeaders: z.boolean().optional(),
  retryAfterIsAuthoritative: z.boolean().optional(),
  rateLimitCooldownMs: z.number().int().positive().optional(),
  errorBackoffMs: z.number().int().nonnegative().optional(),
  failureCooldownMs: z.number().int().nonnegative().optional(),
})

export const PluginSecretDescriptorSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  required: z.boolean().default(true),
  helpText: z.string().optional(),
  placeholder: z.string().optional(),
  envVars: z.array(z.string()).optional(),
})

export const PluginReferenceSchema = z.object({
  referenceType: z.string().min(1),
  externalId: z.string().min(1),
  isPrimary: z.boolean().default(false),
  metadata: z.record(z.string(), JsonValueSchema).optional(),
})

export const PluginLinkSchema = z.object({
  provider: z.string().min(1),
  label: z.string().min(1),
  url: z.string().url(),
})

export const PluginTagSchema = z.object({
  name: z.string().min(1),
  kind: z.string().min(1).default('general'),
  source: z.string().optional(),
  sourceId: z.string().optional(),
  rawName: z.string().optional(),
})

export const PluginTrackSchema = z.object({
  externalId: z.string().optional(),
  title: z.string().min(1),
  position: z.number().int().positive(),
  durationSec: z.number().int().nonnegative().optional(),
  artists: z.array(z.string().trim().min(1)).optional(),
  spotifyArtistBilling: z
    .array(
      z.object({
        id: z
          .string()
          .regex(/^[A-Za-z0-9]{22}$/)
          .optional(),
        name: z.string().trim().min(1),
      }),
    )
    .max(50)
    .optional(),
  /** The track's version label, such as a remix or edit name. */
  version: z.string().trim().min(1).max(255).optional(),
  /** The recording's ISRC as the provider reports it. */
  isrc: z.string().trim().min(1).max(40).optional(),
  /**
   * The provider's own references for this track. The server records them on
   * the library track the provider track is aligned to, with `metadata`.
   */
  references: z.array(PluginReferenceSchema).max(10).optional(),
})

export const PluginNormalizedMediaPatchSchema = z.object({
  title: z.string().optional(),
  originalTitle: z.string().optional(),
  summary: z.string().optional(),
  artworkUrl: z.string().url().optional(),
  releaseDate: z.string().optional(),
  sourceLabel: z.string().optional(),
  metadata: z.record(z.string(), JsonValueSchema).optional(),
})

export const PluginNormalizedAlbumPatchSchema = z.object({
  dateAdded: z.string().optional(),
  durationSec: z.number().int().nonnegative().optional(),
  spotifyUrl: z.string().url().optional(),
  metadata: z.record(z.string(), JsonValueSchema).optional(),
})

export const PluginNormalizedFilmPatchSchema = z.object({
  dateAdded: z.string().datetime().optional(),
  dateAddedSource: z.string().min(1).optional(),
  runtimeMinutes: z.number().int().nonnegative().optional(),
  watched: z.boolean().optional(),
  sourceKind: z.string().optional(),
  budget: z.number().int().nonnegative().optional(),
  boxOffice: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), JsonValueSchema).optional(),
})

export const PluginCreditSchema = z.object({
  name: z.string().min(1),
  role: z.string().min(1),
  billingOrder: z.number().int().nonnegative().default(0),
})

export const PluginPlaylistSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(['playlist', 'collection']).default('playlist'),
  externalId: z.string().trim().min(1).max(200).optional(),
  position: z.number().int().nonnegative().default(0),
})

export const PluginNormalizedResultSchema = z
  .object({
    mediaPatch: PluginNormalizedMediaPatchSchema.optional(),
    albumPatch: PluginNormalizedAlbumPatchSchema.optional(),
    filmPatch: PluginNormalizedFilmPatchSchema.optional(),
    references: z.array(PluginReferenceSchema).default([]),
    links: z.array(PluginLinkSchema).default([]),
    tags: z.array(PluginTagSchema).default([]),
    credits: z.array(PluginCreditSchema).default([]),
    tracks: z.array(PluginTrackSchema).default([]),
    playlists: z.array(PluginPlaylistSchema).default([]),
    relationships: z
      .array(EntityRelationshipCandidateSchema)
      .max(100)
      .optional(),
  })
  .default(() => ({
    references: [],
    links: [],
    tags: [],
    credits: [],
    tracks: [],
    playlists: [],
  }))

export const PluginResultSchema = z.object({
  payload: JsonValueSchema,
  normalized: PluginNormalizedResultSchema,
})

export const PluginArtistResultSchema = z.object({
  payload: JsonValueSchema,
  profile: ArtistProfileSchema.extend({
    similarArtists: z.array(ArtistSimilarCandidateSchema).max(100).optional(),
    relationships: z
      .array(EntityRelationshipCandidateSchema)
      .max(100)
      .optional(),
  }),
})
export type PluginArtistResult = z.infer<typeof PluginArtistResultSchema>

/** One provider record an item could be matched to, as a search lists it. */
export const PluginMatchCandidateSchema = z.object({
  /** The reference type stored when the owner chooses this candidate. */
  referenceType: z.string().min(1).max(80),
  externalId: z.string().trim().min(1).max(1000),
  title: z.string().trim().min(1).max(500),
  /** The artist, director or other creator. */
  subtitle: z.string().trim().min(1).max(500).optional(),
  /** A year or an ISO date. */
  releaseDate: z.string().trim().min(1).max(40).optional(),
  artworkUrl: ProviderSiteUrlSchema.optional(),
  /** A barcode the provider reported for this exact edition. */
  upc: z
    .string()
    .regex(/^\d{8,14}$/)
    .optional(),
  ean: z
    .string()
    .regex(/^\d{8,14}$/)
    .optional(),
  /** The candidate on the provider's own site. */
  url: ProviderSiteUrlSchema.optional(),
})
export type PluginMatchCandidate = z.infer<typeof PluginMatchCandidateSchema>

/** At most 20 candidates from one search. */
export const PluginMatchCandidatesSchema = z
  .array(PluginMatchCandidateSchema)
  .max(20)

export type PluginRateLimit = z.infer<typeof PluginRateLimitSchema>
export type PluginSecretDescriptor = z.infer<
  typeof PluginSecretDescriptorSchema
>
export type PluginReference = z.infer<typeof PluginReferenceSchema>
export type PluginLink = z.infer<typeof PluginLinkSchema>
export type PluginTag = z.infer<typeof PluginTagSchema>
export type PluginCredit = z.infer<typeof PluginCreditSchema>
export type PluginTrack = z.infer<typeof PluginTrackSchema>
export type PluginPlaylist = z.infer<typeof PluginPlaylistSchema>
export type PluginNormalizedResult = z.infer<
  typeof PluginNormalizedResultSchema
>
export type PluginResult = z.infer<typeof PluginResultSchema>

export interface MediaPluginTestContext {
  secrets: Record<string, string>
  request: (
    url: string | URL,
    init?: RequestInit,
    options?: { notFoundOn404?: boolean; requireLocalTransport?: boolean },
  ) => Promise<Response>
}

export const AlbumReleaseTracksSchema = z
  .array(
    z.object({
      title: z.string().trim().min(1).max(500),
      durationSec: z.number().positive(),
    }),
  )
  .min(1)
  .max(500)

export interface AlbumReleaseTrackEvidence {
  libraryTracks: number
  matchedTracks: number
  exactSequence: boolean
  tracks?: z.infer<typeof AlbumReleaseTracksSchema>
  creditedArtists?: readonly { name: string; tracks: number }[]
}

export interface AlbumReleaseHint {
  source: 'spotify' | 'musicbrainz' | 'discogs'
  title: string
  year?: number
  releaseDate?: string
  releaseType?: string
  artists?: readonly string[]
  trackEvidence?: AlbumReleaseTrackEvidence
}

export interface MediaPluginMediaIdentity {
  title: string
  artists: string[]
  releaseDate?: string
  /** Stored album evidence for catalogue matching. Verify it against the candidate. */
  releaseHints?: readonly AlbumReleaseHint[]
}

const collectionId = z.string().trim().min(1).max(200)
const collectionText = z.string().trim().min(1).max(1000)
const collectionYear = z.number().int().min(1).max(9999)

export const AlbumCollectionGroupSchema = z.object({
  externalId: collectionId,
  /** Explicit source position, including zero for an unnumbered series member. */
  position: z.number().int().nonnegative().max(2147483647).optional(),
  title: collectionText,
  artists: z.array(collectionText),
  year: collectionYear.optional(),
  releaseType: collectionText.optional(),
  tags: z.array(collectionText).optional(),
  collections: z
    .array(
      z.object({
        externalId: collectionId,
        name: collectionText,
        position: z.number().int().positive().optional(),
      }),
    )
    .optional(),
  torrents: z.array(
    z.object({
      externalId: collectionId,
      media: collectionText.optional(),
      format: collectionText.optional(),
      encoding: collectionText.optional(),
      edition: collectionText.optional(),
      year: collectionYear.optional(),
      label: collectionText.optional(),
      catalogueNumber: collectionText.optional(),
    }),
  ),
  artworkUrl: z.url().optional(),
  label: collectionText.optional(),
  catalogueNumber: collectionText.optional(),
})
export type AlbumCollectionGroup = z.infer<typeof AlbumCollectionGroupSchema>

export const AlbumCollectionProviderPageSchema = z.object({
  externalId: collectionId,
  sourceUrl: z.url().optional(),
  referenceType: collectionId,
  name: collectionText,
  page: z.number().int().positive(),
  pages: z.number().int().nonnegative(),
  groupIds: z.array(collectionId).optional(),
  totalGroups: z.number().int().nonnegative(),
  totalTorrents: z.number().int().nonnegative().optional(),
  groups: z.array(AlbumCollectionGroupSchema),
  skippedGroups: z
    .array(
      z.object({
        externalId: collectionId,
        categoryId: collectionId,
        reason: z.literal('non-music'),
        /** One-based slot within the original provider page, including albums. */
        pagePosition: z.number().int().positive(),
        torrents: z.array(z.object({ externalId: collectionId })),
      }),
    )
    .optional(),
})
export type AlbumCollectionProviderPage = z.infer<
  typeof AlbumCollectionProviderPageSchema
>

export interface MediaPluginScrapeContext {
  mediaItemId: string
  mediaType: PluginMediaType
  options?: Readonly<Record<string, JsonValue>>
  /** Available on ordinary existing-album jobs. Explicit refreshes use the live provider. */
  albumCatalogue?: {
    hasDiscogsCommunity: boolean
    communityReleaseId?: string
    hasArtwork: boolean
    previousDetails?: JsonValue
  }
  lookupMusicBrainzCatalogue?: (key: string) => Promise<{
    revision: string
    snapshotDate: string
    value: JsonValue
  } | null>
  /** Preserve selected reference records on the job item if a subsequent live read fails. */
  recordCatalogueEvidence?: (evidence: JsonValue) => void
  isCatalogueMatchRejected?: (
    provider: string,
    reference: Pick<PluginReference, 'referenceType' | 'externalId'>,
  ) => boolean
  media?: MediaPluginMediaIdentity
  /** Current snapshots for this provider and the album's credited artists. */
  artistProfiles?: readonly {
    artistId: string
    name: string
    payload: JsonValue
  }[]
  existingReferences: PluginReference[]
  /** Skip a rejected album identity before choosing a search result. */
  isRejectedMatch?: (
    candidate: Pick<PluginReference, 'referenceType' | 'externalId'>,
  ) => boolean
  secrets: Record<string, string>
  request: MediaPluginTestContext['request']
  log: (level: 'info' | 'warn' | 'error', message: string) => Promise<void>
  // Optional, best-effort evidence only; the host validates, redacts and bounds it.
  recordDiagnostic?: (diagnostic: PluginDiagnostic) => void
}

export interface MediaPluginArtistContext extends MediaPluginTestContext {
  artist: { id: string; name: string }
  providerArtistId: string | null
  recordDiagnostic?: (diagnostic: PluginDiagnostic) => void
}

export function recordPluginDiagnostic(
  context: Pick<MediaPluginScrapeContext, 'recordDiagnostic'>,
  diagnostic: PluginDiagnostic,
): void {
  try {
    context.recordDiagnostic?.(diagnostic)
  } catch {
    // Diagnostics must not change success, failure classification or retries.
  }
}

/**
 * One provider record as a lookup hands it to `matchCandidatesDiagnostic`.
 * Every field is optional; text is trimmed and cut to the stored limits, a
 * `year` may be a number or text that starts with four digits, and a `url`
 * that is not http or https is dropped.
 */
export interface MatchCandidateInput {
  /** The reference type stored when the owner chooses this candidate. */
  referenceType?: string | null
  externalId?: string | number | null
  title?: string | null
  /** The artists, directors or other creators, in the provider's order. */
  credits?: readonly (string | null | undefined)[] | null
  year?: number | string | null
  /** The provider's kind of record, such as Album or EP. */
  type?: string | null
  /** The candidate on the provider's own site. */
  url?: string | null
  /** A short code for why the matcher did not accept this record. */
  reason?: string | null
  /** Whether the matcher counted the record as a possible match. */
  plausible?: boolean | null
}

export interface MatchCandidatesInput {
  /** A short code for why the lookup as a whole ended without a match. */
  reason?: string | null
  /**
   * How many records the provider reported for the search, when it says; it
   * can be more than the list holds.
   */
  total?: number | null
  candidates: readonly MatchCandidateInput[]
}

/** The serialised size a `match.candidates` diagnostic stays under. */
export const MATCH_CANDIDATES_BYTES = 24 * 1024

const candidateTextLimits = {
  referenceType: 100,
  externalId: 2048,
  title: 300,
  credit: 200,
  type: 100,
  reason: 200,
} as const
const candidateCreditLimit = 10

function candidateText(value: unknown, limit: number): string | null {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : ''
  if (!text) return null
  return Array.from(text).slice(0, limit).join('').trim() || null
}

function candidateYear(value: unknown): number | null {
  const year =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{4}(?!\d)/.test(value.trim())
        ? Number(value.trim().slice(0, 4))
        : null
  return year !== null && Number.isInteger(year) && year >= 0 && year <= 9999
    ? year
    : null
}

function candidateUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.href
      : null
  } catch {
    return null
  }
}

/**
 * The `match.candidates` diagnostic for a lookup that ended without a match:
 * the records it had to choose from, in the shape a match decision stores.
 * Records the matcher counted as plausible come first and the rest keep the
 * order given; a record listed twice under one identifier is kept once. The
 * list holds at most `MATCH_CANDIDATES_LIMIT` records and is shortened from
 * the end to stay under `MATCH_CANDIDATES_BYTES`. Pass catalogue fields only:
 * no account, file or credential fields.
 */
export function matchCandidatesDiagnostic(
  input: MatchCandidatesInput,
): PluginDiagnostic & { evidence: MatchCandidatesEvidence } {
  const seen = new Set<string>()
  const candidates: MatchCandidateRecord[] = []
  for (const value of input.candidates) {
    const candidate: MatchCandidateRecord = {
      referenceType: candidateText(
        value.referenceType,
        candidateTextLimits.referenceType,
      ),
      externalId: candidateText(
        value.externalId,
        candidateTextLimits.externalId,
      ),
      title: candidateText(value.title, candidateTextLimits.title),
      credits: (value.credits ?? [])
        .flatMap((credit) => {
          const text = candidateText(credit, candidateTextLimits.credit)
          return text ? [text] : []
        })
        .slice(0, candidateCreditLimit),
      year: candidateYear(value.year),
      type: candidateText(value.type, candidateTextLimits.type),
      url: candidateUrl(value.url),
      reason: candidateText(value.reason, candidateTextLimits.reason),
      plausible: typeof value.plausible === 'boolean' ? value.plausible : null,
    }
    if (!candidate.externalId && !candidate.title) continue
    if (candidate.externalId) {
      const key = JSON.stringify([
        candidate.referenceType,
        candidate.externalId,
      ])
      if (seen.has(key)) continue
      seen.add(key)
    }
    candidates.push(candidate)
  }
  const listed = [
    ...candidates.filter((candidate) => candidate.plausible === true),
    ...candidates.filter((candidate) => candidate.plausible !== true),
  ].slice(0, MATCH_CANDIDATES_LIMIT)
  const total =
    typeof input.total === 'number' &&
    Number.isSafeInteger(input.total) &&
    input.total >= 0
      ? input.total
      : null
  const diagnostic = () => ({
    stage: MATCH_CANDIDATES_STAGE,
    evidence: {
      reason: candidateText(input.reason, candidateTextLimits.reason),
      total,
      candidates: listed,
    },
  })
  const encoder = new TextEncoder()
  while (
    listed.length &&
    encoder.encode(JSON.stringify(diagnostic())).byteLength >
      MATCH_CANDIDATES_BYTES
  )
    listed.pop()
  return diagnostic()
}

/**
 * Records the candidates of a lookup that is about to end without a match.
 * Call it before throwing the typed error. Like every diagnostic it is
 * best-effort and never changes the lookup's outcome.
 */
export function recordMatchCandidates(
  context: { recordDiagnostic?: (diagnostic: PluginDiagnostic) => void },
  input: MatchCandidatesInput,
): void {
  try {
    context.recordDiagnostic?.(matchCandidatesDiagnostic(input))
  } catch {
    // Diagnostics must not change success, failure classification or retries.
  }
}

/** A search candidate as `matchCandidatesDiagnostic` takes it. */
export function matchCandidateInput(
  candidate: PluginMatchCandidate,
  matcher: Pick<MatchCandidateInput, 'reason' | 'plausible' | 'type'> = {},
): MatchCandidateInput {
  return {
    referenceType: candidate.referenceType,
    externalId: candidate.externalId,
    title: candidate.title,
    credits: candidate.subtitle ? [candidate.subtitle] : [],
    year: candidate.releaseDate ?? null,
    url: candidate.url ?? null,
    ...matcher,
  }
}

export interface MediaPluginMatchSearchContext extends MediaPluginTestContext {
  mediaType: PluginMediaType
  media: MediaPluginMediaIdentity
  /**
   * Text the owner typed. Without it the plugin searches for `media` the way
   * its scrape does.
   */
  query?: string
}

export interface MediaPluginLegacyImportContext {
  rawRecord: JsonValue
  mediaType: PluginMediaType
}

export interface MediaPluginManifest {
  localWorker?: LocalWorkerPolicy
  localWorkerDefaultMode?: ProviderLocalWorkerMode
  /** Require a paired local worker for every provider HTTP request. */
  localWorkerRequired?: boolean
  id: string
  displayName: string
  description: string
  /** The provider's own website (http or https), opened from its page. */
  siteUrl?: string
  /**
   * The provider's logo as an embedded PNG or WebP (`data:` URL), drawn in one
   * colour from its transparency. Built-in providers' logos ship with the app.
   */
  iconUrl?: string
  mediaTypes: PluginMediaType[]
  rateLimit: PluginRateLimit
  secrets: PluginSecretDescriptor[]
  maxItemsPerJob?: number
  requireExplicitSelection?: boolean
  /**
   * Jobs run in the request that creates them, through the request gate,
   * instead of waiting for dispatch. Their job row is the run's record.
   */
  runsInRequest?: boolean
  identifierTypes?: string[]
  supportsNameLookup?: boolean
  albumReleaseHints?: boolean
  /** Fetch and save missing artist profiles before a queued album lookup. */
  bootstrapAlbumArtists?: boolean
  sourceNavigation?: { collectionUrlTemplate?: string; tagUrlTemplate?: string }
  reviewableErrors?: Array<{ name: string; message: string }>
  fileImports?: Array<{ id: string; label: string; requiredColumns: string[] }>
  browseFields?: Array<{
    key: string
    label: string
    type: 'text' | 'number' | 'date'
    format?:
      | 'number'
      | 'percent'
      | 'rating5'
      | 'rating10'
      | 'seconds'
      | 'minutes'
      | 'money'
      | 'db'
      | 'bpm'
    filterable: boolean
    rating?: {
      provider: string
      compact?: boolean
      shortLabel?: string
      scale: number
      votesKey?: string
      iconUrl?: string
    }
  }>
}

export const StoredPersonalStateSchema = z.object({
  bookmarked: z.boolean().optional(),
  bookmarkDate: z.string().optional(),
  watchlist: z.boolean().optional(),
  watchlistDate: z.string().optional(),
})

export interface MediaProviderPlugin {
  /** Pure, provider-specific privacy filter applied before retaining a response. */
  /** Recheck native JSON from an explicitly marked response of a paired worker. */
  sanitizeNativeJsonResponseCapture?: (input: {
    text: string
    sensitiveValues: readonly string[]
  }) => string | null
  sanitizeResponseCapture?: (input: {
    contentType: string | null
    text: string
    sensitiveValues: readonly string[]
  }) => { contentType: string; text: string } | null
  /** Pure interpretation of retained import data; no credentials, network or writes. */
  readStoredPersonalState?: (input: {
    payload: JsonValue
    sourceKind: string | null
    sourceLabel: string | null
  }) => z.infer<typeof StoredPersonalStateSchema> | null
  manifest: MediaPluginManifest
  /** Pure extraction from saved payloads; must not perform network requests. */
  readStoredCollections?: (
    payload: JsonValue,
  ) => Array<{ id: string; name: string }>
  /** Recompute this provider's release-derived artist tags from a saved artist response. */
  readStoredArtistTagReleaseSupport?: (
    payload: JsonValue,
  ) => NonNullable<ArtistProfile['tagReleaseSupport']> | null
  testConnection?: (context: MediaPluginTestContext) => Promise<void>
  scrapeMediaItem?: (context: MediaPluginScrapeContext) => Promise<PluginResult>
  /** Read one numbered page of an explicitly selected album collection. */
  fetchAlbumCollectionPage?: (
    context: MediaPluginTestContext & { externalId: string; page: number },
  ) => Promise<AlbumCollectionProviderPage>
  /** Verify a local album candidate against the supplied group without a request. */
  verifyAlbumCollectionMatch?: (
    group: AlbumCollectionGroup,
    media: MediaPluginMediaIdentity,
  ) => { matched: boolean; reason: string }
  /** Enrich one explicitly queued artist through the same request gate as media. */
  scrapeArtist?: (
    context: MediaPluginArtistContext,
  ) => Promise<PluginArtistResult>
  /**
   * Optional: one bounded search of the provider, through `context.request`,
   * listing records the item could be matched to. Offered as Find match.
   */
  searchMatchCandidates?: (
    context: MediaPluginMatchSearchContext,
  ) => Promise<PluginMatchCandidate[]>
  importLegacyRecord?: (
    context: MediaPluginLegacyImportContext,
  ) => Promise<PluginResult | null>
  importFileRecord?: (context: {
    format: string
    row: Record<string, string>
  }) => Promise<PluginResult | null>
}

// Source and built SDK imports have different constructors but share this brand.
const providerItemNotFoundBrand = Symbol.for(
  '@repo/media-plugin-sdk/ProviderItemNotFoundError',
)

export class ProviderItemNotFoundError extends Error {
  readonly [providerItemNotFoundBrand] = true

  constructor(message: string) {
    super(message)
    this.name = 'ProviderItemNotFoundError'
  }
}

export function isProviderItemNotFoundError(
  error: unknown,
): error is ProviderItemNotFoundError {
  return (
    error instanceof Error &&
    error.name === 'ProviderItemNotFoundError' &&
    providerItemNotFoundBrand in error &&
    error[providerItemNotFoundBrand] === true &&
    !('cause' in error) &&
    !('errors' in error)
  )
}

const providerItemAmbiguousBrand = Symbol.for(
  '@repo/media-plugin-sdk/ProviderItemAmbiguousError',
)

export class ProviderItemAmbiguousError extends Error {
  readonly [providerItemAmbiguousBrand] = true

  constructor(message: string) {
    super(message)
    this.name = 'ProviderItemAmbiguousError'
  }
}

export function isProviderItemAmbiguousError(
  error: unknown,
): error is ProviderItemAmbiguousError {
  return (
    error instanceof Error &&
    error.name === 'ProviderItemAmbiguousError' &&
    providerItemAmbiguousBrand in error &&
    error[providerItemAmbiguousBrand] === true &&
    !('cause' in error) &&
    !('errors' in error)
  )
}

const providerItemNeedsReviewBrand = Symbol.for(
  '@repo/media-plugin-sdk/ProviderItemNeedsReviewError',
)

/**
 * The lookup found a likely record and declined it: its details did not
 * agree with the item, or the matcher's rules send it to a person. The job
 * is classified `needs-review`.
 */
export class ProviderItemNeedsReviewError extends Error {
  readonly [providerItemNeedsReviewBrand] = true

  constructor(message: string) {
    super(message)
    this.name = 'ProviderItemNeedsReviewError'
  }
}

export function isProviderItemNeedsReviewError(
  error: unknown,
): error is ProviderItemNeedsReviewError {
  return (
    error instanceof Error &&
    error.name === 'ProviderItemNeedsReviewError' &&
    providerItemNeedsReviewBrand in error &&
    error[providerItemNeedsReviewBrand] === true &&
    !('cause' in error) &&
    !('errors' in error)
  )
}

const providerItemNoIdentifierBrand = Symbol.for(
  '@repo/media-plugin-sdk/ProviderItemNoIdentifierError',
)

/**
 * The provider looks records up by an identifier and the item has none it
 * can use, so the lookup itself could not run (a provider may still search by
 * title to record candidates). The job is classified `no-identifier`.
 */
export class ProviderItemNoIdentifierError extends Error {
  readonly [providerItemNoIdentifierBrand] = true

  constructor(message: string) {
    super(message)
    this.name = 'ProviderItemNoIdentifierError'
  }
}

export function isProviderItemNoIdentifierError(
  error: unknown,
): error is ProviderItemNoIdentifierError {
  return (
    error instanceof Error &&
    error.name === 'ProviderItemNoIdentifierError' &&
    providerItemNoIdentifierBrand in error &&
    error[providerItemNoIdentifierBrand] === true &&
    !('cause' in error) &&
    !('errors' in error)
  )
}

/**
 * How a lookup that threw one of the typed item errors ended, or null for
 * any other error. A classified ending is the matcher's answer about one
 * item: it is not a provider fault and does not count toward the provider's
 * safety stop.
 */
export function providerItemClassification(
  error: unknown,
): MatchClassification | null {
  if (isProviderItemNotFoundError(error)) return 'not-found'
  if (isProviderItemAmbiguousError(error)) return 'ambiguous'
  if (isProviderItemNeedsReviewError(error)) return 'needs-review'
  if (isProviderItemNoIdentifierError(error)) return 'no-identifier'
  return null
}

const providerArtistSearchAmbiguousBrand = Symbol.for(
  '@repo/media-plugin-sdk/ProviderArtistSearchAmbiguousError',
)

export class ProviderArtistSearchAmbiguousError extends Error {
  readonly [providerArtistSearchAmbiguousBrand] = true

  constructor(
    message = 'Artist search is ambiguous. Specify a provider artist ID.',
  ) {
    super(message)
    this.name = 'ProviderArtistSearchAmbiguousError'
  }
}

export function isProviderArtistSearchAmbiguousError(
  error: unknown,
): error is ProviderArtistSearchAmbiguousError {
  return (
    error instanceof Error &&
    error.name === 'ProviderArtistSearchAmbiguousError' &&
    providerArtistSearchAmbiguousBrand in error &&
    error[providerArtistSearchAmbiguousBrand] === true &&
    !('cause' in error) &&
    !('errors' in error)
  )
}

export class ProviderRequestError extends Error {
  readonly diagnostics?: ProviderRequestDiagnostics

  constructor(
    message: string,
    public readonly code:
      | 'rate-limit'
      | 'cooldown'
      | 'request-failed'
      | 'access-denied',
    public readonly retryAt: number | null = null,
    public readonly recorded = false,
    options?: ErrorOptions & { diagnostics?: ProviderRequestDiagnostics },
  ) {
    super(message, options)
    this.name = 'ProviderRequestError'
    const diagnostics = ProviderRequestDiagnosticsSchema.safeParse(
      options?.diagnostics,
    )
    if (diagnostics.success) this.diagnostics = diagnostics.data
  }
}

export const MediaPluginManifestSchema = z
  .object({
    localWorker: LocalWorkerPolicySchema.optional(),
    localWorkerDefaultMode: ProviderLocalWorkerModeSchema.optional(),
    localWorkerRequired: z.boolean().optional(),
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    displayName: z.string().min(1),
    description: z.string(),
    siteUrl: ProviderSiteUrlSchema.optional(),
    iconUrl: ProviderIconUrlSchema.optional(),
    mediaTypes: z.array(PluginMediaTypeSchema).min(1),
    rateLimit: PluginRateLimitSchema,
    secrets: z.array(PluginSecretDescriptorSchema),
    maxItemsPerJob: z.number().int().positive().optional(),
    requireExplicitSelection: z.boolean().optional(),
    runsInRequest: z.boolean().optional(),
    identifierTypes: z.array(z.string().min(1)).optional(),
    supportsNameLookup: z.boolean().optional(),
    albumReleaseHints: z.boolean().optional(),
    bootstrapAlbumArtists: z.boolean().optional(),
    sourceNavigation: z
      .object({
        collectionUrlTemplate: z.string().url().optional(),
        tagUrlTemplate: z.string().url().optional(),
      })
      .optional(),
    reviewableErrors: z
      .array(
        z.object({
          name: z.string().min(1),
          message: z.string().min(1),
        }),
      )
      .optional(),
    fileImports: z
      .array(
        z.object({
          id: z.string().regex(/^[a-z][a-z0-9-]*$/),
          label: z.string().min(1),
          requiredColumns: z.array(z.string().min(1)).min(1),
        }),
      )
      .optional(),
    browseFields: z
      .array(
        z.object({
          key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]*$/),
          label: z.string().min(1),
          type: z.enum(['text', 'number', 'date']),
          format: z
            .enum([
              'number',
              'percent',
              'rating5',
              'rating10',
              'seconds',
              'minutes',
              'money',
              'db',
              'bpm',
            ])
            .optional(),
          filterable: z.boolean(),
          rating: z
            .object({
              provider: z.string().min(1),
              compact: z.boolean().optional(),
              shortLabel: z.string().min(1).max(20).optional(),
              scale: z.number().finite().positive(),
              votesKey: z
                .string()
                .regex(/^[a-zA-Z][a-zA-Z0-9_.-]*$/)
                .optional(),
              iconUrl: z
                .string()
                .max(32768)
                .refine(
                  (value) =>
                    /^data:image\/(?:png|webp|gif|x-icon);base64,[A-Za-z0-9+/]+={0,2}$/.test(
                      value,
                    ) ||
                    (z.string().url().safeParse(value).success &&
                      value.startsWith('https://')),
                  'Rating icons must be HTTPS URLs or embedded raster images',
                )
                .optional(),
            })
            .optional(),
        }),
      )
      .optional(),
  })
  .superRefine((manifest, context) => {
    if (manifest.localWorkerRequired) {
      if (!manifest.localWorker || manifest.localWorkerDefaultMode) {
        context.addIssue({
          code: 'custom',
          path: ['localWorkerRequired'],
          message:
            'Local-only execution requires a worker policy and no switchable mode',
        })
      }
      const limits = manifest.rateLimit
      if (
        limits.concurrentRequests ||
        limits.fixedWindow ||
        (limits.requestBudget?.period ?? 'hour') !== 'hour'
      ) {
        context.addIssue({
          code: 'custom',
          path: ['rateLimit'],
          message:
            'Local-only execution requires a serial worker-compatible rate limit',
        })
      }
    }
    if (manifest.localWorkerDefaultMode && !manifest.localWorker) {
      context.addIssue({
        code: 'custom',
        path: ['localWorkerDefaultMode'],
        message: 'A local worker default mode requires a local worker policy',
      })
    }
    const keys = (manifest.browseFields ?? []).map((field) => field.key)
    if (
      new Set(keys).size !== keys.length ||
      keys.some((key) => !key.startsWith(`plugin.${manifest.id}.`))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['browseFields'],
        message: 'Browse keys must be unique and namespaced with plugin.<id>.',
      })
    }
    if (
      new Set(manifest.secrets.map((secret) => secret.key)).size !==
      manifest.secrets.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['secrets'],
        message: 'Credential keys must be unique',
      })
    }
  })

export function isMediaProviderPlugin(
  value: unknown,
): value is MediaProviderPlugin {
  if (typeof value !== 'object' || value === null || !('manifest' in value))
    return false
  const manifest = MediaPluginManifestSchema.safeParse(value.manifest)
  if (!manifest.success) return false
  for (const key of [
    'testConnection',
    'scrapeMediaItem',
    'fetchAlbumCollectionPage',
    'verifyAlbumCollectionMatch',
    'scrapeArtist',
    'searchMatchCandidates',
    'importLegacyRecord',
    'importFileRecord',
    'sanitizeResponseCapture',
    'sanitizeNativeJsonResponseCapture',
    'readStoredCollections',
    'readStoredArtistTagReleaseSupport',
    'readStoredPersonalState',
  ]) {
    if (key in value && typeof Reflect.get(value, key) !== 'function')
      return false
  }
  if (
    manifest.data.bootstrapAlbumArtists &&
    (!manifest.data.mediaTypes.includes('album') ||
      !('scrapeArtist' in value) ||
      !('scrapeMediaItem' in value))
  )
    return false
  return true
}

export {
  sanitizeProviderResponseBody,
  sanitizeAccountResponseBody,
  accountCredentialKey,
  isNativeJsonResponse,
  isSafeNativeJsonResponse,
  containsSecret,
  scrubText,
  sensitiveKey,
} from './response-archive.js'
