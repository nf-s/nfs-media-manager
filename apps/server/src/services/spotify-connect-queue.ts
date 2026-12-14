import { z } from 'zod'
import {
  isProviderItemNotFoundError,
  ProviderRequestError,
} from '@repo/media-plugin-sdk'
import {
  CONNECT_LEFTOVER_LIMIT,
  PlayableItemSchema,
  SourceTrackSchema,
  type ConnectLeftover,
  type PlayableItem,
  type PlaybackSnapshot,
  type SavedPlayback,
  type SavedSource,
  type SourceTrack,
} from '@repo/schemas/playback'
import { ServerError } from '@/lib/error'
import { refillConnectSource } from './spotify-connect-source'
import {
  ConnectAlbumTrackSchema,
  ConnectTrackUriSchema,
  CONNECT_ALBUM_LIMIT,
  connectAlbumItemTrack,
  openSpotifyConnect,
  rejectedConnectAppend,
  type ConnectAlbumTrack,
  type ConnectQueueTrack,
  type SpotifyConnectTransport,
} from './spotify-connect-transport'

const OriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('context'), key: z.string().max(100).optional() }),
  z.object({ kind: z.literal('start'), key: z.string().max(100) }),
  z.object({ kind: z.literal('manual'), key: z.string().max(100) }),
  z.object({ kind: z.literal('source'), track: SourceTrackSchema }),
])
const OccurrenceSchema = z.object({
  item: PlayableItemSchema,
  marketUri: ConnectTrackUriSchema.optional(),
  origin: OriginSchema,
  albumTrack: ConnectAlbumTrackSchema.optional(),
  part: z.number().int().nonnegative().optional(),
  last: z.boolean().default(true),
})
type Occurrence = z.infer<typeof OccurrenceSchema>
type Origin = Occurrence['origin']

export const ConnectJournalSchema = z.object({
  run: z.string().nullable(),
  beganAt: z.number().nonnegative(),
  current: OccurrenceSchema.nullable(),
  context: z.array(OccurrenceSchema).max(CONNECT_ALBUM_LIMIT),
  contextAlbum: PlayableItemSchema.nullable().default(null),
  contextExpanded: z.boolean().default(false),
  contextUri: z.string().max(200).nullable().default(null),
  native: z.array(OccurrenceSchema).max(200),
  autoplay: z
    .array(
      z.object({
        uri: ConnectTrackUriSchema,
        linkedFromUri: ConnectTrackUriSchema.nullable(),
      }),
    )
    .max(20)
    .default([]),
  inactiveAt: z.number().nullable().default(null),
  checkingBatch: z.boolean().optional(),
  emptyBatchAt: z.number().optional(),
  pending: z
    .object({
      occurrence: OccurrenceSchema,
      at: z.number(),
      accepted: z.boolean(),
      checkedAvailability: z.boolean().optional(),
    })
    .nullable(),
  album: z
    .object({
      origin: OriginSchema,
      item: PlayableItemSchema,
      tracks: z.array(ConnectAlbumTrackSchema).max(CONNECT_ALBUM_LIMIT),
    })
    .nullable(),
  protectedSourceIndex: z.number().int().nonnegative().nullable(),
})
export type ConnectJournal = z.infer<typeof ConnectJournalSchema>

export function emptyConnectJournal(): ConnectJournal {
  return {
    run: null,
    beganAt: 0,
    current: null,
    context: [],
    contextAlbum: null,
    contextExpanded: false,
    contextUri: null,
    native: [],
    autoplay: [],
    inactiveAt: null,
    pending: null,
    album: null,
    protectedSourceIndex: null,
  }
}

const SOURCE_REFILL_AT = 10
const APPEND_WINDOW_MS = 15_000
const START_GRACE_MS = 12_000
const QUEUE_READBACK_MS = 30_000
const DEVICE_MISSING_MS = 90_000
const HANDOVER_TOLERANCE_MS = 5_000
const NEXT_CHECK_MS = 1_500
const PAUSED_CHECK_MS = 30_000
const PLAYING_CHECK_MS = 20_000
const READ_FAILED_MS = 15_000
const QUEUE_PAGE = 20

/** Why the server stopped running a queue, for the playback timeline. */
export type ConnectLeaveReason =
  | 'start-context'
  | 'start-track'
  | 'no-device'
  | 'other-device'
  | 'no-track'
  | 'restricted'
  | 'unsupported'
  | 'context-changed'
  | 'unknown-track'
  | 'queue-unconfirmed'
  | 'unavailable'
  | 'command-failed'

type QueueCheck = Awaited<ReturnType<SpotifyConnectTransport['queue']>>
type Commit = (
  state: SavedPlayback,
  journal: ConnectJournal,
  left?: ConnectLeaveReason,
) => Promise<boolean>

/**
 * Adds what a run put in Spotify's queue that has not played to what earlier
 * runs left there. Spotify keeps these entries after the run ends and has no
 * request that removes them.
 */
export function connectLeftovers(
  kept: ConnectLeftover[],
  journal: ConnectJournal | null,
): ConnectLeftover[] {
  if (!journal) return kept
  const unplayed = journal.pending
    ? [...journal.native, journal.pending.occurrence]
    : journal.native
  return [
    ...kept,
    ...unplayed.map(({ item }) => ({
      uri: item.uri,
      title: item.title.slice(0, 300),
    })),
  ].slice(-CONNECT_LEFTOVER_LIMIT)
}

