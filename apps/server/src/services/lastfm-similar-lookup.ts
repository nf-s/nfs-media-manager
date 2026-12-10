import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { JsonValue } from '@repo/schemas/common'
import { MusicBrainzIdSchema } from '@repo/schemas/musicbrainz-core'
import {
  MusicBrainzLocalRecordingLookupInputSchema,
  type MusicBrainzLocalRecordingIdentifiers,
  type MusicBrainzLocalRecordingLookupInput,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import { spotifyTrackUri } from '@repo/schemas/playback-items'
import { SONOVAULT_SIMILAR_LOOKUP_TASK } from '@repo/schemas/sonovault'
import {
  spotifyTrackSearchQuery,
  type SpotifyTrackSearchCandidate,
} from '@repo/schemas/spotify-track-search'
import {
  LASTFM_SIMILAR_LIMIT,
  LASTFM_SIMILAR_MATCH_LIMIT,
  LastfmSuggestionSchema,
  SPOTIFY_SIMILAR_LOOKUP_TASK,
  SpotifyCodeMatchSchema,
  TIDAL_SIMILAR_LIMIT,
  type LastfmMusicBrainzOutcome,
  type LastfmSimilarItem,
  type LastfmSpotifySource,
  type LastfmSuggestion,
  type SpotifyCodeMatch,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { validIsrc } from '@/lib/isrc'
import { createStableId } from '@/lib/media-utils'
import { libraryTrack, mediaItem, tidalSimilar } from '@/schemas/db'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import {
  prepareSpotifyCatalogTrackSearch,
  runSpotifyCatalogSearches,
} from './manual-add'
import { lookupMusicBrainzLocalRecordings } from './musicbrainz-local/lookup'
import { searchSpotifyCatalogTracks } from './provider-search-task-replay'
import { storedSpotifyCodeMatch } from './similar-playback-match'
import {
  spotifyLookups,
  type MappedLastfmItem,
} from './similar-library-matches'
import {
  SimilarTrackCheckSchema,
  mapSimilarTracksThroughSonovault,
  type SimilarTrackCheck,
} from './sonovault-similar-lookup'
import {
  searchSimilarCode,
  storeSpotifyCodeLookup,
} from './spotify-similar-lookup'
import {
  spotifySearchHasAlternateVersion,
  spotifySearchMatchesSource,
  type RecordingEvidence,
} from './spotify-track-search-evidence'
import { SPOTIFY_MISS_RETRY_MS, spotifyLookupDue } from './tidal-similar'

/** The activity of a Last.fm read while it asks the local MusicBrainz. */
export const MUSICBRAINZ_SIMILAR_STAGE =
  'Looking up similar tracks in MusicBrainz'
/** The activity of a read or lookup while it asks Sonovault. */
export const SONOVAULT_SIMILAR_STAGE =
  'Matching similar tracks through Sonovault'

type Reader = Pick<typeof db, 'select'>

/** The local MusicBrainz lookup's deadline in a Read, and in the queued retry. */
export const LASTFM_MUSICBRAINZ_READ_TIMEOUT_MS = 2_500
export const LASTFM_MUSICBRAINZ_RETRY_TIMEOUT_MS = 15_000
/** Lengths within this many milliseconds are the same recording's. */
const LENGTH_TOLERANCE_MS = 3_000
/** Spotify durations within this many seconds settle several results. */
const DURATION_TIE_SEC = 3
/** Sonovault resolves at most this many of a Last.fm page's ISRCs a request. */
export const SONOVAULT_BATCH = TIDAL_SIMILAR_LIMIT

const ID_METHODS: ReadonlySet<string> = new Set([
  'mbid',
  'mbid-redirect',
  'track',
  'track-redirect',
])

/** What a lookup of a suggestion is made from. */
type LookupTarget = Pick<
  LastfmSuggestion,
  'title' | 'artists' | 'mbid' | 'durationSec'
>

const itemId = z.string().trim().min(1).max(200)
const originJobId = z.string().min(1).max(200)

/**
 * A Last.fm suggestion queued for a Spotify search, in Last.fm's order: its
 * path, name, MBID and a duration that only breaks ties (MusicBrainz's length
 * when known, else Last.fm's). With `isrc` it is searched by that ISRC, which
 * Sonovault did not map or could not be asked about; with `retry`
 * MusicBrainz ran out of time for it in the Read, so it is looked up once
 * more first; otherwise it is searched by name.
 */
const SearchEntrySchema = LastfmSuggestionSchema.pick({
  lastfmPath: true,
  title: true,
  artists: true,
  durationSec: true,
  mbid: true,
}).extend({
  isrc: z.string().trim().min(1).max(40).optional(),
  retry: z.literal(true).optional(),
})
export type SearchEntry = z.infer<typeof SearchEntrySchema>

/**
 * Who queued a lookup job: a Last.fm read (`lastfm`), whose jobs its list
 * follows, or an Explore Match click (`explore`, SIMILAR-24), whose jobs
 * neither list follows. A click's jobs share a fresh ID of their own as
 * `originJobId`, since no job queued them.
 */
const LookupFlavourSchema = z.enum(['lastfm', 'explore'])
type LookupFlavour = z.infer<typeof LookupFlavourSchema>

const LastfmSpotifyLookupParamsSchema = z
  .object({
    similarProvider: LookupFlavourSchema,
    kind: z.literal('track'),
    itemId,
    originJobId,
    /** ISRCs a queued Sonovault batch did not map, in its order. */
    codes: z
      .array(z.string().trim().min(1).max(40))
      .max(LASTFM_SIMILAR_MATCH_LIMIT)
      .default([]),
    /** A Read's suggestions to search, in Last.fm's order. */
    searches: z
      .array(SearchEntrySchema)
      .max(LASTFM_SIMILAR_MATCH_LIMIT)
      .default([]),
  })
  .refine((params) => params.codes.length + params.searches.length > 0, {
    message: 'Nothing to look up on Spotify.',
  })
const LastfmSpotifyLookupOptionsSchema = LastfmSpotifyLookupParamsSchema.and(
  z.object({ groupKey: z.string().min(1) }),
)

const LastfmSonovaultLookupParamsSchema = z.object({
  similarProvider: LookupFlavourSchema,
  kind: z.literal('track'),
  itemId,
  originJobId,
  batch: z.number().int().nonnegative(),
  tracks: z.array(SimilarTrackCheckSchema).min(1).max(SONOVAULT_BATCH),
})
const LastfmSonovaultLookupOptionsSchema =
  LastfmSonovaultLookupParamsSchema.extend({ groupKey: z.string().min(1) })

const firstIsrc = (recording: MusicBrainzLocalRecordingIdentifiers) =>
  validIsrc(recording.isrcs[0])
const firstSpotifyTrackId = (
  recording: MusicBrainzLocalRecordingIdentifiers,
) => {
  const [id] = recording.spotifyTrackIds
  return id && spotifyTrackUri(id) ? id : null
}
const hasCode = (recording: MusicBrainzLocalRecordingIdentifiers) =>
  firstIsrc(recording) !== null || firstSpotifyTrackId(recording) !== null
const lengthSec = (lengthMs: number | null) =>
  lengthMs === null ? null : Math.round(lengthMs / 1000)

/** Every length is known and they lie within the tolerance of each other. */
function lengthsAgree(
  recordings: readonly MusicBrainzLocalRecordingIdentifiers[],
) {
  const lengths = recordings.flatMap(({ lengthMs }) =>
    lengthMs === null ? [] : [lengthMs],
  )
  return (
    lengths.length === recordings.length &&
    lengths.length > 0 &&
    Math.max(...lengths) - Math.min(...lengths) <= LENGTH_TOLERANCE_MS
  )
}

const preferCoded = (
  recordings: readonly MusicBrainzLocalRecordingIdentifiers[],
) => recordings.find(hasCode) ?? recordings[0]

type RecordingChoice =
  | { status: 'matched'; recording: MusicBrainzLocalRecordingIdentifiers }
  | { status: 'unmatched' | 'ambiguous' | 'skipped' }

/**
 * The suggestion's recording among those the lookup answered (SIMILAR-14).
 * A recording found by its MBID is the suggestion's; a name match with a
 * code stands in for one without only when both lengths are known and
 * agree. Without an ID match, one name match is accepted; several only when
 * the list is complete and their lengths agree, or else when the ones near
 * Last.fm's duration agree. Last.fm's duration never rejects a match.
 */
export function chooseLastfmRecording(
  result: Extract<
    MusicBrainzLocalRecordingLookupResult,
    { status: 'ok' }
  >['results'][number],
  durationSec: number | null,
): RecordingChoice {
  if (result.outcome !== 'matched') return { status: result.outcome }
  const byId = result.recordings.filter(({ method }) => ID_METHODS.has(method))
  const named = result.recordings.filter(
    ({ method }) => !ID_METHODS.has(method),
  )
  const [own] = byId
  if (own) {
    if (hasCode(own)) return { status: 'matched', recording: own }
    const ownLength = own.lengthMs
    const alternative =
      ownLength === null
        ? undefined
        : named.find(
            (recording) =>
              hasCode(recording) &&
              recording.lengthMs !== null &&
              Math.abs(recording.lengthMs - ownLength) <= LENGTH_TOLERANCE_MS,
          )
    return { status: 'matched', recording: alternative ?? own }
  }
  const [only] = named
  if (!only) return { status: 'unmatched' }
  if (named.length === 1) return { status: 'matched', recording: only }
  const agreed = !result.truncated && lengthsAgree(named) && preferCoded(named)
  if (agreed) return { status: 'matched', recording: agreed }
  if (durationSec) {
    const near = named.filter(
      ({ lengthMs }) =>
        lengthMs !== null &&
        Math.abs(lengthMs - durationSec * 1000) <= LENGTH_TOLERANCE_MS,
    )
    const settled = lengthsAgree(near) && preferCoded(near)
    if (settled) return { status: 'matched', recording: settled }
  }
  return { status: 'ambiguous' }
}

/**
 * The lookup input of one suggestion: its MBID when Last.fm gave a valid one,
 * and its first artist and title when both fit the lookup's limits. Null
 * when it has neither, so a malformed name never makes the lookup throw.
 */
function lookupInput(
  target: LookupTarget,
  key: string,
): MusicBrainzLocalRecordingLookupInput | null {
  const mbid = MusicBrainzIdSchema.safeParse(target.mbid).data
  const id = mbid === undefined ? {} : { mbid }
  const named = MusicBrainzLocalRecordingLookupInputSchema.safeParse({
    key,
    ...id,
    artist: target.artists[0],
    title: target.title,
  })
  if (named.success) return named.data
  const byId = MusicBrainzLocalRecordingLookupInputSchema.safeParse({
    key,
    ...id,
  })
  return byId.success ? byId.data : null
}

/**
 * Looks the targets up in the local MusicBrainz database in one call and
 * returns each one's outcome by its position. A target with nothing to look
 * up has none. The lookup never throws for the caller: a failure is
 * `unavailable` like a runtime without the database.
 */
export async function lookupLastfmRecordings(
  targets: readonly LookupTarget[],
  timeoutMs: number,
  now = new Date(),
): Promise<Map<number, LastfmMusicBrainzOutcome>> {
  const outcomes = new Map<number, LastfmMusicBrainzOutcome>()
  const inputs = targets.flatMap(
    (target, index) => lookupInput(target, String(index)) ?? [],
  )
  if (!inputs.length) return outcomes
  let answer: MusicBrainzLocalRecordingLookupResult
  try {
    answer = await lookupMusicBrainzLocalRecordings(inputs, { timeoutMs })
  } catch {
    answer = { status: 'unavailable', reason: 'error', retryAfterMs: null }
  }
  const at = now.toISOString()
  if (answer.status === 'unavailable') {
    for (const { key } of inputs)
      outcomes.set(Number(key), {
        status: 'unavailable',
        at,
        reason: answer.reason,
      })
    return outcomes
  }
  for (const result of answer.results) {
    const index = Number(result.key)
    const target = targets[index]
    if (!target) continue
    const choice = chooseLastfmRecording(result, target.durationSec)
    outcomes.set(
      index,
      choice.status === 'matched'
        ? {
            status: 'matched',
            at,
            recordingMbid: choice.recording.mbid,
            method: choice.recording.method,
            lengthMs:
              choice.recording.lengthMs === null
                ? null
                : Math.max(0, choice.recording.lengthMs),
            isrc: firstIsrc(choice.recording),
            spotifyTrackId: firstSpotifyTrackId(choice.recording),
          }
        : { status: choice.status, at },
    )
  }
  return outcomes
}

/** The stored Spotify lookups a page of suggestions can use, by path and ISRC. */
async function readSpotifyRows(
  database: Reader,
  items: readonly Pick<LastfmSuggestion, 'lastfmPath' | 'musicbrainz'>[],
) {
  const isrcs = items.flatMap(({ musicbrainz }) =>
    musicbrainz?.status === 'matched' && musicbrainz.isrc
      ? [musicbrainz.isrc]
      : [],
  )
  const [byPath, byIsrc] = await Promise.all([
    spotifyLookups(
      database,
      'lastfm',
      items.map(({ lastfmPath }) => lastfmPath),
    ),
    spotifyLookups(database, 'track', [...new Set(isrcs)]),
  ])
  return { byPath, byIsrc }
}
type SpotifyRows = Awaited<ReturnType<typeof readSpotifyRows>>

const trackPlays = (item: Pick<MappedLastfmItem, 'trackSpotifyId'>) =>
  spotifyTrackUri(item.trackSpotifyId) !== undefined

type SpotifyMapping = Pick<
  LastfmSimilarItem,
  'state' | 'spotify' | 'spotifySource'
>

/**
 * How one mapped suggestion plays (SIMILAR-17), with no request: a library
 * track with a Spotify ID as it is; then the owner's choice, which also wins
 * over a catalog track the suggestion maps to by name; then a catalog track
 * with a Spotify ID; otherwise the first of the lookup of its MusicBrainz
 * ISRC, its MusicBrainz Spotify track ID and the search by its name.
 */
function spotifyMapping(
  item: MappedLastfmItem,
  rows: SpotifyRows,
): SpotifyMapping {
  const inLibrary = item.library !== null
  const byPath = rows.byPath.get(item.lastfmPath)
  const manual =
    byPath?.source === 'manual' ? storedSpotifyCodeMatch(byPath) : null
  if (trackPlays(item) && (inLibrary || !manual))
    return {
      state: inLibrary ? 'library' : 'spotify',
      spotify: null,
      spotifySource: null,
    }
  const outcome =
    item.musicbrainz?.status === 'matched' ? item.musicbrainz : null
  const byIsrc = outcome?.isrc ? rows.byIsrc.get(outcome.isrc) : undefined
  const musicbrainz = outcome?.spotifyTrackId
    ? SpotifyCodeMatchSchema.safeParse({
        spotifyId: outcome.spotifyTrackId,
        url: `https://open.spotify.com/track/${outcome.spotifyTrackId}`,
        title: item.title,
        artists: item.artists,
        albumName: null,
        spotifyAlbumId: null,
        artworkUrl: null,
        durationSec: lengthSec(outcome.lengthMs),
        trackCount: null,
      }).data
    : undefined
  const candidates: [
    SpotifyCodeMatch | null | undefined,
    LastfmSpotifySource,
  ][] = [
    [manual, 'manual'],
    [
      storedSpotifyCodeMatch(byIsrc),
      byIsrc?.source === 'sonovault' ? 'sonovault' : 'spotify',
    ],
    [musicbrainz, 'musicbrainz'],
    [
      byPath?.source === 'manual' ? null : storedSpotifyCodeMatch(byPath),
      'spotify',
    ],
  ]
  for (const [spotify, spotifySource] of candidates)
    if (spotify)
      return {
        state: inLibrary ? 'library' : 'spotify',
        spotify,
        spotifySource,
      }
  const missed =
    (byPath !== undefined && byPath.spotifyId === null) ||
    (byIsrc !== undefined && byIsrc.spotifyId === null)
  return {
    state: inLibrary ? 'library' : missed ? 'none' : 'unsearched',
    spotify: null,
    spotifySource: null,
  }
}

/** How each mapped suggestion of a page plays, with no request. */
export async function mapLastfmSpotify(
  database: Reader,
  items: readonly MappedLastfmItem[],
): Promise<SpotifyMapping[]> {
  if (!items.length) return []
  const rows = await readSpotifyRows(database, items)
  return items.map((item) => spotifyMapping(item, rows))
}

/** A Spotify search result as a stored Spotify match. */
export function spotifyCodeMatchFromCandidate(
  candidate: SpotifyTrackSearchCandidate,
): SpotifyCodeMatch | null {
  return (
    SpotifyCodeMatchSchema.safeParse({
      spotifyId: candidate.spotifyTrackId,
      url: candidate.spotifyUrl,
      title: candidate.title,
      artists: candidate.artists,
      artistCredits: candidate.artistCredits,
      albumName: candidate.albumName,
      spotifyAlbumId: candidate.spotifyAlbumId,
      artworkUrl: candidate.artworkUrl,
      durationSec: candidate.durationSec,
      trackCount: null,
    }).data ?? null
  )
}

/**
 * The one Spotify result a name search links for a suggestion, by the
 * automatic rule of the Spotify track search: a result compatible with the
 * suggestion as a standalone Last.fm track, with no sign of another version.
 * Several compatible results are settled only when exactly one is within
 * three seconds of `durationSec`; otherwise none links.
 */
export function chooseLastfmSpotifyCandidate(
  suggestion: Pick<LastfmSuggestion, 'title' | 'artists'>,
  candidates: readonly SpotifyTrackSearchCandidate[],
  durationSec: number | null,
): SpotifyTrackSearchCandidate | null {
  const evidence: RecordingEvidence = {
    title: suggestion.title,
    spotify_track_id: null,
    has_manual_overrides: false,
    artists: suggestion.artists,
    artist_credits: [],
    track_ids: [],
    spotify_url: null,
    isrc: null,
    durations: [],
    position_titles: [],
    album_ids: [],
    album_names: [],
    scrobbled_albums: [],
    standalone_lastfm: true,
    scrobbles: [],
  }
  const all = [...candidates]
  const compatible = all.filter(
    (candidate) =>
      spotifySearchMatchesSource(evidence, candidate) &&
      !spotifySearchHasAlternateVersion(evidence, candidate, all),
  )
  const [only] = compatible
  if (compatible.length === 1 && only) return only
  if (!durationSec) return null
  const near = compatible.filter(
    (candidate) =>
      candidate.durationSec > 0 &&
      Math.abs(candidate.durationSec - durationSec) <= DURATION_TIE_SEC,
  )
  const [settled] = near
  return near.length === 1 && settled ? settled : null
}

async function requireSeedTrack(id: string) {
  const [item] = await db
    .select({ id: mediaItem.id })
    .from(mediaItem)
    .innerJoin(libraryTrack, eq(libraryTrack.mediaItemId, mediaItem.id))
    .where(and(eq(mediaItem.id, id), eq(mediaItem.mediaType, 'track')))
  if (!item)
    throw new ServerError({ statusCode: 404, message: 'Item not found.' })
}

/**
 * The Spotify lookup a Last.fm read or one of its Sonovault jobs queues. Its
 * group is its origin job, so neither swallows the other's suggestions.
 */
export async function prepareLastfmSpotifyLookup(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const params = LastfmSpotifyLookupParamsSchema.parse(input)
  await requireSeedTrack(params.itemId)
  await prepareSpotifyCatalogTrackSearch(userId)
  return {
    ...params,
    groupKey: createStableId(
      SPOTIFY_SIMILAR_LOOKUP_TASK,
      JSON.stringify([
        userId,
        params.similarProvider,
        params.itemId,
        params.originJobId,
      ]),
    ),
  }
}

/** A further batch of a Last.fm page's ISRCs for Sonovault (SIMILAR-15). */
export async function prepareLastfmSonovaultLookup(
  userId: string | null,
  input: Record<string, unknown>,
) {
  const params = LastfmSonovaultLookupParamsSchema.parse(input)
  await requireSeedTrack(params.itemId)
  return {
    ...params,
    groupKey: createStableId(
      SONOVAULT_SIMILAR_LOOKUP_TASK,
      JSON.stringify([
        userId,
        params.similarProvider,
        params.itemId,
        params.originJobId,
        params.batch,
      ]),
    ),
  }
}

/** Queues the Spotify lookup; the message says what was queued, or why not. */
async function queueSpotifyLookup(
  userId: string | null,
  input: {
    similarProvider: LookupFlavour
    itemId: string
    originJobId: string
    codes: readonly string[]
    searches?: readonly SearchEntry[]
  },
) {
  const count = input.codes.length + (input.searches?.length ?? 0)
  if (!count) return null
  try {
    await createTaskJob(SPOTIFY_SIMILAR_LOOKUP_TASK, userId, {
      taskOptions: {
        similarProvider: input.similarProvider,
        kind: 'track',
        itemId: input.itemId,
        originJobId: input.originJobId,
        codes: [...input.codes],
        searches: [...(input.searches ?? [])],
      },
    })
    return `${count} left for Spotify search.`
  } catch (error) {
    if (!(error instanceof ServerError)) throw error
    return `${count} not searched on Spotify: ${error.message}`
  }
}

/**
 * MusicBrainz ran out of time for the suggestion: it skipped its name, or the
 * whole call answered nothing before the deadline. Asked once more, with the
 * long deadline, before a Spotify search.
 */
const outOfTime = (outcome: LastfmMusicBrainzOutcome | undefined) =>
  outcome?.status === 'skipped' ||
  (outcome?.status === 'unavailable' && outcome.reason === 'timeout')

const recentlyLookedUp = (outcome: LastfmMusicBrainzOutcome, now: Date) =>
  (outcome.status === 'matched' ||
    outcome.status === 'unmatched' ||
    outcome.status === 'ambiguous') &&
  now.getTime() - new Date(outcome.at).getTime() <= SPOTIFY_MISS_RETRY_MS

const searchEntry = (
  item: LastfmSuggestion,
  durationSec: number | null,
): SearchEntry => ({
  lastfmPath: item.lastfmPath,
  title: item.title,
  artists: item.artists.slice(0, 1),
  durationSec,
  ...(item.mbid ? { mbid: item.mbid } : {}),
})

export type LastfmLookupPlan = {
  /** The ISRCs to send to Sonovault, each once, in Last.fm's order. */
  sonovault: SimilarTrackCheck[]
  /**
   * Every suggestion the Spotify job may search, in Last.fm's order: by the
   * ISRC sent to Sonovault should it not map it, else by name.
   */
  searches: SearchEntry[]
  /** The suggestions with a lookup planned, by their own ISRC or name. */
  paths: Set<string>
}

/**
 * The paid lookups of mapped suggestions (SIMILAR-15, SIMILAR-16), with no
 * request. A suggestion that plays costs nothing. A matched MusicBrainz ISRC
 * whose lookup is due goes to Sonovault, once per ISRC, with the Spotify
 * search by that ISRC as its fallback; `planned` ISRCs are already sent and
 * cover the suggestions that carry them. With `retryOutOfTime` a suggestion
 * MusicBrainz ran out of time for is asked again in the Spotify job first;
 * otherwise, like any other, it is searched by name when that is due and its
 * title has something to search by.
 */
export async function planLastfmLookups(
  database: Reader,
  items: readonly MappedLastfmItem[],
  options: {
    now: Date
    retryOutOfTime: boolean
    planned?: ReadonlySet<string>
  },
): Promise<LastfmLookupPlan> {
  const { now } = options
  const rows = await readSpotifyRows(database, items)
  const sonovault: SimilarTrackCheck[] = []
  const searches: SearchEntry[] = []
  const isrcs = new Set(options.planned)
  const seen = new Set(options.planned)
  const paths = new Set<string>()
  for (const item of items) {
    if (trackPlays(item) || spotifyMapping(item, rows).spotify) continue
    const outcome = item.musicbrainz
    const matched = outcome?.status === 'matched' ? outcome : null
    const durationSec = lengthSec(matched?.lengthMs ?? null) ?? item.durationSec
    if (matched?.isrc) {
      if (
        !seen.has(matched.isrc) &&
        spotifyLookupDue(rows.byIsrc.get(matched.isrc), now)
      ) {
        sonovault.push({
          code: matched.isrc,
          title: item.title,
          durationSec: lengthSec(matched.lengthMs),
        })
        searches.push({ ...searchEntry(item, durationSec), isrc: matched.isrc })
        isrcs.add(matched.isrc)
      }
      seen.add(matched.isrc)
      if (isrcs.has(matched.isrc)) paths.add(item.lastfmPath)
      continue
    }
    if (options.retryOutOfTime && outOfTime(outcome)) {
      searches.push({ ...searchEntry(item, item.durationSec), retry: true })
      paths.add(item.lastfmPath)
      continue
    }
    // The Spotify job makes no search for a name with nothing to search by.
    if (
      spotifyTrackSearchQuery(item.title, item.artists[0] ?? '') &&
      spotifyLookupDue(rows.byPath.get(item.lastfmPath), now)
    ) {
      searches.push(searchEntry(item, durationSec))
      paths.add(item.lastfmPath)
    }
  }
  return { sonovault, searches, paths }
}

export type LastfmSuggestionLookup = {
  /** The suggestions with what MusicBrainz said about each. */
  items: LastfmSuggestion[]
  message: string | null
  options: Record<string, JsonValue>
}

/**
 * Identifies a Read's suggestions for playback (SIMILAR-14 to SIMILAR-16).
 * Suggestions that already play cost nothing. The rest are looked up in the
 * local MusicBrainz database, the first 100 positions in one call and the
 * later ones in the time left; one looked up in the last 30 days keeps that
 * answer. Only the first 100 positions go on to paid lookups: ISRCs with no
 * Spotify lookup due go to Sonovault, the first 20 in this request with the
 * response stored on this job, the rest as queued Sonovault jobs; Sonovault's
 * misses, suggestions with no ISRC and those MusicBrainz ran out of time for
 * go to one queued Spotify lookup. Null when the job stopped.
 */
export async function lookUpLastfmSuggestions(
  context: TaskJobContext,
  input: {
    itemId: string
    mapped: readonly MappedLastfmItem[]
    previous: readonly LastfmSuggestion[]
  },
): Promise<LastfmSuggestionLookup | null> {
  const now = new Date()
  const earlier = new Map<string, LastfmMusicBrainzOutcome>()
  for (const { lastfmPath, musicbrainz } of input.previous)
    if (musicbrainz) earlier.set(lastfmPath, musicbrainz)
  const carried = input.mapped.map((item) => {
    const musicbrainz = earlier.get(item.lastfmPath)
    return musicbrainz ? { ...item, musicbrainz } : item
  })
  const known = await readSpotifyRows(db, carried)
  const pending = carried.flatMap((item, index) => {
    const outcome = item.musicbrainz
    if (spotifyMapping(item, known).spotify || trackPlays(item)) return []
    return outcome && recentlyLookedUp(outcome, now) ? [] : [index]
  })
  await context.assertActive()
  if (pending.length) await context.activity(MUSICBRAINZ_SIMILAR_STAGE)
  const lookedUp = new Map<number, LastfmMusicBrainzOutcome>()
  const sent = new Set<number>()
  const startedAt = Date.now()
  for (const [call, batch] of [
    pending.filter((index) => index < LASTFM_SIMILAR_MATCH_LIMIT),
    pending.filter((index) => index >= LASTFM_SIMILAR_MATCH_LIMIT),
  ].entries()) {
    // The first call has the whole deadline; the second what is left of it.
    const timeoutMs =
      call === 0
        ? LASTFM_MUSICBRAINZ_READ_TIMEOUT_MS
        : LASTFM_MUSICBRAINZ_READ_TIMEOUT_MS - (Date.now() - startedAt)
    if (!batch.length || timeoutMs <= 0) continue
    const answered = await lookupLastfmRecordings(
      batch.flatMap((index) => carried[index] ?? []),
      timeoutMs,
      now,
    )
    batch.forEach((index, position) => {
      sent.add(index)
      const outcome = answered.get(position)
      if (outcome) lookedUp.set(index, outcome)
    })
  }
  // A suggestion sent again loses its earlier answer, whatever comes back.
  const items: MappedLastfmItem[] = carried.map((item, index) =>
    sent.has(index) ? { ...item, musicbrainz: lookedUp.get(index) } : item,
  )
  const counts = new Map<string, number>()
  for (const outcome of lookedUp.values())
    counts.set(outcome.status, (counts.get(outcome.status) ?? 0) + 1)
  const unavailable = [...lookedUp.values()].find(
    (outcome) => outcome.status === 'unavailable',
  )

  // Later positions keep only what the library and MusicBrainz know.
  const { sonovault, searches: planned } = await planLastfmLookups(
    db,
    items.slice(0, LASTFM_SIMILAR_MATCH_LIMIT),
    { now, retryOutOfTime: true },
  )

  const userId = context.requestedByUserId
  // The ISRCs Sonovault did not map or could not be asked about.
  const spotifyCodes: string[] = []
  const messages: string[] = []
  let options: Record<string, JsonValue> = {}
  const inRequest = sonovault.slice(0, SONOVAULT_BATCH)
  const later = sonovault.slice(SONOVAULT_BATCH)
  let sonovaultAnswered = false
  if (inRequest.length) {
    await context.activity(SONOVAULT_SIMILAR_STAGE)
    try {
      const mapping = await mapSimilarTracksThroughSonovault(
        {
          jobId: context.jobId,
          jobProvider: 'lastfm',
          assertActive: context.assertActive,
          isActive: context.isActive,
          ...(context.maxSlotWaitMs === undefined
            ? {}
            : { maxSlotWaitMs: context.maxSlotWaitMs }),
        },
        {
          userId,
          itemId: input.itemId,
          tracks: inRequest,
          queueSpotify: async (codes) => {
            spotifyCodes.push(...codes)
            return null
          },
        },
      )
      if (!mapping) return null
      sonovaultAnswered = mapping.credits !== null
      messages.push(mapping.message)
      options = { sonovault: mapping.summary, ...mapping.credits }
    } catch (error) {
      // The Last.fm read stands when the Sonovault step fails.
      if (!(await context.isActive())) return null
      const reason = error instanceof Error ? error.message : 'unknown error'
      messages.push(`Sonovault lookup failed (${reason}).`)
      options = { sonovault: { sent: 0, mapped: 0 } }
      spotifyCodes.push(...inRequest.map(({ code }) => code))
    }
  }
  for (let start = 0; start < later.length; start += SONOVAULT_BATCH) {
    const tracks = later.slice(start, start + SONOVAULT_BATCH)
    if (!sonovaultAnswered) {
      spotifyCodes.push(...tracks.map(({ code }) => code))
      continue
    }
    try {
      await createTaskJob(SONOVAULT_SIMILAR_LOOKUP_TASK, userId, {
        taskOptions: {
          similarProvider: 'lastfm',
          kind: 'track',
          itemId: input.itemId,
          originJobId: context.jobId,
          batch: start / SONOVAULT_BATCH,
          tracks,
        },
      })
      messages.push(`${tracks.length} queued for Sonovault.`)
    } catch (error) {
      if (!(error instanceof ServerError)) throw error
      spotifyCodes.push(...tracks.map(({ code }) => code))
    }
  }
  const searchedIsrcs = new Set(spotifyCodes)
  const spotify = await queueSpotifyLookup(userId, {
    similarProvider: 'lastfm',
    itemId: input.itemId,
    originJobId: context.jobId,
    codes: [],
    searches: planned.filter(
      ({ isrc }) => isrc === undefined || searchedIsrcs.has(isrc),
    ),
  })
  if (spotify) messages.push(spotify)
  const lookedUpCount = lookedUp.size
  return {
    items: items.map((item) => LastfmSuggestionSchema.parse(item)),
    message:
      [
        lookedUpCount
          ? unavailable?.status === 'unavailable'
            ? `MusicBrainz not used: ${unavailable.reason}.`
            : `Looked up ${lookedUpCount} in MusicBrainz: ${counts.get('matched') ?? 0} matched.`
          : null,
        ...messages,
      ]
        .filter(Boolean)
        .join(' ') || null,
    options: {
      ...options,
      ...(lookedUpCount
        ? {
            musicbrainz: {
              sent: lookedUpCount,
              ...Object.fromEntries(counts),
              ...(unavailable?.status === 'unavailable'
                ? { reason: unavailable.reason }
                : {}),
            },
          }
        : {}),
    },
  }
}

/** Writes the retried MusicBrainz answers onto the stored page, where still out of time. */
async function storeRetriedOutcomes(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  id: string,
  outcomes: ReadonlyMap<string, LastfmMusicBrainzOutcome>,
) {
  if (!outcomes.size) return
  const [page] = await tx
    .select({ items: tidalSimilar.items, readAt: tidalSimilar.readAt })
    .from(tidalSimilar)
    .where(
      and(
        eq(tidalSimilar.mediaItemId, id),
        eq(tidalSimilar.provider, 'lastfm'),
      ),
    )
    .for('update')
  const items = z
    .array(LastfmSuggestionSchema)
    .max(LASTFM_SIMILAR_LIMIT)
    .safeParse(page?.items)
  if (!page || !items.success) return
  let changed = false
  const updated = items.data.map((item) => {
    const outcome = outcomes.get(item.lastfmPath)
    if (!outcome || !outOfTime(item.musicbrainz)) return item
    changed = true
    return { ...item, musicbrainz: outcome }
  })
  if (!changed) return
  await tx
    .update(tidalSimilar)
    .set({ items: updated })
    .where(
      and(
        eq(tidalSimilar.mediaItemId, id),
        eq(tidalSimilar.provider, 'lastfm'),
        eq(tidalSimilar.readAt, page.readAt),
      ),
    )
}

/**
 * The queued Spotify lookup of a Last.fm page (SIMILAR-16). Suggestions
 * MusicBrainz ran out of time for in the Read are looked up once more with a
 * longer deadline: one with a Spotify track ID needs no request, one with an
 * ISRC is searched by it. Then each suggestion is searched in Last.fm's
 * order, one request each: by its ISRC as a TIDAL suggestion's is, or else by
 * its name, storing the hit or miss by its Last.fm path. What another lookup
 * answered since the job was queued is not searched again.
 */
export async function runLastfmSpotifyLookup(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = LastfmSpotifyLookupOptionsSchema.parse(input)
    const now = new Date()
    await context.assertActive()
    const retried = new Map<string, LastfmMusicBrainzOutcome>()
    const retries = options.searches.filter(({ retry }) => retry)
    if (retries.length) {
      await context.activity(MUSICBRAINZ_SIMILAR_STAGE)
      const outcomes = await lookupLastfmRecordings(
        retries,
        LASTFM_MUSICBRAINZ_RETRY_TIMEOUT_MS,
        now,
      )
      retries.forEach((entry, index) => {
        const outcome = outcomes.get(index)
        if (outcome) retried.set(entry.lastfmPath, outcome)
      })
      // Stored before any search, so a job cut short keeps these answers and
      // what it found by their ISRCs still maps to the suggestions.
      await context.assertActive()
      await db.transaction((tx) =>
        storeRetriedOutcomes(tx, options.itemId, retried),
      )
    }
    type Step = { code: string } | { entry: SearchEntry }
    const steps: Step[] = options.codes.map((code) => ({ code }))
    for (const entry of options.searches) {
      if (!entry.retry) {
        steps.push(entry.isrc ? { code: entry.isrc } : { entry })
        continue
      }
      const outcome = retried.get(entry.lastfmPath)
      const matched = outcome?.status === 'matched' ? outcome : null
      if (matched?.spotifyTrackId) continue
      steps.push(
        matched?.isrc
          ? { code: matched.isrc }
          : {
              entry: {
                ...entry,
                durationSec:
                  lengthSec(matched?.lengthMs ?? null) ?? entry.durationSec,
              },
            },
      )
    }
    await context.assertActive()
    const valid = steps.flatMap((step): Step[] => {
      if (!('code' in step)) return [step]
      const code = validIsrc(step.code)
      return code ? [{ code }] : []
    })
    const [byIsrc, byPath] = await Promise.all([
      spotifyLookups(db, 'track', [
        ...new Set(valid.flatMap((step) => ('code' in step ? step.code : []))),
      ]),
      spotifyLookups(
        db,
        'lastfm',
        valid.flatMap((step) => ('entry' in step ? step.entry.lastfmPath : [])),
      ),
    ])
    const seen = new Set<string>()
    const due = valid.filter((step) => {
      const key =
        'code' in step ? `isrc:${step.code}` : `path:${step.entry.lastfmPath}`
      if (seen.has(key)) return false
      seen.add(key)
      return 'code' in step
        ? spotifyLookupDue(byIsrc.get(step.code), now)
        : spotifyLookupDue(byPath.get(step.entry.lastfmPath), now)
    })
    const total = due.length
    let found = 0
    let searched = 0
    const progress = async () =>
      context.activity('Searching Spotify for similar items', {
        done: searched,
        total,
        unit: 'items',
      })
    if (total) {
      await progress()
      await runSpotifyCatalogSearches(
        context.requestedByUserId,
        context.jobId,
        SPOTIFY_SIMILAR_LOOKUP_TASK,
        context.assertActive,
        async (search) => {
          for (const step of due) {
            if ('code' in step) {
              const match = await searchSimilarCode(context, search, {
                kind: 'track',
                itemId: options.itemId,
                key: step.code,
                code: step.code,
              })
              searched += 1
              if (match) found += 1
              await progress()
              continue
            }
            const { entry } = step
            const query = spotifyTrackSearchQuery(
              entry.title,
              entry.artists[0] ?? '',
            )
            if (!query) continue
            const args = {
              query,
              ...(search.market ? { market: search.market } : {}),
            }
            const candidates = await searchSpotifyCatalogTracks(
              await search.request({ operation: 'track-search', args }),
              search.token,
              args,
            )
            const chosen = chooseLastfmSpotifyCandidate(
              entry,
              candidates,
              entry.durationSec,
            )
            const match = chosen ? spotifyCodeMatchFromCandidate(chosen) : null
            await context.assertActive()
            await storeSpotifyCodeLookup({
              kind: 'lastfm',
              key: entry.lastfmPath,
              match,
              jobId: context.jobId,
            })
            searched += 1
            if (match) found += 1
            await progress()
          }
        },
      )
    }
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'complete',
      message: [
        retried.size ? `Looked up ${retried.size} again in MusicBrainz.` : null,
        `Found ${found} of ${searched} on Spotify.`,
      ]
        .filter(Boolean)
        .join(' '),
      ...(total ? {} : { noProviderRequests: true }),
      options: {
        found,
        searched,
        ...(retried.size ? { musicbrainzRetried: retried.size } : {}),
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

/**
 * A queued Sonovault batch of a Last.fm page: maps its ISRCs as the Read
 * does and queues the Spotify search for its misses under its own job.
 */
export async function runLastfmSonovaultLookup(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = LastfmSonovaultLookupOptionsSchema.parse(input)
    await context.assertActive()
    await context.activity(SONOVAULT_SIMILAR_STAGE, {
      total: options.tracks.length,
      unit: 'tracks',
    })
    const mapping = await mapSimilarTracksThroughSonovault(context, {
      userId: context.requestedByUserId,
      itemId: options.itemId,
      tracks: options.tracks,
      queueSpotify: (codes) =>
        queueSpotifyLookup(context.requestedByUserId, {
          similarProvider: options.similarProvider,
          itemId: options.itemId,
          originJobId: context.jobId,
          codes,
        }),
    })
    if (!mapping) return { outcome: 'stopped' }
    return {
      outcome: 'complete',
      message: mapping.message,
      ...(mapping.credits ? {} : { noProviderRequests: true }),
      options: { ...mapping.summary, ...mapping.credits },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}