function key(track: SourceTrack) {
  return `${track.index}:${track.position}`
}

function originKey(origin: Origin) {
  if (origin.kind === 'manual') return `queue:${origin.key}`
  if (origin.kind === 'source') return `source:${key(origin.track)}`
  if (origin.kind === 'start') return `start:${origin.key}`
  return 'context'
}

function albumKey(origin: Origin) {
  return origin.kind === 'source' ? originKey(origin) : origin.key
}

function contextAlbumKey(saved: SavedPlayback, journal: ConnectJournal) {
  return (
    saved.session?.albumKey ??
    `current-${journal.run?.slice(0, 80) ?? journal.beganAt}`
  )
}

function itemOccurrence(item: PlayableItem, origin: Origin): Occurrence {
  return { item, origin, last: true }
}

function albumOccurrences(
  item: PlayableItem,
  origin: Origin,
  tracks: ConnectAlbumTrack[],
) {
  return tracks.map((track, part) =>
    albumOccurrence(item, origin, track, part, tracks.length),
  )
}

function albumOccurrence(
  album: PlayableItem,
  origin: Origin,
  track: ConnectAlbumTrack,
  part: number,
  length: number,
): Occurrence {
  return {
    item: connectAlbumItemTrack(album, track),
    origin,
    albumTrack: track,
    part,
    last: part === length - 1,
  }
}

async function resolveAlbum(api: SpotifyConnectTransport, item: PlayableItem) {
  return (await api.albumTracks(item)).map((track) => ({
    ...track,
    title: track.title.slice(0, 300),
  }))
}

function sameTrack(observation: ConnectQueueTrack, occurrence: Occurrence) {
  const { uri } = occurrence.item
  const linked = occurrence.albumTrack?.linkedFromUri
  return (
    observation.uri === uri ||
    observation.linkedFromUri === uri ||
    (observation.linkedFromUri === null &&
      observation.uri === occurrence.marketUri) ||
    (linked != null &&
      (observation.uri === linked || observation.linkedFromUri === linked))
  )
}

function snapshotTrack(snapshot: PlaybackSnapshot): ConnectQueueTrack | null {
  return snapshot.trackUri
    ? {
        uri: snapshot.trackUri,
        linkedFromUri: snapshot.linkedFromUri,
        title: snapshot.trackName,
        artists: snapshot.artists,
        durationMs: snapshot.durationMs,
        isrc: snapshot.isrc,
      }
    : null
}

function reportsMatch(left: ConnectQueueTrack, right: ConnectQueueTrack) {
  return (
    left.uri === right.uri ||
    left.uri === right.linkedFromUri ||
    left.linkedFromUri === right.uri ||
    (left.linkedFromUri !== null && left.linkedFromUri === right.linkedFromUri)
  )
}

function sameCurrent(snapshot: PlaybackSnapshot, occurrence: Occurrence) {
  const track = snapshotTrack(snapshot)
  if (!track || !sameTrack(track, occurrence)) return false
  const position = occurrence.albumTrack
  return (
    position === undefined ||
    occurrence.origin.kind !== 'context' ||
    (snapshot.discNumber === position.disc &&
      snapshot.trackNumber === position.number)
  )
}

/** Spotify can omit linked_from on both the device and the native queue. */
async function verifyEdition(
  api: SpotifyConnectTransport,
  occurrence: Occurrence,
  observed: ConnectQueueTrack | null,
) {
  if (
    occurrence.albumTrack ||
    occurrence.marketUri ||
    !observed ||
    observed.linkedFromUri !== null ||
    !ConnectTrackUriSchema.safeParse(observed.uri).success ||
    !ConnectTrackUriSchema.safeParse(occurrence.item.uri).success
  )
    return false
  const recording = await api.recording(occurrence.item.uri)
  if (!recording) return false
  const matches =
    recording.uri === observed.uri ||
    (recording.isrc && observed.isrc
      ? recording.isrc === observed.isrc
      : recording.artists &&
        recording.artists === observed.artists &&
        recording.title === observed.title &&
        recording.durationMs > 0 &&
        recording.durationMs === observed.durationMs)
  if (!matches) return false
  occurrence.marketUri = observed.uri
  return true
}

function sourceAlbumAnchor(saved: SavedPlayback): number | null {
  if (!saved.currentFromSource || !saved.source) return null
  const track = saved.source.history.at(-1)
  return track ? sourceAlbumIndex(saved.source, track) : null
}

function sourceAlbumIndex(
  source: SavedSource,
  track: SourceTrack,
): number | null {
  if (source.kind === 'album' || source.descriptor.type === 'album')
    return track.index
  if (
    source.descriptor.type === 'browse' &&
    source.descriptor.collection === 'albums'
  )
    return track.index
  if (
    source.descriptor.type === 'library-playlist' &&
    source.descriptor.library === 'albums'
  )
    return track.index
  return track.position > 0 ||
    source.upcoming.some(
      (next) => next.index === track.index && next.position !== track.position,
    )
    ? track.index
    : null
}

function protectedSourceTrack(
  source: SavedSource,
  track: SourceTrack,
  index: number,
) {
  return source.descriptor.type === 'album' || track.index === index
}

async function initialize(
  api: SpotifyConnectTransport,
  saved: SavedPlayback,
  journal: ConnectJournal,
  snapshot: PlaybackSnapshot,
): Promise<ConnectJournal | ConnectLeaveReason> {
  const session = saved.session
  if (!session) return 'start-track'
  const anchor = sourceAlbumAnchor(saved)
  const sent = session.sent.slice(session.index)
  if (
    session.item.kind === 'album' &&
    session.queuedThrough === undefined &&
    (snapshot.contextUri === session.item.uri ||
      !session.sent.some(({ kind }) => kind === 'track'))
  ) {
    if (snapshot.contextUri !== session.item.uri) return 'start-context'
    const tracks = await api.albumTracks(session.item)
    // The album presentation is stored once, so a boxed set does not repeat
    // its credit list, artwork URL and title on every journal row.
    const compact = {
      ...session.item,
      albumId: null,
      albumTitle: '',
      artist: '',
      artworkUrl: null,
      credits: undefined,
      title: '',
    }
    const ordered = albumOccurrences(
      compact,
      { kind: 'context' },
      tracks.map((track) => ({ ...track, title: '' })),
    )
    const index = ordered.findIndex((occurrence) =>
      sameCurrent(snapshot, occurrence),
    )
    const current = ordered[index]
    if (!current) return 'start-track'
    return {
      ...journal,
      current,
      context: ordered.slice(index + 1),
      contextAlbum: session.item,
      contextUri: snapshot.contextUri,
      protectedSourceIndex: anchor,
    }
  }

  const initial = sent[0] ?? session.item
  if (initial.kind !== 'track') return 'start-track'
  const current = itemOccurrence(initial, { kind: 'context' })
  const sources = [...(saved.source?.upcoming ?? [])]
  const manuals =
    anchor === null || journal.run?.startsWith('transfer-')
      ? [...saved.queue]
      : []
  const following = sent.slice(1).map((item) => {
    const manualIndex = manuals.findIndex(
      ({ item: planned }) => planned.uri === item.uri,
    )
    const manual =
      manualIndex < 0 ? undefined : manuals.splice(manualIndex, 1)[0]
    if (manual) return itemOccurrence(item, { kind: 'manual', key: manual.key })
    const sourceIndex = sources.findIndex(
      (track) =>
        track.item.uri === item.uri &&
        (!saved.source ||
          anchor === null ||
          journal.run?.startsWith('transfer-') ||
          protectedSourceTrack(saved.source, track, anchor)),
    )
    const source =
      sourceIndex < 0 ? undefined : sources.splice(sourceIndex, 1)[0]
    return itemOccurrence(
      item,
      source ? { kind: 'source', track: source } : { kind: 'context' },
    )
  })
  if (
    ![current, ...following].some((occurrence) =>
      sameCurrent(snapshot, occurrence),
    ) &&
    !(await verifyEdition(api, current, snapshotTrack(snapshot)))
  )
    return 'start-track'
  const nativeCount = Math.max(
    0,
    (session.queuedThrough ?? session.index) - session.index,
  )
  // A one-track Play has no remaining context to mark the boundary before
  // Spotify's automatic continuation. Remember only the original tail. A
  // later insertion or reorder must still fail the normal queue comparison.
  let autoplay = journal.autoplay
  if (
    !following.length &&
    !snapshot.contextUri &&
    !snapshot.paused &&
    !journal.run?.startsWith('transfer-') &&
    sameCurrent(snapshot, current)
  ) {
    const queue = await api.queue()
    if (queue.current && sameTrack(queue.current, current))
      autoplay = readQueueOrder(queue.upcoming, [], true, []) ?? []
  }
  return {
    ...journal,
    current,
    autoplay,
    native: following.slice(0, nativeCount),
    context: following.slice(nativeCount),
    checkingBatch: nativeCount === 0 && following.length > 0,
    contextUri: snapshot.contextUri,
    protectedSourceIndex: anchor,
  }
}

function readQueueOrder(
  observed: ConnectQueueTrack[],
  expected: Occurrence[],
  contextConfirmed: boolean,
  rememberedAutoplay: ConnectQueueTrack[],
) {
  const owned = observed.slice(0, expected.length)
  if (owned.length < expected.length && owned.length < QUEUE_PAGE) return null
  if (
    !owned.every((track, index) => {
      const occurrence = expected[index]
      return occurrence !== undefined && sameTrack(track, occurrence)
    })
  )
    return null
  const after = observed.slice(expected.length)
  if (after.length === 0) return rememberedAutoplay
  // Spotify puts explicit native queue entries before context playback. Rows
  // seen beyond the complete, ordered context are the automatic continuation.
  if (
    contextConfirmed &&
    after.every(
      ({ uri, linkedFromUri }) =>
        ConnectTrackUriSchema.safeParse(uri).success &&
        (linkedFromUri === null ||
          ConnectTrackUriSchema.safeParse(linkedFromUri).success),
    )
  )
    return after.slice(0, QUEUE_PAGE)
  return after.every((track, index) => {
    const previous = rememberedAutoplay[index]
    return previous !== undefined && reportsMatch(track, previous)
  })
    ? rememberedAutoplay
    : null
}

function locate(
  journal: ConnectJournal,
  snapshot: PlaybackSnapshot,
  queue: QueueCheck,
  pending: boolean,
) {
  if (!journal.current) return null
  const native =
    pending && journal.pending
      ? [...journal.native, journal.pending.occurrence]
      : journal.native
  const path = [journal.current, ...native, ...journal.context]
  const found = path.flatMap((occurrence, index) => {
    if (!sameCurrent(snapshot, occurrence)) return []
    const context = journal.context.slice(Math.max(0, index - native.length))
    const autoplay = readQueueOrder(
      queue.upcoming,
      path.slice(index + 1),
      context.length > 0,
      journal.autoplay,
    )
    return autoplay ? [{ occurrence, index, context, autoplay }] : []
  })
  const position = found.length === 1 ? found[0] : undefined
  if (!position) return null
  const { occurrence, index, context, autoplay } = position
  return {
    played: path.slice(1, index + 1),
    journal: {
      ...journal,
      current: occurrence,
      native: native.slice(index),
      context,
      autoplay,
      inactiveAt: null,
      checkingBatch: undefined,
      emptyBatchAt: undefined,
      pending: pending ? null : journal.pending,
    },
  }
}

/** Exploded rows inherit the original album entry and zero-based playable part. */
function synchronizeExploded(saved: SavedPlayback, journal: ConnectJournal) {
  const originalKeys = new Set(saved.queue.map(({ key }) => key))
  const active = journal.current?.origin
  function removed(key: string) {
    return (
      !originalKeys.has(key) &&
      (active?.kind !== 'manual' ||
        active.key !== key ||
        saved.queue.some((entry) => expandedPart(entry.key, key) !== null))
    )
  }
  function remap(occurrence: Occurrence): Occurrence {
    const { origin, part } = occurrence
    if (origin.kind !== 'manual' || part === undefined || !removed(origin.key))
      return occurrence
    const key = `${origin.key}~${part}`
    const row = saved.queue.find((entry) => entry.key === key)
    return {
      ...occurrence,
      last: true,
      part: undefined,
      origin:
        row &&
        (row.item.uri === occurrence.item.uri ||
          row.item.uri === occurrence.albumTrack?.linkedFromUri)
          ? { kind: 'manual', key }
          : origin,
    }
  }
  let { queue } = saved
  const { current } = journal
  if (
    current?.origin.kind === 'manual' &&
    current.part !== undefined &&
    removed(current.origin.key)
  ) {
    const played = new Set(
      Array.from(
        { length: current.part + 1 },
        (_, part) => `${originKey(current.origin)}~${part}`,
      ),
    )
    const remaining = queue.filter(({ key }) => !played.has(`queue:${key}`))
    if (remaining.length !== queue.length) queue = remaining
  }
  return {
    saved: queue === saved.queue ? saved : { ...saved, queue },
    journal: {
      ...journal,
      current: current ? remap(current) : null,
      native: journal.native.map(remap),
      pending: journal.pending
        ? { ...journal.pending, occurrence: remap(journal.pending.occurrence) }
        : null,
    },
  }
}

function expandedPart(key: string, albumKey: string): number | null {
  const prefix = `${albumKey}~`
  if (!key.startsWith(prefix)) return null
  const part = key.slice(prefix.length)
  return /^\d{1,4}$/.test(part) ? Number(part) : null
}

/** Release the active group while retaining any tracks Spotify already owns. */
function releaseAlbum(saved: SavedPlayback, journal: ConnectJournal) {
  const expansion = saved.expandedAlbum
  const { current } = journal
  if (!expansion || !current) return { saved, journal }
  const natural = current.origin.kind === 'context'
  const activeKey = natural
    ? contextAlbumKey(saved, journal)
    : albumKey(current.origin)
  const next = { ...saved, expandedAlbum: undefined }
  if (
    expansion.key !== activeKey ||
    expansion.uri !== current.item.albumUri ||
    current.part === undefined
  )
    return { saved: next, journal }

  const currentPart = current.part
  const currentOrigin = current.origin
  const currentOriginKey = originKey(currentOrigin)
  const expansionKey = expansion.key
  const queue = saved.queue.filter((entry) => {
    if (currentOrigin.kind === 'manual' && entry.key === currentOrigin.key)
      return false
    const part = expandedPart(entry.key, expansionKey)
    return part === null || part > currentPart
  })
  const keys = new Set(queue.map(({ key }) => key))
  function remap(occurrence: Occurrence): Occurrence {
    const { part, origin } = occurrence
    if (part === undefined || originKey(origin) !== currentOriginKey)
      return occurrence
    const key = `${expansionKey}~${part}`
    return {
      ...occurrence,
      part: undefined,
      last: true,
      origin:
        origin.kind === 'context'
          ? { kind: 'context', key: keys.has(key) ? key : undefined }
          : keys.has(key)
            ? { kind: 'manual', key }
            : { kind: 'start', key: expansionKey },
    }
  }
  return {
    saved: {
      ...next,
      queue,
      currentFromSource: false,
      source:
        currentOrigin.kind === 'source'
          ? markSource(saved.source, currentOrigin.track)
          : saved.source,
    },
    journal: {
      ...journal,
      current: remap(current),
      context: natural ? journal.context.map(remap) : journal.context,
      contextExpanded: natural || journal.contextExpanded,
      native: journal.native.map(remap),
      pending: journal.pending
        ? { ...journal.pending, occurrence: remap(journal.pending.occurrence) }
        : null,
      protectedSourceIndex: null,
    },
  }
}

function markSource(
  source: SavedSource | null,
  track: SourceTrack,
): SavedSource | null {
  const trackKey = key(track)
  if (!source || source.played.includes(trackKey)) return source
  return {
    ...source,
    upcoming: source.upcoming.filter((next) => key(next) !== trackKey),
    played: [...source.played, trackKey].slice(-50_000),
    history: [...source.history, track].slice(-100),
  }
}

/** A missing row alone is not evidence that a write failed. Only skip a
 * source track when Spotify explicitly marks it unplayable in this market. */
async function skipUnavailable(
  api: SpotifyConnectTransport,
  source: SavedSource | null,
  entry: Occurrence,
): Promise<SavedSource | null> {
  if (
    !source ||
    entry.origin.kind !== 'source' ||
    entry.albumTrack ||
    !ConnectTrackUriSchema.safeParse(entry.item.uri).success
  )
    return null
  const id = key(entry.origin.track)
  if (
    !source.upcoming.some(
      (track) => key(track) === id && track.item.uri === entry.item.uri,
    )
  )
    return null
  if ((await api.recording(entry.item.uri)) !== null) return null
  return {
    ...source,
    upcoming: source.upcoming.filter((track) => key(track) !== id),
    skipped: [...source.skipped, id].slice(-50_000),
  }
}

function publish(
  saved: SavedPlayback,
  snapshot: PlaybackSnapshot,
  journal: ConnectJournal,
  played: Occurrence[],
) {
  let { queue, source } = saved
  const { current } = journal
  if (!current) return saved
  for (const occurrence of [...played, current]) {
    const { origin } = occurrence
    if (origin.kind === 'manual' || (origin.kind === 'context' && origin.key))
      queue = queue.filter((entry) => entry.key !== origin.key)
    if (origin.kind === 'source') source = markSource(source, origin.track)
  }
  const currentItem =
    journal.contextAlbum &&
    current.origin.kind === 'context' &&
    current.albumTrack
      ? connectAlbumItemTrack(journal.contextAlbum, {
          ...current.albumTrack,
          title: snapshot.trackName,
        })
      : current.item
  const activeAlbum =
    journal.contextAlbum &&
    !journal.contextExpanded &&
    current.origin.kind === 'context'
      ? journal.contextAlbum
      : current.part !== undefined &&
          current.albumTrack &&
          current.origin.kind !== 'context'
        ? playingNativeAlbum(saved, current.origin, currentItem)
        : null
  const activeKey =
    activeAlbum && current.origin.kind === 'context'
      ? contextAlbumKey(saved, journal)
      : activeAlbum
        ? albumKey(current.origin)
        : undefined
  return {
    ...saved,
    savedAt: Date.now(),
    queue,
    source,
    snapshot:
      current.marketUri === snapshot.trackUri
        ? { ...snapshot, verifiedRequestedTrackUri: current.item.uri }
        : snapshot,
    current: currentItem,
    currentFromSource:
      current.origin.kind === 'source' ||
      (current.origin.kind === 'context' && saved.currentFromSource),
    session: {
      item: activeAlbum ?? currentItem,
      albumKey: activeKey,
      sent: [
        currentItem,
        ...[...journal.native, ...journal.context]
          .slice(0, 199)
          .map(({ item }) => item),
      ],
      index: 0,
      anchorUri: snapshot.trackUri,
      queuedThrough: journal.native.length || undefined,
    },
  } satisfies SavedPlayback
}

function playingNativeAlbum(
  saved: SavedPlayback,
  origin: Origin,
  track: PlayableItem,
): PlayableItem | null {
  if (!track.albumUri) return null
  const manual = origin.kind === 'manual' ? origin.key : null
  const original = manual
    ? saved.queue.find(({ key }) => key === manual)?.item
    : origin.kind === 'source'
      ? origin.track.item
      : null
  if (original?.kind === 'album' && original.uri === track.albumUri)
    return original
  const previous = saved.session?.item
  if (previous?.kind === 'album' && previous.uri === track.albumUri)
    return previous
  return {
    ...track,
    kind: 'album',
    uri: track.albumUri,
    title: track.albumTitle,
    trackCount: null,
  }
}

function nextOrigin(saved: SavedPlayback, journal: ConnectJournal) {
  const given = [journal.current, ...journal.native].filter(
    (row) => row !== null,
  )
  const tail = given.at(-1)
  if (
    tail?.part !== undefined &&
    !tail.last &&
    tail.origin.kind !== 'context' &&
    journal.album &&
    originKey(journal.album.origin) === originKey(tail.origin)
  )
    return {
      item: journal.album.item,
      origin: tail.origin,
      part: tail.part + 1,
    }

  const sent = new Set(given.map(({ origin }) => originKey(origin)))
  const source = saved.source
  const active = journal.current?.origin
  const protectedIndex =
    source && active?.kind === 'source'
      ? sourceAlbumIndex(source, active.track)
      : journal.protectedSourceIndex
  if (source && protectedIndex !== null) {
    const index = protectedIndex
    const track = source.upcoming.find(
      (track) =>
        protectedSourceTrack(source, track, index) &&
        !sent.has(`source:${key(track)}`),
    )
    if (track)
      return {
        item: track.item,
        origin: { kind: 'source', track } satisfies Origin,
        part: 0,
      }
  }
  const entry = saved.queue.find((entry) => !sent.has(`queue:${entry.key}`))
  if (entry)
    return {
      item: entry.item,
      origin: { kind: 'manual', key: entry.key } satisfies Origin,
      part: 0,
    }
  const track = source?.upcoming.find(
    (track) => !sent.has(`source:${key(track)}`),
  )
  return track
    ? {
        item: track.item,
        origin: { kind: 'source', track } satisfies Origin,
        part: 0,
      }
    : null
}

function providerErrorDelay(error: unknown) {
  if (isProviderItemNotFoundError(error)) return null
  if (error instanceof ProviderRequestError) {
    if (
      error.code === 'access-denied' ||
      error.diagnostics?.spotifyLimit === 'quota'
    )
      return null
    if (error.retryAt !== null)
      return Math.max(NEXT_CHECK_MS, error.retryAt - Date.now())
  }
  if (
    error instanceof ServerError &&
    [401, 403, 422].includes(error.response.statusCode)
  )
    return null
  return READ_FAILED_MS
}

function pollDelay(
  snapshot: PlaybackSnapshot,
  journal: ConnectJournal,
  checkResume = false,
) {
  const remaining = remainingTime(snapshot)
  if (
    snapshot.paused &&
    (!checkResume || remaining > PAUSED_CHECK_MS + APPEND_WINDOW_MS)
  )
    return PAUSED_CHECK_MS
  const limit =
    journal.context.length <= 1 && journal.native.length <= 1
      ? 7_000
      : PLAYING_CHECK_MS
  return Math.min(limit, Math.max(NEXT_CHECK_MS, remaining - 3_000))
}

function remainingTime(snapshot: PlaybackSnapshot) {
  return snapshot.durationMs - snapshot.positionMs - (Date.now() - snapshot.at)
}

/** Verify continuity across a device change, including a track boundary. */
function continuesPlayback(
  before: PlaybackSnapshot | null,
  after: PlaybackSnapshot,
  journal: ConnectJournal,
) {
  if (!before || before.contextUri !== after.contextUri) return false
  const from = snapshotTrack(before)
  const to = snapshotTrack(after)
  const elapsed = after.at - before.at
  if (!from || !to || elapsed < 0 || elapsed > DEVICE_MISSING_MS) return false
  const paused = before.paused || after.paused
  if (
    paused &&
    (!journal.current ||
      !sameCurrent(before, journal.current) ||
      before.positionMs === 0)
  )
    return false
  // A pause can account for some or all of the interval between readings,
  // but the playhead must not move backwards or outrun the clock.
  function plausibleProgress(played: number) {
    return paused
      ? played >= 0 && played <= elapsed + HANDOVER_TOLERANCE_MS
      : Math.abs(played - elapsed) <= HANDOVER_TOLERANCE_MS
  }
  if (
    reportsMatch(from, to) &&
    plausibleProgress(after.positionMs - before.positionMs)
  )
    return true
  // A switch can straddle the end of a track, even before an accepted
  // append is read back. locate() still has to verify the playback order.
  const next =
    journal.native[0] ??
    (journal.pending?.accepted
      ? journal.pending.occurrence
      : journal.context[0])
  return Boolean(
    next &&
    before.durationMs > 0 &&
    sameCurrent(after, next) &&
    plausibleProgress(before.durationMs - before.positionMs + after.positionMs),
  )
}

/** The only Spotify write here is append. A durable intent precedes each request. */
export async function runConnectQueue(
  userId: string,
  initial: SavedPlayback,
  initialJournal: ConnectJournal,
  commit: Commit,
  signal?: AbortSignal,
): Promise<number | null> {
  const target = initial.target
  if (
    !initial.connectRun ||
    !initial.session ||
    target.kind !== 'spotify' ||
    !target.device
  )
    return null
  let deviceId = target.device.id
  let saved = initial
  let journal = initialJournal
  if (journal.run !== saved.connectRun)
    journal = {
      ...emptyConnectJournal(),
      run: initial.connectRun,
      beganAt: Date.now(),
    }

  async function save(
    state: SavedPlayback,
    next: ConnectJournal,
    left?: ConnectLeaveReason,
  ) {
    if (signal?.aborted || !(await commit(state, next, left))) return false
    saved = state
    journal = next
    return true
  }

  async function leave(reason: ConnectLeaveReason) {
    await save(
      {
        ...saved,
        connectRun: undefined,
        expandedAlbum: undefined,
        session: null,
      },
      emptyConnectJournal(),
      reason,
    )
    return null
  }

  const withinStart = () =>
    (!journal.current || journal.run?.startsWith('transfer-')) &&
    Date.now() - journal.beganAt < START_GRACE_MS
  async function waitingForStart(reason: ConnectLeaveReason) {
    if (!withinStart()) return leave(reason)
    return (await save(saved, journal)) ? NEXT_CHECK_MS : null
  }

  try {
    const api = await openSpotifyConnect(userId, signal)
    const state = await api.state()
    if (!state || !state.active) {
      if (!journal.current) return waitingForStart('no-device')
      const inactiveAt = journal.inactiveAt ?? Date.now()
      if (Date.now() - inactiveAt >= DEVICE_MISSING_MS)
        return leave('no-device')
      return (await save(saved, { ...journal, inactiveAt }))
        ? PAUSED_CHECK_MS
        : null
    }
    if (!state.snapshot) return waitingForStart('no-track')
    const snapshot = state.snapshot
    if (state.restricted) return leave('restricted')
    if (!state.ordered) return leave('unsupported')
    if (state.deviceId !== deviceId) {
      if (
        !state.deviceId ||
        !continuesPlayback(saved.snapshot, snapshot, journal)
      )
        return waitingForStart('other-device')
      deviceId = state.deviceId
      saved = {
        ...saved,
        target: {
          kind: 'spotify',
          browser: null,
          device: { ...state.device, id: deviceId },
        },
      }
    }
    if (!journal.current) {
      const initialized = await initialize(api, saved, journal, snapshot)
      if (typeof initialized === 'string') return waitingForStart(initialized)
      return (await save({ ...saved, snapshot }, initialized))
        ? NEXT_CHECK_MS
        : null
    }

    if (
      snapshot.contextUri !== null &&
      snapshot.contextUri !== journal.contextUri
    )
      return leave('context-changed')

    const queue = await api.queue()
    const playing = snapshotTrack(snapshot)
    const reported = queue.current
    if (!reported || !playing) return pollDelay(snapshot, journal)
    const known = [
      journal.current,
      ...journal.native,
      ...(journal.pending ? [journal.pending.occurrence] : []),
      ...journal.context,
    ]
    const agree = reportsMatch(reported, playing)
    const active = known.find((occurrence) => sameCurrent(snapshot, occurrence))
    if (!active) {
      const next = known[1]
      if (
        next &&
        (agree || sameTrack(reported, next)) &&
        (await verifyEdition(api, next, playing))
      )
        return (await save(saved, journal)) ? NEXT_CHECK_MS : null
      return agree ? leave('unknown-track') : pollDelay(snapshot, journal)
    }
    if (
      reported.uri === active.marketUri &&
      reported.linkedFromUri &&
      reported.linkedFromUri !== active.item.uri
    )
      return leave('unknown-track')
    if (!agree && !sameTrack(reported, active)) {
      if (await verifyEdition(api, active, reported))
        return (await save(saved, journal)) ? NEXT_CHECK_MS : null
      return pollDelay(snapshot, journal)
    }

    const released = releaseAlbum(saved, journal)
    const exploded = synchronizeExploded(released.saved, released.journal)
    const added = exploded.journal.pending
      ? locate(exploded.journal, snapshot, queue, true)
      : null
    const unchanged = locate(exploded.journal, snapshot, queue, false)
    const located = added && !unchanged ? added : unchanged
    if (!located) {
      // A start or transfer can leave only the playing track on the phone.
      // Require repeated empty reads before replacing a missing initial batch.
      // Never replace a batch already seen on Spotify or resend an append.
      if (
        journal.checkingBatch &&
        active === journal.current &&
        !snapshot.paused &&
        snapshot.contextUri === null &&
        !journal.contextAlbum &&
        journal.context.length > 0 &&
        !journal.native.length &&
        !journal.pending &&
        queue.upcoming.length === 0
      ) {
        const since = journal.emptyBatchAt ?? Date.now()
        const urgent = remainingTime(snapshot) <= APPEND_WINDOW_MS
        const missing =
          journal.emptyBatchAt !== undefined &&
          (urgent || Date.now() - since >= START_GRACE_MS)
        return (await save(saved, {
          ...journal,
          checkingBatch: !missing,
          emptyBatchAt: missing ? undefined : since,
          context: missing ? [] : journal.context,
        }))
          ? missing || urgent
            ? NEXT_CHECK_MS
            : Math.min(START_GRACE_MS, pollDelay(snapshot, journal))
          : null
      }
      if (journal.emptyBatchAt !== undefined)
        return (await save(saved, { ...journal, emptyBatchAt: undefined }))
          ? NEXT_CHECK_MS
          : null
      // A different market ID anywhere in a Play list prevents the whole
      // order from matching. Verify one discrepancy, then reread both reports.
      if (!journal.pending && !journal.contextAlbum && journal.context.length) {
        const remaining = known.slice(known.indexOf(active) + 1)
        const mismatch = remaining.findIndex((entry, index) => {
          const row = queue.upcoming[index]
          return index < QUEUE_PAGE && (!row || !sameTrack(row, entry))
        })
        const expected = remaining[mismatch]
        const observed = queue.upcoming[mismatch]
        if (
          expected &&
          journal.context.includes(expected) &&
          (!observed ||
            remaining
              .slice(mismatch + 1)
              .some((entry) => sameTrack(observed, entry)))
        ) {
          const source = await skipUnavailable(api, saved.source, expected)
          if (source)
            return (await save(
              { ...saved, source },
              {
                ...journal,
                context: journal.context.filter((row) => row !== expected),
              },
            ))
              ? NEXT_CHECK_MS
              : null
        }
        if (
          expected &&
          observed &&
          observed.title === expected.item.title &&
          (await verifyEdition(api, expected, observed))
        )
          return (await save(saved, journal)) ? NEXT_CHECK_MS : null
      }
      if (
        journal.pending &&
        Date.now() - journal.pending.at >= QUEUE_READBACK_MS
      )
        return leave('queue-unconfirmed')
      // An append may first appear under its market URI. Save the mapping
      // and check the complete order again before issuing another append.
      const pending = journal.pending?.occurrence
      const candidate = queue.upcoming[journal.native.length]
      if (
        pending &&
        candidate &&
        !sameTrack(candidate, pending) &&
        (await verifyEdition(api, pending, candidate))
      )
        return (await save(saved, journal)) ? NEXT_CHECK_MS : null
      // Native queue rows do not distinguish external entries from recommendations.
      // Keep tracking while waiting for an unambiguous order and never append here.
      return pollDelay(snapshot, journal)
    }
    const current = located.journal.current
    if (
      current.albumTrack &&
      current.origin.kind === 'context' &&
      snapshot.contextUri !== current.item.albumUri
    )
      return leave('context-changed')
    const update = publish(
      exploded.saved,
      snapshot,
      located.journal,
      located.played,
    )
    if (!(await save(update, located.journal))) return null
    if (journal.pending) {
      const pending = journal.pending
      if (
        !pending.checkedAvailability &&
        pending.occurrence.origin.kind === 'source'
      ) {
        const source = await skipUnavailable(
          api,
          saved.source,
          pending.occurrence,
        )
        if (source)
          return (await save(
            { ...saved, source },
            { ...journal, pending: null },
          ))
            ? NEXT_CHECK_MS
            : null
        if (
          !(await save(saved, {
            ...journal,
            pending: { ...pending, checkedAvailability: true },
          }))
        )
          return null
      }
      return Date.now() - pending.at >= QUEUE_READBACK_MS
        ? leave('queue-unconfirmed')
        : NEXT_CHECK_MS
    }
    if (
      snapshot.paused ||
      (journal.context.length > 0 && !journal.contextExpanded)
    ) {
      // A switch can briefly pause either device. If the next track isn't
      // buffered, check once at the playing cadence before a long pause.
      const checkResume =
        journal.native.length === 0 &&
        journal.context.length === 0 &&
        (deviceId !== target.device.id || initial.snapshot?.paused === false)
      return pollDelay(snapshot, journal, checkResume)
    }
    // An accepted append cannot be moved. Keep the rest editable on the server.
    if (journal.native.length > 0) return pollDelay(snapshot, journal)

    const needSource =
      saved.source &&
      saved.source.upcoming.length <= SOURCE_REFILL_AT &&
      (journal.protectedSourceIndex !== null ||
        saved.queue.length === 0 ||
        !nextOrigin(saved, journal))
    if (needSource && saved.source) {
      const source = await refillConnectSource(saved.source, saved.shuffle)
      if (source !== saved.source) {
        return (await save({ ...saved, source }, journal))
          ? NEXT_CHECK_MS
          : null
      }
    }
    const next = nextOrigin(saved, journal)
    if (!next) return pollDelay(snapshot, journal)
    if (
      journal.context.length > 0 &&
      (next.origin.kind === 'source' ||
        (next.origin.kind === 'manual' &&
          journal.context.some(
            ({ origin }) =>
              origin.kind === 'context' && origin.key === albumKey(next.origin),
          )))
    )
      return pollDelay(snapshot, journal)
    let occurrence = itemOccurrence(next.item, next.origin)
    if (next.item.kind === 'album') {
      if (
        !journal.album ||
        originKey(journal.album.origin) !== originKey(next.origin)
      ) {
        const tracks = await resolveAlbum(api, next.item)
        const album = { origin: next.origin, item: next.item, tracks }
        if (!(await save(saved, { ...journal, album }))) return null
        // Album lookups can span pages. Verify playback again before writing.
        return NEXT_CHECK_MS
      }
      const tracks = journal.album.tracks
      const offset =
        next.part === 0 && next.item.startUri
          ? Math.max(
              0,
              tracks.findIndex(
                ({ uri, linkedFromUri }) =>
                  uri === next.item.startUri ||
                  linkedFromUri === next.item.startUri,
              ),
            )
          : next.part
      const albumTrack = tracks[offset]
      if (!albumTrack) return pollDelay(snapshot, journal)
      occurrence = albumOccurrence(
        next.item,
        next.origin,
        albumTrack,
        offset,
        tracks.length,
      )
    }
    if (!ConnectTrackUriSchema.safeParse(occurrence.item.uri).success)
      return leave('unavailable')
    const remaining = remainingTime(snapshot)
    if (remaining < NEXT_CHECK_MS) return NEXT_CHECK_MS
    if (remaining > APPEND_WINDOW_MS)
      return Math.max(
        NEXT_CHECK_MS,
        Math.min(pollDelay(snapshot, journal), remaining - APPEND_WINDOW_MS),
      )

    const pending = { occurrence, at: Date.now(), accepted: false }
    if (
      !(await save(saved, {
        ...journal,
        pending,
      }))
    )
      return null
    try {
      await api.append(deviceId, occurrence.item.uri)
    } catch (error) {
      if (signal?.aborted) return null
      const delay = providerErrorDelay(error)
      if (delay === null) return leave('command-failed')
      if (rejectedConnectAppend(error)) {
        if (!(await save(saved, { ...journal, pending: null }))) return null
        if (
          !(error instanceof ProviderRequestError) ||
          !['rate-limit', 'cooldown'].includes(error.code)
        )
          return leave('command-failed')
      }
      return delay
    }
    return (await save(saved, {
      ...journal,
      pending: { ...pending, accepted: true },
    }))
      ? NEXT_CHECK_MS
      : null
  } catch (error) {
    if (signal?.aborted) return null
    return providerErrorDelay(error) ?? leave('unavailable')
  }
}
