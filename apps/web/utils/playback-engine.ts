import { PlaybackDiagnosticInputSchema } from '@repo/schemas/playback-diagnostics'
import { playbackSpotifyId } from './playback-catalog'
import { rememberPlaybackSource } from './recently-played'
import type { PlaybackEvent, PlaybackTrace } from './playback-diagnostics'
import {
  givenIndex,
  moveEntry,
  playRequest,
  playbackReportsTrack,
  playedThrough,
  positionAt,
  queueContinues,
  rejoinVerdict,
  sameName,
  startIgnored,
  startSession,
  startUnverified,
  stepSession,
  withVerifiedPlaybackTrack,
  WATCHED_MS,
  type PendingPlaybackSource,
  type PlayableItem,
  type PlayedTrack,
  type PlaybackSource,
  type PlaybackSession,
  type PlaybackSnapshot,
  type QueueEntry,
  type SessionEvent,
} from './playback'
import {
  playbackFailure,
  roomLoadRejected,
  SdkFailure,
  type PlaybackFailure,
} from './playback-failure'
import {
  httpsUrl,
  PlaybackApiError,
  type PlaybackDevice,
  type PlayerApi,
  type TrackDetails,
} from './spotify-player-api'
import {
  sdkDeviceId,
  sdkErrorEvents,
  sdkPlayback,
  type SpotifySdk,
  type SpotifySdkPlayer,
} from './spotify-sdk'
import type {
  SonosCommand,
  SonosContentInput,
  SonosGroupControl,
  SonosGroupState,
} from '@repo/schemas/sonos'
import type { SonosControlApi } from './sonos-player-api'
import {
  earlierPlays,
  finishedPlays,
  hearRoom,
  listenDue,
  type RoomPlay,
  type Sighting,
} from './room-listen'
import type { LastfmPlay } from '@repo/schemas/lastfm'
import type {
  ConnectLeftover,
  PlaybackListen,
  SavedPlayback,
  SavedSource,
  SavedTarget,
  SharedSonosObservation,
} from '@repo/schemas/playback'

/** A Sonos group, with the household whose Spotify account it plays with. */
export type SonosRoomRef = { id: string; name: string; household: string }
export type PlaybackTarget =
  | { kind: 'local' }
  | { kind: 'remote'; device: PlaybackDevice }
  /** A device Spotify does not let apps control: its playback is shown only. */
  | { kind: 'restricted'; name: string; type: string }
  /** A restricted Sonos group, controlled through the Sonos connection instead. */
  | { kind: 'sonos'; name: string; type: string; group: SonosGroupControl }
  /**
   * A Sonos group played through Sonos itself: Sonos loads the Spotify tracks
   * into the group's own queue and reports what it plays.
   */
  | { kind: 'room'; room: SonosRoomRef }
/** A target playback can be started on or moved to. */
export type SelectableTarget = Exclude<
  PlaybackTarget,
  { kind: 'restricted' | 'sonos' }
>
/** A device followed through Spotify's report of the account's playback. */
type FollowedTarget = Exclude<PlaybackTarget, { kind: 'local' | 'room' }>
type RoomTarget = Extract<PlaybackTarget, { kind: 'room' }>
type SonosTarget = Extract<PlaybackTarget, { kind: 'room' | 'sonos' }>
/** A device Spotify reports but accepts no app commands for. */
type ObservedTarget = Extract<PlaybackTarget, { kind: 'restricted' | 'sonos' }>
type RemoteState = Awaited<ReturnType<PlayerApi['state']>>

/** How this page takes part in the account's shared session. */
export type PlaybackSharing = {
  /**
   * The driver runs the queue: it follows the device and gives it the tracks
   * due next. A follower shows the driver's queue and takes over when it is
   * used here or the driver goes away.
   */
  role: 'driver' | 'follower'
  /** The client running the queue, when it is not this page. */
  driverName: string | null
}

/** What became of a saved session's playback when this page took it over. */
export type PlaybackRejoin = {
  /**
   * `checking` while the device is read; `rejoined` when it still plays the
   * queue it was given; `changed` when it plays or holds something else;
   * `ended` when nothing is loaded on it any more; `unreadable` when it could
   * not be read.
   */
  status: 'checking' | 'rejoined' | 'changed' | 'ended' | 'unreadable'
  /** The room or device the session played on; null until it is known. */
  device: string | null
}

export type PlaybackState = {
  localPlayerLoading: boolean
  /**
   * The account is playing something, or something was played or queued here,
   * so the player is shown.
   */
  active: boolean
  /** The queue item this app started and is following; null for other playback. */
  current: PlayableItem | null
  /** What the target device is playing. */
  snapshot: PlaybackSnapshot | null
  /** A device report, never an optimistic snapshot. */
  observation?: { snapshot: PlaybackSnapshot; target: PlaybackTarget }
  queue: QueueEntry[]
  source: Pick<PlaybackSource, 'label' | 'href'> | null
  /**
   * The next source tracks, after the manual queue. A key names its track in
   * the source for as long as the source plays.
   */
  upcoming: QueueEntry[]
  shuffle: boolean
  sourceLoading: boolean
  target: PlaybackTarget
  /** Other Spotify devices; this browser is not listed. */
  devices: PlaybackDevice[]
  devicesStatus: 'idle' | 'loading' | 'error'
  /** The Sonos group behind a restricted device is being looked up. */
  findingSonos: boolean
  /** 0 to 1, or null when the target device's volume cannot be set from here. */
  volume: number | null
  starting: boolean
  startAccepted?: boolean
  connectManaged?: boolean
  albumFirst?: boolean
  /** Whole album presented under Playing while the dock follows its song. */
  playingAlbum?: PlayableItem
  queueSync?: 'pending' | 'saved' | 'unconfirmed'
  transfer?: {
    target: SelectableTarget
    status: 'selected' | 'accepted' | 'fallback'
  }
  volumeReceipt?: { target: PlaybackTarget; volume: number }
  failure: PlaybackFailure | null
  /** Latest queue change, for assistive technology. */
  announcement: string
  /** Set by the session sync; the engine alone always runs its own queue. */
  sharing: PlaybackSharing
  /** Taking over a saved session's device, and its outcome. */
  rejoin: PlaybackRejoin | null
}

export const idlePlaybackState: PlaybackState = {
  localPlayerLoading: false,
  active: false,
  current: null,
  snapshot: null,
  queue: [],
  source: null,
  upcoming: [],
  shuffle: false,
  sourceLoading: false,
  target: { kind: 'local' },
  devices: [],
  devicesStatus: 'idle',
  findingSonos: false,
  volume: null,
  starting: false,
  failure: null,
  announcement: '',
  sharing: { role: 'driver', driverName: null },
  rejoin: null,
}

export type PlaybackEngineOptions = {
  recordDiagnostic?: (event: PlaybackEvent) => void
  needsObservation?: () => boolean
  api: PlayerApi
  token: (refresh?: boolean) => Promise<string>
  loadSdk: () => Promise<SpotifySdk>
  playerName: string
  initialVolume: number
  onLocalVolume?: (volume: number) => void
  /** The shuffle setting remembered for lists and playlists. */
  initialShuffle?: boolean
  onShuffle?: (shuffle: boolean) => void
  now?: () => number
  random?: () => number
  /** Whether the page is visible; idle remote polling stops while hidden. */
  visible?: () => boolean
  /** Plays on and controls Sonos groups through the Sonos connection. */
  sonos?: SonosControlApi
  /** The Sonos group chosen as the device last time. */
  initialRoom?: SonosRoomRef | null
  onRoom?: (room: SonosRoomRef | null) => void
  /**
   * Names this browser tab, the same after a reload, so a saved session can
   * tell whether the browser it played in was this one.
   */
  browserId?: string
  /** Reads a saved source's entries again; null when it cannot be read. */
  restoreSource?: (saved: SavedSource) => PlaybackSource | null
  resolveAlbumTracks?: (album: PlayableItem) => Promise<PlayableItem[]>
  /** Run controllable Spotify Connect queues through the shared server session. */
  serverConnect?: boolean
  /**
   * Ends the server's running Connect queue for a new start and returns the
   * tracks this app left in Spotify's queue. `run` is this page's current run.
   */
  takeConnectLeftovers?: (run: string | undefined) => Promise<ConnectLeftover[]>
  /**
   * Takes the tracks played on a Sonos room that this app loaded there, for
   * scrobbling. Nothing is counted while `enabled` answers false.
   */
  scrobbles?: {
    enabled: () => boolean
    report: (plays: LastfmPlay[]) => void
  }
}

const LOCAL_POLL_MS = 1_000
const REMOTE_POLL_MS = 3_000
const IDLE_POLL_MS = 5_000
const FOLLOW_UP_MS = 700
const TRANSFER_SETTLE_MS = 5_000
const READY_TIMEOUT_MS = 15_000
const START_TIMEOUT_MS = 15_000
const DEVICE_RETRY_MS = 700
const REJOIN_NOTICE_MS = 10_000
const DEVICE_RETRIES = 6
const VOLUME_DEBOUNCE_MS = 250
const REMOTE_QUEUE_DEBOUNCE_MS = 200
const RESTART_AFTER_MS = 3_000
const MISSING_STATES = 3
/** How long a start waits for the tracks that follow, so they go with it. */
const FOLLOWING_WAIT_MS = 500
const CONNECT_FOLLOWING_WAIT_MS = 2_500
const FOLLOWING_LIMIT = 50
const CONNECT_BUFFER = 10
const QUEUE_LIMIT = 2000
/** A track that began this recently after the last one ended is its successor. */
const SUCCESSOR_WITHIN_MS = 5_000
const SONOS_TRIES = 3
const SONOS_RETRY_MS = 2_000
const ROOM_PLAYING_POLL_MS = 15_000
const ROOM_IDLE_POLL_MS = 30_000
/**
 * Tracks kept in a Sonos group's queue after the current one. Sonos takes
 * about a second for each track added, so they are added one at a time and a
 * skip never waits behind more than one of them.
 */
const ROOM_AHEAD = 10
const ROOM_VOLUME_EVERY = 5
/** How long the group's queue is left alone after Sonos refused a change to it. */
const ROOM_RETRY_MS = 15_000
/** How long a Sonos group may keep reporting the track before the one it was told to play. */
const ROOM_EXPECT_MS = 6_000
/** Source tracks saved either side of the current one. */
const SAVED_TRACKS = 50
/** Tracks given to a device that are saved with a session. */
const SAVED_SENT = 150
const LOCAL: Extract<PlaybackTarget, { kind: 'local' }> = { kind: 'local' }
/** How a device is checked that this page stopped following without closing. */
const UNFOLLOWED = {
  idle: false,
  unreadable: false,
  announce: false,
  device: null,
}
const NOT_STARTED: PlaybackFailure = {
  status: 'error',
  message: 'Playback did not start. Try again or choose a device.',
}

type Waiter = { resolve: (id: string) => void; reject: (error: Error) => void }

type SourceTrack = { index: number; position: number; item: PlayableItem }
/** A track due to play after the current one, from the queue or the source. */
type Planned =
  | { from: 'queue'; item: PlayableItem; entry: QueueEntry }
  | { from: 'source'; item: PlayableItem; entry: SourceTrack }
type ManageConnect = boolean | 'next'

type SourceSession = {
  definition: Omit<PlaybackSource, 'length'> & { length: number | undefined }
  ordered?: {
    nextIndex: number
    readPageEnd: PendingPlaybackSource['readPageEnd']
    terminal?: number
    complete: (end: number) => void
  }
  tracks: Map<number, Promise<PlayableItem[]>>
  remaining: number[]
  /** Tracks played, and those moved to the queue or removed by hand. */
  played: Set<string>
  /** Tracks passed over; a shuffle may still draw them. */
  skipped: Set<string>
  exhausted: Set<number>
  upcoming: SourceTrack[]
  history: SourceTrack[]
  initializing: boolean
  revision: number
  filling: Promise<void> | null
  /**
   * Random picks drawn ahead for a shuffled fill: the entry, then the track in
   * it. A pick read together with others names its entry outright.
   */
  draws: Array<{ entry: number; track: number; index?: number }>
}

/** Source tracks resolved ahead: shown as upcoming and sent to Spotify with a track. */
const SOURCE_AHEAD_SIZE = 30
/** Holds a whole round of shuffled picks beside the entries still in use. */
const SOURCE_CACHE_SIZE = 60
/** Source entries of a shuffled list loaded at the same time. */
const SOURCE_PARALLEL = 6

function sourceTrackKey(index: number, position: number) {
  return `${index}:${position}`
}

/** Source tracks as they are shown: each under the key of its place in the source. */
export function upcomingEntries(tracks: readonly SourceTrack[]): QueueEntry[] {
  return tracks.map(({ index, position, item }) => ({
    key: sourceTrackKey(index, position),
    item,
  }))
}

function albumSourceTrack(
  descriptor: SavedSource['descriptor'] | undefined,
  kind: SavedSource['kind'],
  current: SourceTrack | undefined,
  next: SourceTrack,
) {
  if (!current) return false
  if (descriptor?.type === 'album') return true
  return (
    current.index === next.index &&
    (kind === 'album' || descriptor?.type === 'playlist')
  )
}

/** Disc and track numbers distinguish repeated recordings on a release. */
function playingAlbumTrack(
  tracks: PlayableItem[],
  shown: PlaybackSnapshot | null,
) {
  if (!shown) return -1
  const matches = tracks.flatMap((track, index) =>
    playbackReportsTrack(shown, track.uri) ? [index] : [],
  )
  if (matches.length === 1) return matches[0] ?? -1
  const part = matches.find((at) => {
    const track = tracks[at]
    return (
      track?.discNumber != null &&
      track.discNumber === shown.discNumber &&
      track.trackNumber === shown.trackNumber
    )
  })
  if (part !== undefined) return part
  const adjacent = matches.filter(
    (at) => shown.nextTrackUri && tracks[at + 1]?.uri === shown.nextTrackUri,
  )
  return adjacent.length === 1 ? (adjacent[0] ?? -1) : -1
}

export function connectAlbumFirst(saved: SavedPlayback) {
  if (saved.expandedAlbum) return false
  if (saved.current?.kind === 'album') return true
  if (!saved.connectRun) return false
  if (saved.session?.item.kind === 'album') return true
  const source = saved.source
  const current = source?.history.at(-1)
  return Boolean(
    saved.currentFromSource &&
    source &&
    current &&
    (source.kind === 'album' ||
      source.descriptor.type === 'album' ||
      (source.descriptor.type === 'playlist' &&
        [...source.history, ...source.upcoming].some(
          (track) =>
            track.index === current.index &&
            track.position !== current.position,
        ))),
  )
}

/** Ascending indexes as `[from, to)` ranges, and back. */
function indexRanges(indexes: readonly number[]) {
  const ranges: Array<[number, number]> = []
  for (const index of [...indexes].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && last[1] === index) last[1] = index + 1
    else if (!last || index > last[1]) ranges.push([index, index + 1])
  }
  return ranges
}

function rangeIndexes(ranges: ReadonlyArray<readonly [number, number]>) {
  return ranges.flatMap(([from, to]) =>
    Array.from(
      { length: Math.max(0, to - from) },
      (_, offset) => from + offset,
    ),
  )
}

function isObserved(target: PlaybackTarget): target is ObservedTarget {
  return target.kind === 'restricted' || target.kind === 'sonos'
}

function isSonosTarget(target: PlaybackTarget): target is SonosTarget {
  return target.kind === 'room' || target.kind === 'sonos'
}

export function sameDevice(a: PlaybackTarget, b: PlaybackTarget) {
  if (a.kind === 'remote' && b.kind === 'remote')
    return a.device.id === b.device.id
  if (a.kind === 'room' && b.kind === 'room') return a.room.id === b.room.id
  if (isObserved(a) && isObserved(b))
    return a.name === b.name && a.type === b.type
  return a.kind === b.kind && a.kind === 'local'
}

function targetVolume(target: FollowedTarget) {
  if (target.kind === 'remote') return target.device.volume
  return target.kind === 'sonos' ? target.group.volume : null
}

function sameShown(shown: PlaybackSnapshot | null, after: PlaybackSnapshot) {
  return (
    shown !== null &&
    shown.trackUri === after.trackUri &&
    shown.linkedFromUri === after.linkedFromUri &&
    shown.relinkedTrackUri === after.relinkedTrackUri &&
    shown.verifiedRequestedTrackUri === after.verifiedRequestedTrackUri &&
    shown.isrc === after.isrc &&
    shown.isLocal === after.isLocal &&
    shown.albumUri === after.albumUri &&
    shown.albumName === after.albumName &&
    shown.paused === after.paused &&
    shown.durationMs === after.durationMs &&
    shown.contextUri === after.contextUri &&
    shown.nextTrackUri === after.nextTrackUri &&
    shown.trackName === after.trackName &&
    shown.artists === after.artists &&
    shown.artworkUrl === after.artworkUrl &&
    Math.abs(positionAt(shown, after.at) - after.positionMs) < 1_500
  )
}

/** What a Sonos group reports, in the shape the player follows. */
function roomSnapshot(
  reported: SonosGroupState,
  at: number,
): PlaybackSnapshot | null {
  const track = reported.track
  if (!track) return null
  return {
    trackUri: track.uri,
    linkedFromUri: null,
    trackName: track.name ?? '',
    artists: track.artist ?? '',
    albumName: track.album ?? '',
    albumUri: reported.containerUri?.startsWith('spotify:album:')
      ? reported.containerUri
      : null,
    artistLinks: [],
    // Sonos serves artwork from the speaker's own address on the home network.
    artworkUrl: httpsUrl(track.artworkUrl),
    durationMs: track.durationMs ?? 0,
    positionMs: reported.positionMs,
    paused: reported.state !== 'playing' && reported.state !== 'buffering',
    contextUri: reported.containerUri,
    hasNext: reported.hasNext,
    trackNumber: null,
    discNumber: null,
    at,
  }
}

/** A track the account plays that this app did not start, as an item to start elsewhere. */
function shownTrack(shown: PlaybackSnapshot): PlayableItem | null {
  if (!shown.trackUri) return null
  return {
    kind: 'track',
    uri: shown.trackUri,
    title: shown.trackName,
    artist: shown.artists,
    albumId: null,
    albumTitle: shown.albumName,
    artworkUrl: shown.artworkUrl,
    trackCount: 1,
  }
}

/** Resolves when the work settles or the wait is over, whichever is first. */
function briefly(pending: Promise<unknown>, wait: number) {
  return new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, wait)
    const done = () => {
      clearTimeout(timeout)
      resolve()
    }
    pending.then(done, done)
  })
}

/**
 * Plays queue items on this browser or another Spotify device and follows the
 * device's playback. A track goes to Spotify together with the tracks due
 * after it, so they keep playing wherever the playback is moved, including
 * devices this app cannot start playback on. A Sonos group is played through
 * Sonos: the tracks go into the group's own queue. It can also show and
 * control playback the account started elsewhere.
 */
export function createPlaybackEngine(options: PlaybackEngineOptions) {
  const now = options.now ?? Date.now
  const visible = options.visible ?? (() => true)
  const random = options.random ?? Math.random
  const { api } = options
  const listeners = new Set<() => void>()
  let preferredShuffle = options.initialShuffle ?? false
  let state: PlaybackState = {
    ...idlePlaybackState,
    shuffle: preferredShuffle,
    ...(options.initialRoom && options.sonos
      ? { target: { kind: 'room', room: options.initialRoom }, volume: null }
      : { volume: options.initialVolume }),
  }
  let player: SpotifySdkPlayer | null = null
  let loading: Promise<SpotifySdkPlayer> | null = null
  let registration: Promise<string> | null = null
  let waitingForDevice: Waiter | null = null
  let activation: Promise<void> | null = null
  let localId: string | null = null
  let localVolume = options.initialVolume
  let session: PlaybackSession | null = null
  // The server's snapshot seeds the plan. Direct reads update the dock only.
  let connectRun: string | undefined
  let expandedAlbum: SavedPlayback['expandedAlbum']
  let connectSnapshot: PlaybackSnapshot | null = null
  // A device seen by the dock is only a candidate until the server verifies continuity.
  let connectTarget: SavedTarget | undefined
  let retainedConnectSource: SavedSource | null = null
  let connectTransfer = false
  let source: SourceSession | null = null
  let trace: PlaybackTrace | undefined
  let sourceStarting = false
  let currentFromSource = false
  let latest: PlaybackSnapshot | null = null
  let observation: PlaybackState['observation']
  let skippedAt: number | null = null
  let skippedBuffer: {
    run: number
    deviceId: string
    tracks: PlayableItem[]
  } | null = null
  /** The last track a device reported outside a start, and the item it was. */
  let heard: string | null = null
  let heardFor: string | null = null
  /** The start for which Spotify was asked which recording it plays. */
  let verifying = 0
  let sawLocalState = false
  let missing = 0
  /** When the device was first read and found quiet. */
  let quietAt: number | null = null
  let pollErrors = 0
  let run = 0
  // Serialize native queue writes and transport commands for the device.
  let remoteCommand: Promise<void> | null = null
  let remoteCommandRevision = 0
  let pendingRemoteQueue: {
    active: PlaybackSession
    sent: PlayableItem[]
    queuedThrough: number
  } | null = null
  let queueReadForbidden = false
  let remoteQueueCheckAt = 0
  let remoteSourceUnavailable = false
  let rejectedRemoteTrack: PlayableItem | null = null
  let sequence = 0
  const exploding = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let volumeTimer: ReturnType<typeof setTimeout> | null = null
  let rejoinTimer: ReturnType<typeof setTimeout> | null = null
  let ticking = false
  let disposed = false
  let watching = false
  /** Something was played or queued here, so the player stays once playback stops. */
  let used = false
  /** The target to return to when a device playback was followed to goes quiet. */
  let fallback: Exclude<SelectableTarget, RoomTarget> | null = null
  /** Until then Spotify may still report the device playback was moved from. */
  let settlesAt = 0
  let sonosPolling = true
  let followingSonos = false
  /** Invalidates work that started under an earlier Sonos lease. */
  let sonosLease = 0
  /** The restricted device and track last looked up as a Sonos group. */
  let sonosChecked: string | null = null
  let sonosTries = 0
  let sonosRetryAt = 0
  let lookingElsewhere = false
  /** A device left by choice that Spotify still reports playing. */
  let left: ObservedTarget | null = null
  /** Changes to a Sonos group's queue, sent one at a time in order. */
  let roomWork: Promise<unknown> = Promise.resolve()
  let roomBusy = 0
  /** Counts the queues started on a group, so late answers for an earlier one are ignored. */
  let roomRun = 0
  let roomPolls = 0
  let roomRetryAt = 0
  let roomAdditionFailure: PlaybackFailure | null = null
  /** Sonos commands sent and not yet answered. */
  let sonosPending = 0
  /** Changes with each Sonos command sent or answered; a report read across one may predate it. */
  let sonosEpoch = 0
  /** The track a Sonos group was told to play, until it reports that track. */
  let roomExpected: { uri: string; until: number } | null = null
  /** Spotify's details of tracks a Sonos group plays; null once asked for. */
  const roomTracks = new Map<string, TrackDetails | null>()
  const describingRoomTracks = new Set<string>()
  /**
   * The item a session was on when nothing is playing it any more, and where
   * in it to start again. `given` is that session: its device may still hold
   * the tracks and play on through them, started again from another app.
   * `since` is when the device was last known to be on the item.
   */
  let resume: {
    item: PlayableItem
    positionMs: number
    given: PlaybackSession | null
    since: number
  } | null = null
  /**
   * The run of a restore still reading the device. A Sonos group's queue is
   * left alone until it is known to be the one the session gave it.
   */
  let rejoining: number | null = null
  /** Counts restores, so a device report read across one is dropped. */
  let restores = 0
  /** How much of the track a Sonos group is on has been heard, for scrobbling. */
  let listen: PlaybackListen | null = null
  let reportingListen: PlaybackListen | null = null
  /** Where the group was in its tracks when it was last read. */
  let sighted: Sighting | null = null

  /** A control used here answers the note about rejoining a saved session. */
  function acted() {
    if (state.rejoin && state.rejoin.status !== 'checking')
      set({ rejoin: null })
  }

  function diagnosticTarget(
    target: PlaybackTarget,
  ): NonNullable<PlaybackEvent['target']> {
    return target.kind === 'local'
      ? 'local'
      : isSonosTarget(target)
        ? 'sonos'
        : 'spotify'
  }

  function diagnosticSource(
    definition: Pick<PlaybackSource, 'descriptor'> | undefined,
    sourceIndex?: number,
  ) {
    const descriptor = definition?.descriptor
    return {
      source: descriptor?.type ?? (definition ? 'other' : 'none'),
      sourceIndex,
      sourceItemId:
        descriptor?.type === 'similar-tracks'
          ? PlaybackDiagnosticInputSchema.shape.sourceItemId.safeParse(
              descriptor.itemId,
            ).data
          : undefined,
    } satisfies Pick<PlaybackEvent, 'source' | 'sourceIndex' | 'sourceItemId'>
  }

  function diagnosticContext() {
    return {
      ...diagnosticSource(
        source?.definition,
        currentFromSource ? source?.history.at(-1)?.index : undefined,
      ),
      target: diagnosticTarget(state.target),
      spotifyTrackId: playbackSpotifyId(
        'track',
        state.current?.startUri ?? state.current?.uri,
      ),
    }
  }

  function traceAttempt(
    action?: PlaybackEvent['action'],
    context: Partial<PlaybackEvent> = diagnosticContext(),
  ): PlaybackTrace | undefined {
    const record = options.recordDiagnostic
    if (!record) return undefined
    const attemptId = crypto.randomUUID()
    return (stage, details) => {
      if (disposed) return
      record({
        attemptId,
        action,
        stage,
        ...context,
        queued: state.queue.length,
        upcoming: state.upcoming.length,
        ...details,
      })
    }
  }

  function traceQueueEdit(
    action: NonNullable<PlaybackEvent['action']>,
    details?: Pick<PlaybackEvent, 'fromIndex' | 'toIndex' | 'shuffle'>,
  ) {
    traceAttempt(action, {
      target: diagnosticTarget(state.target),
      source: diagnosticSource(source?.definition).source,
    })?.('queue-edit', details)
  }

  /** Captures the tap before a follower waits for the driver lease. */
  function request(
    action: NonNullable<PlaybackEvent['action']>,
    item?: PlayableItem,
    definition?: PlaybackSource | PendingPlaybackSource,
    target?: PlaybackTarget,
  ) {
    const report = traceAttempt(action, {
      ...diagnosticContext(),
      ...(target && { target: diagnosticTarget(target) }),
      ...(item && {
        spotifyTrackId: playbackSpotifyId('track', item.startUri ?? item.uri),
      }),
      ...(action === 'play' &&
        diagnosticSource(definition, definition?.startIndex)),
    })
    report?.('requested', { reason: 'manual' })
    return report
  }

  function set(patch: Partial<PlaybackState>, rememberRoom = true) {
    if (disposed) return
    const before = state.target
    const previousSnapshot = state.snapshot
    state = { ...state, ...patch }
    const logical = session?.item ?? state.current
    state.playingAlbum =
      !expandedAlbum && state.current && logical?.kind === 'album'
        ? logical
        : undefined
    if (patch.target && !sameDevice(before, patch.target))
      (trace ?? traceAttempt())?.('device', {
        ...diagnosticContext(),
        reason: 'observed',
      })
    if (
      patch.snapshot &&
      !session &&
      (previousSnapshot?.trackUri !== patch.snapshot.trackUri ||
        previousSnapshot?.paused !== patch.snapshot.paused)
    )
      (trace ?? traceAttempt())?.('device', {
        ...diagnosticContext(),
        reason: patch.snapshot.paused ? 'paused' : 'observed',
        spotifyTrackId: playbackSpotifyId('track', patch.snapshot.trackUri),
      })
    if (patch.rejoin !== undefined) {
      if (rejoinTimer) clearTimeout(rejoinTimer)
      rejoinTimer =
        patch.rejoin?.status === 'rejoined'
          ? setTimeout(() => set({ rejoin: null }), REJOIN_NOTICE_MS)
          : null
    }
    if (rememberRoom && patch.target && !sameDevice(before, patch.target))
      options.onRoom?.(patch.target.kind === 'room' ? patch.target.room : null)
    for (const listener of listeners) listener()
  }

  function schedule(delay: number) {
    if (disposed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delay)
  }

  function stop() {
    if (timer) clearTimeout(timer)
    timer = null
  }

  function holdsSonosLease(lease = sonosLease) {
    return sonosPolling && lease === sonosLease && !disposed
  }

  function canControl(target: PlaybackTarget) {
    return !isSonosTarget(target) || holdsSonosLease()
  }

  function detach() {
    session = null
    skippedAt = null
  }

  function connectStarting() {
    return (
      connectTransfer ||
      Boolean(
        options.serverConnect &&
        state.starting &&
        !state.startAccepted &&
        (state.target.kind === 'remote' || state.target.kind === 'local'),
      )
    )
  }

  function clearConnect() {
    connectRun = undefined
    connectTarget = undefined
    expandedAlbum = undefined
    connectSnapshot = null
    retainedConnectSource = null
  }

  function leaveConnectQueue(runId: string) {
    if (connectRun !== runId) return
    run += 1
    clearConnect()
    detach()
    source = null
    sourceStarting = false
    resume = null
    currentFromSource = false
    set({
      current: null,
      queue: [],
      source: null,
      upcoming: [],
      sourceLoading: false,
      starting: false,
      connectManaged: false,
      albumFirst: false,
      announcement: 'Left the Spotify Connect queue',
      failure: null,
    })
    schedule(0)
  }

  /** Counts a read that found the device quiet. */
  function missed() {
    if (missing === 0) quietAt = now()
    missing += 1
  }

  function fail(error: unknown, failure = playbackFailure(error)) {
    const sdkReasons: Record<string, PlaybackEvent['reason']> = {
      initialization_error: 'initialization-error',
      authentication_error: 'authentication-error',
      account_error: 'account-error',
      playback_error: 'playback-error',
      load: 'load-failed',
      connect: 'no-device',
      offline: 'disconnected',
      timeout: 'not-ready',
      activation: 'activation-failed',
    }
    trace?.('failed', {
      reason:
        error instanceof SdkFailure
          ? (sdkReasons[error.kind] ?? 'sdk-error')
          : 'command-failed',
      ...(error instanceof PlaybackApiError && { status: error.status }),
    })
    if (failure.status === 'expired') {
      if (!connectRun) detach()
      stop()
    }
    set({ failure, starting: session?.phase === 'starting' })
  }

  function guard(action: Promise<unknown> | undefined) {
    action?.catch(fail)
  }

  function sdkFailed(kind: string) {
    const error = new SdkFailure(kind)
    if (kind !== 'playback_error') {
      localId = null
      waitingForDevice?.reject(error)
    }
    if (connectRun && state.target.kind !== 'local') {
      trace?.('failed', {
        target: 'local',
        reason:
          kind === 'authentication_error'
            ? 'authentication-error'
            : 'sdk-error',
      })
      return
    }
    fail(error)
  }

  function loadPlayer(): Promise<SpotifySdkPlayer> {
    loading ??= options.loadSdk().then(
      (sdk) => {
        if (disposed) throw new SdkFailure('disposed')
        const created = new sdk.Player({
          name: options.playerName,
          getOAuthToken: (callback) => {
            options.token().then(callback, fail)
          },
          volume: localVolume,
          enableMediaSession: true,
        })
        created.addListener('ready', (payload) => {
          const id = sdkDeviceId(payload)
          if (!id) return
          localId = id
          trace?.('device', { reason: 'ready', target: 'local' })
          waitingForDevice?.resolve(id)
        })
        created.addListener('not_ready', (payload) => {
          const offline = sdkDeviceId(payload)
          if (offline && localId && offline !== localId) return
          localId = null
          trace?.('device', { reason: 'disconnected', target: 'local' })
          activation = null
          waitingForDevice?.reject(new SdkFailure('offline'))
        })
        created.addListener('player_state_changed', (payload) => {
          if (state.target.kind !== 'local' || observeLocal(payload)) return
          // This browser went quiet: the playback may have been moved.
          if (sawLocalState) void lookElsewhere()
        })
        created.addListener('autoplay_failed', () => {
          activation = null
          if (state.target.kind !== 'local') return
          trace?.('failed', { reason: 'autoplay-blocked' })
          if (session?.phase === 'starting') {
            run += 1
            detach()
          }
          set({
            starting: false,
            failure: {
              status: 'error',
              message: 'The browser blocked playback. Press play to start.',
            },
          })
        })
        for (const kind of sdkErrorEvents)
          created.addListener(kind, () => sdkFailed(kind))
        player = created
        return created
      },
      () => {
        loading = null
        throw new SdkFailure('load')
      },
    )
    return loading
  }

  /** Registers this browser as a Spotify device and resolves its device ID. */
  async function ensureLocal(): Promise<string> {
    if (localId) return localId
    const created = await loadPlayer()
    if (localId) return localId
    if (registration) return registration
    // Only a user command registers this browser. A failed or offline
    // registration leaves the next command free to open a new connection.
    let timeout: ReturnType<typeof setTimeout>
    registration = new Promise<string>((resolve, reject) => {
      waitingForDevice = { resolve, reject }
      timeout = setTimeout(
        () => reject(new SdkFailure('timeout')),
        READY_TIMEOUT_MS,
      )
      trace?.('device', { reason: 'connecting', target: 'local' })
      created.connect().then(
        (accepted) => {
          if (!accepted) reject(new SdkFailure('connect'))
        },
        () => reject(new SdkFailure('connect')),
      )
    }).finally(() => {
      clearTimeout(timeout)
      waitingForDevice = null
      registration = null
    })
    return registration
  }

  /**
   * Browsers only allow audio that a user gesture unlocked. `target` is the
   * device about to play, when it is not the current one yet.
   */
  function activate(target: PlaybackTarget = state.target, report = trace) {
    if (target.kind !== 'local' || activation) return
    const unlock = player
      ? player.activateElement()
      : loadPlayer().then((created) => created.activateElement())
    activation = unlock
    report?.('activation', {
      reason: player ? 'ready' : 'pending',
      target: 'local',
    })
    void unlock.then(
      () => report?.('activation', { reason: 'accepted', target: 'local' }),
      () => {
        if (activation === unlock) activation = null
        report?.('activation', { reason: 'activation-failed', target: 'local' })
      },
    )
  }

  /**
   * Spotify can take a few seconds to list a device that has just registered,
   * as a browser does the first time it is chosen under Play on.
   */
  async function onLocalDevice(deviceId: string, command: () => Promise<void>) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await command()
        return
      } catch (error) {
        if (!(error instanceof PlaybackApiError) || error.status !== 404)
          throw error
        if (attempt >= DEVICE_RETRIES) {
          if (localId === deviceId) {
            localId = null
            activation = null
            trace?.('device', {
              target: 'local',
              reason: 'no-device',
              status: 404,
            })
          }
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, DEVICE_RETRY_MS))
      }
    }
  }

  /**
   * The Sonos group behind a restricted device, when Sonos can start Spotify
   * content on it.
   */
  function roomBehind(target: PlaybackTarget): RoomTarget | null {
    if (target.kind !== 'sonos' || !target.group.playable || !options.sonos)
      return null
    const { id, name, household } = target.group
    return { kind: 'room', room: { id, name, household } }
  }

  /** Whether new playback can be started on the target. */
  function startable(target: PlaybackTarget) {
    return !isObserved(target) || roomBehind(target) !== null
  }

  /**
   * Spotify accepts no start of playback on these devices, and starting it
   * elsewhere would take the music off them, so the request is refused unless
   * Sonos can start it there.
   */
  function refused(): boolean {
    const target = state.target
    if (!canControl(target)) {
      trace?.('failed', { reason: 'lease-denied' })
      return true
    }
    if (!isObserved(target) || roomBehind(target)) return false
    trace?.('failed', { reason: 'restricted' })
    set({
      starting: false,
      failure: {
        status: 'error',
        message: `Spotify does not let this app start playback on ${target.name}. Start it from the Spotify app, or choose another device under Play on.`,
      },
    })
    return true
  }

  /** A Spotify track list ends at an album. Recovery can look beyond it. */
  function planned(includeAfterAlbum = false): Planned[] {
    const tracks: Planned[] = []
    for (const entry of state.queue) {
      if (!includeAfterAlbum && entry.item.kind !== 'track') return tracks
      tracks.push({ from: 'queue', item: entry.item, entry })
    }
    for (const entry of source?.upcoming ?? []) {
      if (!includeAfterAlbum && entry.item.kind !== 'track') break
      tracks.push({ from: 'source', item: entry.item, entry })
    }
    return tracks
  }

  /** The tracks sent to Spotify after a track; a repeated track gets its own start. */
  function followingFor(item: PlayableItem): PlayableItem[] {
    if (item.kind !== 'track') return []
    const sent = new Set([item.uri])
    const following: PlayableItem[] = []
    for (const next of planned().slice(0, FOLLOWING_LIMIT)) {
      if (sent.has(next.item.uri)) break
      sent.add(next.item.uri)
      following.push(next.item)
    }
    return following
  }

  function sameSourceAlbum(active: SourceSession, next: SourceTrack) {
    return (
      currentFromSource &&
      albumSourceTrack(
        active.definition.descriptor,
        active.definition.kind,
        active.history.at(-1),
        next,
      )
    )
  }

  function currentAlbum(item: PlayableItem) {
    const current = source?.history.at(-1)
    return (
      item.kind === 'album' ||
      Boolean(
        currentFromSource &&
        current &&
        source &&
        (source.definition.kind === 'album' ||
          (source.definition.descriptor?.type === 'playlist' &&
            [...source.history, ...source.upcoming].some(
              (track) =>
                track.index === current.index &&
                track.position !== current.position,
            ))),
      )
    )
  }

  async function explodeAlbum(key: string) {
    const entry = state.queue.find((candidate) => candidate.key === key)
    if (entry?.item.kind !== 'album' || exploding.has(key)) return
    exploding.add(key)
    try {
      const tracks = await options.resolveAlbumTracks?.(entry.item)
      if (disposed) return
      const position = state.queue.findIndex(
        ({ key: queuedKey, item }) =>
          queuedKey === key &&
          item.kind === 'album' &&
          item.uri === entry.item.uri &&
          item.startUri === entry.item.startUri,
      )
      if (position < 0) return
      if (!tracks?.length || tracks.some((item) => item.kind !== 'track')) {
        set({
          failure: {
            status: 'error',
            message: 'No playable album tracks could be loaded.',
          },
        })
        return
      }
      if (state.queue.length - 1 + tracks.length > QUEUE_LIMIT) {
        set({
          failure: {
            status: 'error',
            message: 'There is not enough room in the queue for these tracks.',
          },
        })
        return
      }
      const queue = [...state.queue]
      queue.splice(position, 1, ...albumTrackEntries(entry.key, tracks, 0))
      set({
        queue,
        failure: null,
        announcement: `Expanded album: ${entry.item.title}`,
      })
      traceQueueEdit('expand-album', { fromIndex: position })
      refreshDeviceQueue()
    } catch {
      if (!disposed && state.queue.some((candidate) => candidate.key === key))
        reportFailure('Could not load the album tracks. Try again.')
    } finally {
      exploding.delete(key)
    }
  }

  function albumTrackEntries(
    key: string,
    tracks: PlayableItem[],
    from: number,
  ) {
    return tracks.slice(from).map((item, offset) => {
      const trackKey = `${key}~${from + offset}`
      return {
        key: trackKey.length <= 100 ? trackKey : `queue-${++sequence}`,
        item,
      }
    })
  }

  async function expandPlayingAlbum(uri: string) {
    const album = state.playingAlbum
    if (!album || album.uri !== uri || state.starting) return
    const activeKey = session?.albumKey
    const started = run
    const requestedRun = connectRun
    const requestKey =
      activeKey ?? `current-${requestedRun?.slice(0, 80) ?? started}`
    if (exploding.has(requestKey)) return
    const stillPlaying = () =>
      !disposed &&
      state.playingAlbum?.uri === uri &&
      (requestedRun
        ? connectRun === requestedRun && session?.albumKey === activeKey
        : run === started)
    exploding.add(requestKey)
    try {
      const tracks = await options.resolveAlbumTracks?.(album)
      if (!stillPlaying()) return
      if (!tracks?.length || tracks.some((item) => item.kind !== 'track'))
        return reportFailure('No playable album tracks could be loaded.')
      const shown = state.snapshot
      let position = playingAlbumTrack(tracks, shown)
      if (position < 0 && shown && state.target.kind === 'local' && localId) {
        const live = await api.state()
        if (!stillPlaying() || shown.trackUri !== state.snapshot?.trackUri)
          return
        if (
          live.device?.id === localId &&
          live.snapshot?.contextUri === uri &&
          live.snapshot.trackUri === shown.trackUri
        )
          position = playingAlbumTrack(tracks, live.snapshot)
      }
      const current = tracks[position]
      if (!shown || !current)
        return reportFailure(
          'The current track could not be identified in this album. Try again when the player shows the track.',
        )
      if (state.queue.length + tracks.length - position - 1 > QUEUE_LIMIT)
        return reportFailure(
          'There is not enough room in the queue for these tracks.',
        )
      const key = requestedRun ? requestKey : `queue-${++sequence}`
      if (connectRun) {
        expandedAlbum = { uri, key }
      } else {
        const given: PlaybackSession = {
          ...startSession(current, now()),
          phase: 'playing',
          sent: tracks.slice(position),
          anchorUri: shown.trackUri,
        }
        if (resume) resume = { ...resume, item: current, given }
        else session = given
        currentFromSource = false
      }
      set({
        current,
        queue: [
          ...albumTrackEntries(key, tracks, position + 1),
          ...state.queue,
        ],
        albumFirst: false,
        failure: null,
        announcement: `Expanded album: ${album.title}`,
      })
      traceQueueEdit('expand-album')
      refreshDeviceQueue()
    } catch {
      if (stillPlaying())
        reportFailure('Could not load the album tracks. Try again.')
    } finally {
      exploding.delete(requestKey)
    }
  }

  function reportFailure(message: string) {
    set({ failure: { status: 'error', message } })
  }

  function clearSource() {
    source = null
    retainedConnectSource = null
    sourceStarting = false
    currentFromSource = false
    set({
      source: null,
      upcoming: [],
      sourceLoading: false,
      shuffle: preferredShuffle,
    })
  }

  function loadSourceEntry(active: SourceSession, index: number) {
    const cached = active.tracks.get(index)
    if (cached) {
      active.tracks.delete(index)
      active.tracks.set(index, cached)
      return cached
    }
    const scattered =
      state.shuffle && active.definition.length !== undefined
        ? active.definition.loadScattered
        : undefined
    return rememberSourceEntry(
      active,
      index,
      scattered
        ? scattered([index]).then(([tracks]) => tracks ?? [])
        : active.definition.load(index),
    )
  }

  function rememberSourceEntry(
    active: SourceSession,
    index: number,
    load: Promise<PlayableItem[]>,
  ) {
    const loading: Promise<PlayableItem[]> = load.catch((error: unknown) => {
      if (active.tracks.get(index) === loading) active.tracks.delete(index)
      throw error
    })
    active.tracks.set(index, loading)
    while (active.tracks.size > SOURCE_CACHE_SIZE) {
      const oldest = active.tracks.keys().next().value
      if (oldest === undefined) break
      active.tracks.delete(oldest)
    }
    return loading
  }

  /** Reads entries spread over a shuffled source in one request. */
  function loadSourceEntries(
    active: SourceSession,
    scattered: NonNullable<PlaybackSource['loadScattered']>,
    indexes: number[],
  ) {
    const missing = [...new Set(indexes)].filter(
      (index) => !active.tracks.has(index),
    )
    if (!missing.length) return
    const batch = scattered(missing)
    missing.forEach((index, at) => {
      rememberSourceEntry(
        active,
        index,
        batch.then((entries) => entries[at] ?? []),
      ).catch(() => undefined)
    })
  }

  /** Builds only the small preview; source pages are retained by their loader. */
  function fillSource(active: SourceSession): Promise<void> {
    if (active.filling) return active.filling
    const revision = active.revision
    const shuffled = state.shuffle && active.definition.length !== undefined
    const scattered = shuffled ? active.definition.loadScattered : undefined
    const upcoming = [...active.upcoming]
    let shown = upcoming.length
    /** Shows the tracks resolved so far and passes them on to a Sonos group. */
    const show = () => {
      if (source !== active || revision !== active.revision || disposed) return
      active.upcoming = [...upcoming]
      set({ upcoming: upcomingEntries(upcoming) })
      shown = upcoming.length
      maintainRoom()
    }
    set({ sourceLoading: true })
    const filling = (async () => {
      const used = new Set([...active.played, ...active.skipped])
      for (const entry of upcoming)
        used.add(sourceTrackKey(entry.index, entry.position))
      let candidates = [...active.remaining]
      while (upcoming.length < SOURCE_AHEAD_SIZE) {
        if (candidates.length === 0) {
          const ordered = active.ordered
          if (!ordered || ordered.terminal !== undefined) break
          const from = ordered.nextIndex
          if (shown !== upcoming.length) show()
          const { end, hasMore } = await ordered.readPageEnd(from)
          if (source !== active || revision !== active.revision || disposed)
            return
          candidates = Array.from(
            { length: Math.max(0, end - from) },
            (_, offset) => from + offset,
          )
          active.remaining.push(...candidates)
          if (hasMore && end > from) ordered.nextIndex = end
          else if (
            !hasMore &&
            end >= from &&
            end > active.definition.startIndex
          )
            ordered.terminal = end
          else active.ordered = undefined
          if (candidates.length === 0) break
        }
        const pick = (draw: number) =>
          candidates[shuffled ? Math.floor(draw * candidates.length) : 0]
        if (scattered && !active.draws.length) {
          // Every track still wanted is drawn at once, each from a different
          // entry, and the round is read in one request.
          const pool = [...candidates]
          const wanted = SOURCE_AHEAD_SIZE - upcoming.length
          while (active.draws.length < wanted && pool.length) {
            const [index] = pool.splice(Math.floor(random() * pool.length), 1)
            active.draws.push({ entry: 0, track: random(), index })
          }
          loadSourceEntries(
            active,
            scattered,
            active.draws.flatMap(({ index }) =>
              index === undefined ? [] : [index],
            ),
          )
        } else if (!scattered) {
          // Shuffled entries are spread over the source, so the next few are
          // loaded together instead of one request after another.
          while (shuffled && active.draws.length < SOURCE_PARALLEL)
            active.draws.push({ entry: random(), track: random() })
          for (const draw of active.draws) {
            const ahead = pick(draw.entry)
            if (ahead !== undefined)
              loadSourceEntry(active, ahead).catch(() => undefined)
          }
        }
        const draw = active.draws.shift()
        const index =
          (shuffled ? draw?.index : undefined) ?? pick(draw?.entry ?? 0)
        if (index === undefined) break
        // An entry drawn earlier may have been used up since.
        if (!candidates.includes(index)) continue
        // Tracks already resolved are shown when the next one has to be
        // waited for; an entry that is already loaded answers first.
        const early =
          shown === upcoming.length ? undefined : setTimeout(show, 0)
        const tracks = await loadSourceEntry(active, index).finally(() =>
          clearTimeout(early),
        )
        if (source !== active || revision !== active.revision || disposed) {
          // The draw is kept for the fill that replaced this one.
          if (draw && source === active) active.draws.unshift(draw)
          return
        }
        const available = tracks
          .map((item, position) => ({ index, position, item }))
          .filter((entry) => !used.has(sourceTrackKey(index, entry.position)))
        const entry =
          available[
            shuffled ? Math.floor((draw?.track ?? 0) * available.length) : 0
          ]
        if (!entry) {
          candidates = candidates.filter((candidate) => candidate !== index)
          if (
            tracks.every((_, position) => {
              const key = sourceTrackKey(index, position)
              return active.played.has(key) || active.skipped.has(key)
            })
          ) {
            if (
              tracks.every((_, position) =>
                active.played.has(sourceTrackKey(index, position)),
              )
            )
              active.exhausted.add(index)
            active.remaining = active.remaining.filter(
              (candidate) => candidate !== index,
            )
          }
          continue
        }
        upcoming.push(entry)
        used.add(sourceTrackKey(index, entry.position))
        // A start made meanwhile sends the tracks resolved so far.
        active.upcoming = [...upcoming]
      }
      show()
    })()
      .catch((error: unknown) => {
        if (source === active && revision === active.revision && !disposed) {
          // A failed later page must not hold back tracks already resolved.
          show()
          throw error
        }
      })
      .finally(() => {
        if (source === active && revision === active.revision) {
          active.filling = null
          set({ sourceLoading: false })
          const ordered = active.ordered
          if (ordered?.terminal !== undefined)
            ordered.complete(ordered.terminal)
        }
      })
    active.filling = filling
    return filling
  }

  function previewSource(active: SourceSession) {
    void fillSource(active).catch((error: unknown) => {
      if (source === active) fail(error)
    })
  }

  /** Marks a source track as the one playing and resolves the tracks after it. */
  function takeSource(active: SourceSession, entry: SourceTrack) {
    active.upcoming = active.upcoming.filter((next) => next !== entry)
    active.played.add(sourceTrackKey(entry.index, entry.position))
    active.history.push(entry)
    active.revision += 1
    active.filling = null
    sourceStarting = false
    currentFromSource = true
    set({ upcoming: upcomingEntries(active.upcoming) })
    previewSource(active)
  }

  /** The source track shown under a key, with the source it is in. */
  function upcomingTrack(key: string) {
    const active = source
    const entry = active?.upcoming.find(
      (next) => sourceTrackKey(next.index, next.position) === key,
    )
    return active && entry ? { active, entry } : null
  }

  /**
   * The upcoming tracks were changed by hand. A fill under way worked from
   * the earlier list, so it is replaced by one that continues from this one.
   */
  function rearrangeSource(
    active: SourceSession,
    upcoming: SourceTrack[],
    patch: Partial<PlaybackState>,
  ) {
    active.upcoming = upcoming
    active.revision += 1
    active.filling = null
    set({ ...patch, upcoming: upcomingEntries(upcoming) })
    previewSource(active)
    refreshDeviceQueue()
  }

  /** Takes a track out of the source for good: it is not drawn or read again. */
  function withdrawSource(active: SourceSession, entry: SourceTrack) {
    active.played.add(sourceTrackKey(entry.index, entry.position))
    return active.upcoming.filter((next) => next !== entry)
  }

  function consumeSource(
    active: SourceSession,
    entry: SourceTrack,
    manage: ManageConnect = false,
  ) {
    takeSource(active, entry)
    const ahead =
      active.upcoming.length === 0 && active.filling
        ? briefly(
            active.filling,
            manage && options.serverConnect && state.target.kind === 'remote'
              ? CONNECT_FOLLOWING_WAIT_MS
              : FOLLOWING_WAIT_MS,
          )
        : undefined
    void start(entry.item, ahead, 0, manage)
  }

  function startSourceNext(manage: ManageConnect = false): boolean {
    const active = source
    if (
      !active ||
      (!active.ordered && !active.remaining.length && !active.upcoming.length)
    )
      return false
    const next = active.upcoming.shift()
    if (next) {
      consumeSource(active, next, manage)
      return true
    }
    if (sourceStarting) return true
    sourceStarting = true
    run += 1
    const requested = run
    detach()
    set({ starting: true, startAccepted: false })
    const prepare = async () => {
      while (source === active && !disposed) {
        const revision = active.revision
        await fillSource(active)
        if (revision === active.revision) return
      }
    }
    void prepare().then(
      () => {
        if (source !== active || requested !== run || disposed) return
        sourceStarting = false
        if (state.queue.length && startNext(manage)) return
        const entry = active.upcoming.shift()
        if (entry) consumeSource(active, entry, manage)
        else set({ current: null, starting: false })
      },
      (error: unknown) => {
        if (source !== active || requested !== run || disposed) return
        sourceStarting = false
        if (state.queue.length || active.upcoming.length) startNext(manage)
        fail(error)
      },
    )
    return true
  }

  function createSource(
    definition: SourceSession['definition'],
  ): SourceSession {
    return {
      definition: { ...definition },
      tracks: new Map(),
      remaining: Array.from(
        {
          length: Math.max(0, (definition.length ?? 0) - definition.startIndex),
        },
        (_, offset) => definition.startIndex + offset,
      ),
      played: new Set(),
      skipped: new Set(),
      exhausted: new Set(),
      upcoming: [],
      history: [],
      initializing: true,
      revision: 0,
      filling: null,
      draws: [],
    }
  }

  async function startSource(item: PlayableItem, definition: PlaybackSource) {
    const active = createSource(definition)
    const captured = active.definition
    source = active
    sourceStarting = true
    currentFromSource = true
    run += 1
    const requested = run
    detach()
    latest = null
    used = true
    set({
      active: true,
      current: item,
      snapshot: null,
      starting: true,
      startAccepted: false,
      failure: null,
      shuffle:
        definition.kind === 'album' || definition.startInOrder
          ? false
          : preferredShuffle,
      source: { label: definition.label, href: definition.href },
      upcoming: [],
      sourceLoading: true,
    })
    try {
      const tracks = await loadSourceEntry(active, captured.startIndex)
      if (source !== active || disposed) return
      const position = Math.max(
        0,
        item.startUri
          ? tracks.findIndex((entry) => entry.uri === item.startUri)
          : 0,
      )
      if (!state.shuffle)
        for (let before = 0; before < position; before += 1)
          active.skipped.add(sourceTrackKey(captured.startIndex, before))
      sourceStarting = false
      active.initializing = false
      if (state.shuffle)
        active.remaining = Array.from(
          { length: definition.length },
          (_, index) => index,
        )
      const first = tracks[position]
      if (first) {
        const entry = {
          index: captured.startIndex,
          position,
          item:
            first.kind === 'album' && item.startUri
              ? { ...first, startUri: item.startUri }
              : first,
        }
        if (requested === run) consumeSource(active, entry, true)
        else {
          active.upcoming = [entry]
          previewSource(active)
        }
      } else {
        active.remaining = active.remaining.filter(
          (index) => index !== captured.startIndex,
        )
        if (requested !== run) previewSource(active)
        else if (!startSourceNext(true))
          set({ current: null, starting: false, sourceLoading: false })
      }
    } catch (error) {
      if (source !== active || requested !== run || disposed) return
      sourceStarting = false
      set({ sourceLoading: false })
      fail(error)
    }
  }

  function startPendingSource(
    item: PlayableItem,
    pending: PendingPlaybackSource,
  ) {
    clearSource()
    const { resolve, readPageEnd, withLength, ...definition } = pending
    const active = createSource({ ...definition, length: undefined })
    active.initializing = false
    function complete(resolved: PlaybackSource) {
      if (
        source !== active ||
        disposed ||
        active.definition.length !== undefined
      )
        return
      active.definition = resolved
      active.ordered = undefined
      active.revision += 1
      active.filling = null
      if (state.shuffle) active.upcoming = []
      active.remaining = Array.from(
        { length: resolved.length - (state.shuffle ? 0 : resolved.startIndex) },
        (_, index) => (state.shuffle ? index : resolved.startIndex + index),
      ).filter((index) => !active.exhausted.has(index))
      set({ upcoming: upcomingEntries(active.upcoming) })
      previewSource(active)
      refreshDeviceQueue()
    }
    active.ordered = {
      nextIndex: definition.startIndex,
      readPageEnd,
      complete: (end) => complete(withLength(end)),
    }
    const entry = { index: definition.startIndex, position: 0, item }
    rememberSourceEntry(active, entry.index, Promise.resolve([item]))
    source = active
    set({ source: { label: definition.label, href: definition.href } })
    takeSource(active, entry)
    const ahead =
      options.serverConnect && state.target.kind === 'remote' && active.filling
        ? briefly(active.filling, CONNECT_FOLLOWING_WAIT_MS)
        : undefined
    void start(item, ahead, 0, true)
    void resolve().then(complete, () => undefined)
  }

  /**
   * Sends one change to a Sonos group's queue. The changes reach the group
   * one at a time, in the order they were made.
   */
  function roomSend(
    room: SonosRoomRef,
    input: Omit<SonosContentInput, 'household'>,
  ): Promise<void> {
    const sonos = options.sonos
    if (!sonos) return Promise.reject(new Error('Sonos is not connected'))
    const lease = sonosLease
    roomBusy += 1
    const sent = roomWork.then(() => {
      if (holdsSonosLease(lease))
        return sonos.load(room.id, { ...input, household: room.household })
    })
    const done = () => {
      roomBusy -= 1
    }
    roomWork = sent.then(done, done)
    return sent
  }

  /**
   * Keeps a Sonos group's queue in step with the tracks due next, so the
   * group plays on by itself. Tracks are added to the end while the queue
   * still agrees with the plan; once the plan has changed, the track now due
   * is placed directly after the current one.
   */
  function maintainRoom() {
    const target = state.target
    const active = session
    if (
      !holdsSonosLease() ||
      target.kind !== 'room' ||
      !active ||
      active.item.kind !== 'track' ||
      active.pendingRoomIndex !== undefined ||
      roomBusy > 0 ||
      now() < roomRetryAt ||
      rejoining === run
    )
      return
    const plan = planned().map((next) => next.item)
    const tail = active.sent.slice(active.index + 1)
    const head = plan[0]
    const agrees = tail.every((item, at) => plan[at]?.uri === item.uri)
    let mode: 'append' | 'next' = 'append'
    let added: PlayableItem | undefined
    if (agrees) {
      const following = plan[tail.length]
      const queued = active.sent
        .slice(active.index)
        .some((item) => item.uri === following?.uri)
      if (following && !queued && tail.length < ROOM_AHEAD) added = following
    } else if (head && tail[0]?.uri !== head.uri) {
      mode = 'next'
      added = head
    }
    if (!added) return
    const generation = roomRun
    const sent = [...active.sent]
    // Record the possible addition before sending. Sonos may play it even
    // when the phone sleeps before the reply arrives.
    const index = mode === 'append' ? active.sent.length : active.index + 1
    sent.splice(index, 0, added)
    session = { ...active, sent, pendingRoomIndex: index }
    roomSend(target.room, {
      mode,
      uris: [added.uri],
      play: latest ? !latest.paused : true,
    }).then(
      () => {
        if (generation !== roomRun || disposed) return
        if (session?.sent === sent)
          session = { ...session, pendingRoomIndex: undefined }
        maintainRoom()
      },
      (error: unknown) => {
        if (
          generation !== roomRun ||
          disposed ||
          session?.sent !== sent ||
          session.pendingRoomIndex !== index
        )
          return
        // An unanswered write may have succeeded. Don't send it twice or
        // append past a track that may be missing from the room.
        if (session.index < index && roomLoadRejected(error)) {
          roomRetryAt = now() + ROOM_RETRY_MS
          session = {
            ...session,
            sent: active.sent,
            pendingRoomIndex: undefined,
          }
          fail(error)
          return
        }
        roomAdditionFailure = unconfirmedRoomAddition(added)
        fail(error, roomAdditionFailure)
      },
    )
  }

  function unconfirmedRoomAddition(item: PlayableItem): PlaybackFailure {
    return {
      status: 'error',
      message: `Sonos hasn’t confirmed adding “${item.title}”. The player will wait before adding more songs.`,
    }
  }

  /** Only confirmed additions can count as played in a gap between reads. */
  function confirmedRoomQueue(active: PlaybackSession): PlaybackSession {
    const index = active.pendingRoomIndex
    if (index === undefined) return active
    return {
      ...active,
      pendingRoomIndex: undefined,
      sent: active.sent.filter((_, at) => at !== index),
    }
  }

  /** An earlier track cannot tell us whether an append reached the room. */
  function reconcileRoomAddition(snapshot: PlaybackSnapshot | null) {
    const active = session
    const index = active?.pendingRoomIndex
    if (!active || index === undefined || !snapshot?.trackUri) return
    const reached = active.sent.findIndex(
      (item, at) => at >= active.index && item.uri === snapshot.trackUri,
    )
    if (reached < index) return
    // An insert that never arrived must not count as a played queue item.
    session =
      reached === index
        ? { ...active, pendingRoomIndex: undefined }
        : confirmedRoomQueue(active)
    if (roomAdditionFailure && state.failure === roomAdditionFailure)
      set({ failure: null })
    roomAdditionFailure = null
  }

  function sendRemote(command: () => Promise<void>) {
    remoteCommandRevision += 1
    const sent = remoteCommand ? remoteCommand.then(command) : command()
    const done = () => {
      if (remoteCommand === finished) remoteCommand = null
    }
    const finished = sent.then(done, done)
    remoteCommand = finished
    return sent
  }

  /** Read the device promptly after an edit, coalescing changes made together. */
  function refreshDeviceQueue() {
    if (state.target.kind === 'remote' && session && !connectRun) {
      remoteQueueCheckAt = 0
      schedule(REMOTE_QUEUE_DEBOUNCE_MS)
    } else if (
      holdsSonosLease() &&
      state.target.kind === 'room' &&
      session &&
      latest
    )
      schedule(FOLLOW_UP_MS)
  }

  /**
   * Spotify appends after its native queue and before the playback context.
   * A previous app start may already have put manual tracks in the context.
   * Only insert at the place Spotify can actually give the new entry.
   */
  function nextNativeEntry(active: PlaybackSession) {
    const tail = active.sent.slice(active.index + 1)
    const queued = Math.max(0, (active.queuedThrough ?? 0) - active.index)
    if (queued >= FOLLOWING_LIMIT || queued > tail.length) return null
    for (let i = 0; i < queued; i += 1) {
      if (state.queue[i]?.item.uri !== tail[i]?.uri) return null
    }
    const entry = state.queue[queued]
    if (
      !entry ||
      entry.item.kind !== 'track' ||
      active.sent
        .slice(active.index)
        .some((item) => item.uri === entry.item.uri)
    )
      return null
    return { entry, tail, queued }
  }

  /** Stage manual additions without starting, seeking or resuming the current track. */
  async function updateRemoteQueue(
    deviceId: string,
    snapshot: PlaybackSnapshot,
  ) {
    const active = session
    if (
      connectRun ||
      !active ||
      active.phase !== 'playing' ||
      active.item.kind !== 'track' ||
      remoteSourceUnavailable ||
      queueReadForbidden ||
      remoteCommand ||
      now() < remoteQueueCheckAt ||
      rejectedRemoteTrack === active.item ||
      !snapshot.trackUri ||
      snapshot.trackUri !== active.anchorUri ||
      snapshot.contextUri?.startsWith('spotify:playlist:') ||
      rejoining !== null
    )
      return
    const addition = nextNativeEntry(active)
    if (!addition) return
    const { entry, queued, tail } = addition
    const revision = remoteCommandRevision
    const current = () =>
      !disposed &&
      !connectRun &&
      session === active &&
      state.target.kind === 'remote' &&
      state.target.device.id === deviceId
    const matches = (
      reported: { uri: string; linkedFromUri: string | null },
      uri: string,
    ) => reported.uri === uri || reported.linkedFromUri === uri
    let observed: Awaited<ReturnType<PlayerApi['queue']>>
    try {
      observed = await api.queue()
    } catch (error) {
      if (error instanceof PlaybackApiError && error.status === 403)
        queueReadForbidden = true
      if (current()) rejectedRemoteTrack = active.item
      return
    }
    if (
      !current() ||
      revision !== remoteCommandRevision ||
      nextNativeEntry(active)?.entry !== entry ||
      !observed.current ||
      !matches(observed.current, snapshot.trackUri)
    )
      return
    const prefixMatches = (expected: PlayableItem[], required: number) =>
      observed.upcoming.length >= Math.min(expected.length, required) &&
      observed.upcoming.slice(0, expected.length).every((item, i) => {
        const expectedItem = expected[i]
        return expectedItem !== undefined && matches(item, expectedItem.uri)
      })
    const revised = [
      ...tail.slice(0, queued),
      entry.item,
      ...tail.slice(queued),
    ]
    const sent = [active.item, ...revised]
    // A previous append may have arrived even if its reply was lost. Follow
    // what is already there without assuming Spotify put it in its native queue.
    if (prefixMatches(revised, queued + 1)) {
      session = { ...active, sent, index: 0, queuedThrough: queued }
      set({})
      return
    }
    // The account queue can also have entries added elsewhere. Recheck
    // later when its reported insertion point differs from the app's plan.
    if (
      !prefixMatches(tail, queued + 1) ||
      (!tail.length && observed.upcoming.length) ||
      observed.upcoming.some((item) => matches(item, entry.item.uri))
    ) {
      remoteQueueCheckAt = now() + IDLE_POLL_MS
      return
    }
    if (
      !snapshot.paused &&
      snapshot.durationMs > 0 &&
      positionAt(snapshot, now()) >= snapshot.durationMs - FOLLOW_UP_MS
    )
      return

    const pending = { active, sent, queuedThrough: queued + 1 }
    pendingRemoteQueue = pending
    set({})
    try {
      await sendRemote(() => api.enqueue(deviceId, entry.item.uri))
      if (!current()) return
      session = {
        ...active,
        sent,
        index: 0,
        queuedThrough: pending.queuedThrough,
      }
      set({ failure: null })
      pendingRemoteQueue = null
      if (nextNativeEntry(session)) schedule(REMOTE_QUEUE_DEBOUNCE_MS)
    } catch (error) {
      if (!current()) return
      // A lost response may still have queued the track. Never retry this
      // non-idempotent write while the same track is on the device.
      rejectedRemoteTrack = active.item
      if (error instanceof PlaybackApiError && error.status < 500)
        pendingRemoteQueue = null
      fail(error)
    }
  }

  /**
   * Starts an item; `ahead` is a short wait for the tracks that follow it and
   * `from` is where in its first track to start.
   */
  async function start(
    item: PlayableItem,
    ahead?: Promise<void>,
    from = 0,
    manage: ManageConnect = false,
  ) {
    let target = state.target
    if (!canControl(target)) return
    const lease = sonosLease
    if (isObserved(target)) {
      const room = roomBehind(target)
      if (!room) {
        refused()
        return
      }
      // Sonos takes over the group from the Spotify session it was playing.
      fallback = null
      set({ target: room, volume: targetVolume(target), findingSonos: false })
      target = room
    }
    run += 1
    const started = run
    pendingRemoteQueue = null
    remoteQueueCheckAt = 0
    remoteSourceUnavailable = false
    rejectedRemoteTrack = null
    resume = null
    listen = null
    sighted = null
    // Starting the item the device is already on plays that same track.
    const replaced = heard !== item.uri && heardFor !== item.uri ? heard : null
    session = startSession(item, now(), replaced)
    expandedAlbum = undefined
    used = true
    latest = null
    skippedAt = null
    sawLocalState = false
    missing = 0
    left = null
    set({
      active: true,
      current: item,
      snapshot: null,
      starting: true,
      startAccepted: false,
      failure: null,
      rejoin: null,
    })
    const attempt = trace
    const commandContext = diagnosticContext()
    const report: PlaybackTrace = (stage, details) =>
      attempt?.(stage, { ...commandContext, ...details })
    try {
      if (target.kind === 'room') {
        roomRun += 1
        roomRetryAt = 0
        roomExpected = null
        if (item.kind === 'track') describeRoomTrack(item.uri)
        const skip =
          item.kind === 'album' && item.startUri
            ? await api.albumTrackIndex(item.uri, item.startUri)
            : 0
        if (started !== run || !holdsSonosLease(lease)) return
        report?.('command', { reason: 'pending' })
        await roomSend(target.room, {
          mode: 'replace',
          uris: [item.uri],
          play: true,
          ...(skip > 0 ? { skip } : {}),
          ...(from > 0 ? { positionMs: Math.round(from) } : {}),
        })
        if (started !== run || !holdsSonosLease(lease)) return
        report?.('command', { reason: 'accepted' })
        set({ startAccepted: true })
        // Sonos has accepted the track; its own report follows a second later.
        if (item.kind === 'track') expectRoomTrack(item, from, false)
        // The tracks that follow may still be resolving; they are added as
        // they become known.
        maintainRoom()
        schedule(FOLLOW_UP_MS)
        return
      }
      const [deviceId] = await Promise.all([
        target.kind === 'local' ? ensureLocal() : target.device.id,
        ahead,
        target.kind === 'local'
          ? activation?.catch(() => {
              throw new SdkFailure('activation')
            })
          : undefined,
      ])
      if (started !== run || disposed) return
      const managed = manage && options.serverConnect
      const following = managed ? [] : followingFor(item)
      if (session)
        session = {
          ...session,
          sent: [item, ...following],
          ...(managed &&
            item.kind === 'album' && {
              albumKey: `album-${crypto.randomUUID()}`,
            }),
        }
      const play = async () => {
        if (started !== run || disposed) return
        report?.('command', { reason: 'pending' })
        try {
          await api.play(deviceId, playRequest(item, following, from))
          report?.('command', { reason: 'accepted' })
        } catch (error) {
          if (error instanceof PlaybackApiError)
            report?.('command', {
              reason: 'command-failed',
              status: error.status,
            })
          throw error
        }
      }
      if (target.kind === 'remote')
        await sendRemote(async () => {
          if (started !== run || disposed) return
          if (managed && manage !== 'next')
            await skipConnectLeftovers(deviceId, report)
          await play()
        })
      else await onLocalDevice(deviceId, play)
      if (started !== run) return
      if (managed) {
        connectRun = crypto.randomUUID()
        connectTarget = savedTarget()
        connectSnapshot =
          target.kind === 'local' && session?.phase === 'playing'
            ? latest
            : null
        retainedConnectSource = null
        if (session && target.kind === 'remote') session.phase = 'playing'
        set({
          startAccepted: true,
          starting: false,
          connectManaged: true,
          albumFirst: currentAlbum(item),
        })
      } else set({ startAccepted: true })
      schedule(FOLLOW_UP_MS)
    } catch (error) {
      if (
        started !== run ||
        (target.kind === 'room' && !holdsSonosLease(lease))
      )
        return
      detach()
      fail(error)
    }
  }

  /**
   * Skips the tracks an earlier Connect run left at the head of Spotify's
   * queue. Spotify keeps them through a new start, plays them before the rest
   * of what was started and has no request that removes them. Entries this
   * app did not add stay.
   */
  async function skipConnectLeftovers(deviceId: string, report: PlaybackTrace) {
    try {
      const left = [
        ...((await options.takeConnectLeftovers?.(connectRun)) ?? []),
      ]
      if (!left.length) return
      const { upcoming } = await api.queue()
      // A left track Spotify lists under its own URI is not also the entry of
      // the same name that someone added in the Spotify app.
      const listed = (uri: string) =>
        upcoming.some((row) => uri === row.uri || uri === row.linkedFromUri)
      let ahead = 0
      for (const row of upcoming) {
        const exact = left.findIndex(
          ({ uri }) => uri === row.uri || uri === row.linkedFromUri,
        )
        const at =
          exact >= 0
            ? exact
            : left.findIndex(
                ({ uri, title }) => !listed(uri) && sameName(title, row.name),
              )
        if (at < 0) break
        left.splice(at, 1)
        ahead += 1
      }
      report('connect', { reason: 'leftovers', queued: ahead })
      // A newer start waits for these: the tracks are no longer on record.
      for (let skipped = 0; skipped < ahead && !disposed; skipped++)
        await api.next(deviceId)
    } catch {
      // The start goes ahead; what was not skipped plays before its next track.
    }
  }

  function startNext(manage: ManageConnect = false): boolean {
    const [next, ...rest] = state.queue
    if (!next) {
      const nextSource = startSourceNext(manage)
      trace?.(nextSource ? 'advance' : 'ended', {
        ...diagnosticContext(),
        reason: nextSource ? 'source' : 'no-next-track',
      })
      return nextSource
    }
    trace?.('advance', {
      ...diagnosticContext(),
      sourceIndex: undefined,
      reason: 'queue',
      spotifyTrackId: playbackSpotifyId('track', next.item.uri),
    })
    sourceStarting = false
    currentFromSource = false
    set({ queue: rest })
    void start(next.item, undefined, 0, manage)
    return true
  }

  /** A device this app cannot start playback on plays only what it was sent. */
  function continueQueue(): boolean {
    return startable(state.target) && startNext()
  }

  function take(next: Planned) {
    if (next.from === 'queue')
      set({ queue: state.queue.filter((entry) => entry !== next.entry) })
    else if (source) takeSource(source, next.entry)
  }

  /**
   * Counts the tracks a device was given as played, up to and including the
   * one at `to`, and returns how that one was planned. Only tracks the
   * device was given count: one queued after they were sent is still due.
   */
  function pass(
    active: PlaybackSession,
    to: number,
    alsoReached?: ReadonlySet<string>,
  ): Planned | null {
    const reached = new Set(
      active.sent.slice(active.index + 1, to + 1).map((sent) => sent.uri),
    )
    const last = active.sent[to]
    let found: Planned | null = null
    for (const next of planned(true)) {
      if (alsoReached && !alsoReached.has(next.item.uri)) continue
      if (!reached.delete(next.item.uri)) continue
      take(next)
      if (next.item.uri === last?.uri) found = next
    }
    return found
  }

  /**
   * The device moved to another of the tracks sent with the current one, by
   * itself or through a skip made on it. The queue follows the device, except
   * that a device this app can start gets the track now due when it moved to
   * a track the queue no longer has next.
   */
  function advanced(
    after: PlaybackSnapshot,
    event: SessionEvent,
  ): 'followed' | 'restarted' | null {
    const active = session
    if (!active || active.item.kind !== 'track' || !after.trackUri) return null
    let index = givenIndex(active.sent, active.index + 1, after)
    // Spotify may play another recording of the track that was due.
    if (
      index < 0 &&
      event === 'finished' &&
      !after.paused &&
      after.positionMs <= SUCCESSOR_WITHIN_MS &&
      active.index + 1 < active.sent.length
    )
      index = active.index + 1
    // A finished list returns to its first track, which is not a step back.
    if (index < 0 && event === 'left')
      index = givenIndex(active.sent.slice(0, active.index), 0, after)
    const item = active.sent[index]
    if (!item) return null
    const plan = planned()
    const at = plan.findIndex((next) => next.item.uri === item.uri)
    const due = plan[at]
    // The planned tracks before it are ones the device has already passed.
    const passed = new Set(
      active.sent.slice(active.index + 1, index).map((sent) => sent.uri),
    )
    const inStep =
      at >= 0 && plan.slice(0, at).every((next) => passed.has(next.item.uri))
    if (startable(state.target) && index > active.index && !inStep) {
      if (startNext()) return 'restarted'
      const target = state.target
      const removedNative =
        target.kind === 'remote' &&
        index <= (active.queuedThrough ?? 0) &&
        !after.contextUri?.startsWith('spotify:playlist:') &&
        (item.uri === after.trackUri || item.uri === after.linkedFromUri)
      if (at < 0 && (target.kind === 'room' || removedNative)) {
        // Nothing is due and a removed entry has just started on the device.
        if (target.kind === 'room')
          sonosSend(target.room.id, { action: 'pause' })
        else if (!after.paused) {
          guard(sendRemote(() => api.pause(target.device.id)))
          expect({ paused: true })
        }
        detach()
        set({ current: null })
        return 'restarted'
      }
    }
    for (const passed of plan.slice(0, at + 1)) take(passed)
    if (due) currentFromSource = due.from === 'source'
    session = {
      ...active,
      item,
      index,
      anchorUri: after.trackUri,
      verifiedRecordingUri: undefined,
    }
    skippedAt = null
    set({ current: item })
    return 'followed'
  }

  function publish(after: PlaybackSnapshot) {
    // Until the requested item starts, the device still reports what it was
    // playing before.
    if (session?.phase === 'starting' || sourceStarting) return
    if (
      session?.item.kind === 'track' &&
      after.linkedFromUri === session.item.uri &&
      after.trackUri &&
      after.trackUri !== session.item.uri &&
      session.verifiedRecordingUri !== after.trackUri
    )
      session.verifiedRecordingUri = after.trackUri
    if (sameShown(state.snapshot, after) && !state.starting) {
      if (options.needsObservation?.() && observation !== state.observation)
        set({ observation })
      return
    }
    set({ active: true, snapshot: after, starting: false, observation })
  }

  /** The Spotify device a start is sent to; a Sonos room is not one. */
  function startDevice() {
    const target = state.target
    return target.kind === 'local'
      ? localId
      : target.kind === 'remote'
        ? target.device.id
        : null
  }

  /**
   * Asks Spotify which recording it plays for the track being started, to
   * tell that recording from other music beginning on a device this page has
   * not heard play. A track of the same name is taken for the recording.
   */
  function verifyStart(active: PlaybackSession, began: PlaybackSnapshot) {
    if (verifying === run) return
    verifying = run
    const started = run
    api
      .recording(active.item.uri)
      .then(
        (recording) => ({
          playsAs:
            recording && sameName(recording.name, began.trackName)
              ? began.trackUri
              : (recording?.uri ?? null),
          verifiedRecordingUri:
            recording?.uri === active.item.uri ? undefined : recording?.uri,
        }),
        // Spotify could not say, so the track that began is taken for it.
        () => ({ playsAs: null }),
      )
      .then((verification) => {
        if (started !== run || disposed || session?.phase !== 'starting') return
        session = { ...session, ...verification }
        if (latest) observe(latest, observation?.target)
      })
  }

  /** A lost Connect session can still have a playable buffer. Rejoin only
   * after the device reports the requested step, keeping Next from in sync. */
  function rejoinSkippedBuffer(
    after: PlaybackSnapshot,
    device?: PlaybackTarget | null,
  ) {
    const pending = skippedBuffer
    if (!pending) return
    if (
      session ||
      connectRun ||
      pending.run !== run ||
      skippedAt === null ||
      now() - skippedAt > START_TIMEOUT_MS ||
      device?.kind !== 'remote' ||
      device.device.id !== pending.deviceId
    ) {
      skippedBuffer = null
      return
    }
    const next = planned()[0]
    // A queued repeat keeps the URI. A stale report at the old playhead
    // must not consume it before the recording actually starts again.
    const restarted =
      latest &&
      !after.paused &&
      after.positionMs <= SUCCESSOR_WITHIN_MS &&
      after.positionMs + 1_500 < latest.positionMs
    if (
      !next ||
      next.item !== pending.tracks[0] ||
      !playbackReportsTrack(after, next.item.uri) ||
      (latest?.trackUri === after.trackUri && !restarted)
    )
      return
    skippedBuffer = null
    skippedAt = null
    take(next)
    currentFromSource = next.from === 'source'
    session = {
      ...startSession(next.item, now()),
      phase: 'playing',
      anchorUri: after.trackUri,
      sent: pending.tracks,
      queuedThrough: pending.tracks.length - 1,
    }
    connectRun = `transfer-${crypto.randomUUID()}`
    connectSnapshot = after
    latest = after
    set({
      current: next.item,
      connectManaged: true,
      albumFirst: currentAlbum(next.item),
    })
  }

  function observe(reported: PlaybackSnapshot, device?: PlaybackTarget | null) {
    const after = withVerifiedPlaybackTrack(
      reported,
      session?.item ?? null,
      session?.verifiedRecordingUri,
    )
    if (device) observation = { snapshot: after, target: device }
    rejoinSkippedBuffer(after, device)
    if (connectRun && session?.phase !== 'starting') {
      latest = after
      publish(after)
      return
    }
    const before = latest
    if (
      session?.phase === 'playing' &&
      before &&
      after.at - before.at > WATCHED_MS
    ) {
      recheck(after)
      return
    }
    latest = after
    if (session && startDevice() && startUnverified(session, after)) {
      // The item is not shown as playing until Spotify has answered.
      verifyStart(session, after)
      return
    }
    if (session && startIgnored(session, after)) {
      // Spotify can accept a start and then play what the device already
      // had, from its beginning. That is reported and the music left as it
      // is: a start is only ever sent when it is asked for.
      detach()
      trace?.('failed', { reason: 'ignored' })
      set({ current: null, failure: NOT_STARTED })
    }
    if (after.trackUri && session?.phase !== 'starting') {
      heard = after.trackUri
      heardFor = session?.sent[session.index]?.uri ?? null
    }
    if (resume && !session && !after.paused) {
      if (rejoinKept(after)) return
      // Something else plays now, so the kept item is no longer current.
      resume = null
      set({ current: null })
    }
    const pending = pendingRemoteQueue
    const appended = pending?.sent[pending.queuedThrough]
    if (
      pending &&
      pending.active === session &&
      appended &&
      state.target.kind === 'remote' &&
      !after.contextUri?.startsWith('spotify:playlist:') &&
      (after.trackUri === appended.uri || after.linkedFromUri === appended.uri)
    ) {
      session = {
        ...pending.active,
        sent: pending.sent,
        index: 0,
        queuedThrough: pending.queuedThrough,
      }
      pendingRemoteQueue = null
    }
    if (session) {
      const active = session
      const starting = active.phase === 'starting'
      const step = stepSession(active, before, after, skippedAt)
      session = step.session
      if (starting && session.phase === 'playing') {
        if (connectRun && device?.kind === 'local') connectSnapshot = after
        trace?.('started', {
          ...diagnosticContext(),
          reason: after.paused ? 'paused' : 'observed',
          spotifyTrackId: playbackSpotifyId('track', after.trackUri),
        })
      }
      const moved =
        step.event === 'none' || starting ? null : advanced(after, step.event)
      if (moved === 'restarted') return
      if (moved === 'followed') {
        trace?.('advance', {
          ...diagnosticContext(),
          reason: currentFromSource ? 'source' : 'queue',
        })
        publish(after)
        findSonos()
        return
      }
      if (
        step.event === 'finished' &&
        queueContinues(active, before, after) &&
        continueQueue()
      )
        return
      if (step.event !== 'none') {
        // The item ended with nothing queued, or other playback replaced it.
        trace?.(starting ? 'failed' : 'ended', {
          reason: starting
            ? 'ignored'
            : step.event === 'left'
              ? 'superseded'
              : 'no-next-track',
        })
        detach()
        if (step.event === 'left' && !starting) clearSource()
        set({
          current: null,
          failure: starting ? NOT_STARTED : state.failure,
        })
      }
    }
    publish(after)
    findSonos()
  }

  /**
   * Looks up the Sonos group behind a restricted device, once per device and
   * track, so its controls work through the Sonos connection.
   */
  function findSonos() {
    const sonos = options.sonos
    const target = state.target
    const track = latest?.trackUri
    if (!sonos || !holdsSonosLease() || !isObserved(target)) {
      sonosTries = 0
      if (state.findingSonos) set({ findingSonos: false })
      return
    }
    if (!track) return
    const key = `${target.name}\n${target.type}\n${track}`
    if (key === sonosChecked || now() < sonosRetryAt) return
    const lease = sonosLease
    sonosChecked = key
    if (target.kind === 'restricted') set({ findingSonos: true })
    /** Sonos can take a moment to report playback that has just moved to it. */
    const again = () => {
      if (sonosChecked !== key) return
      sonosTries += 1
      if (sonosTries >= SONOS_TRIES) return
      sonosChecked = null
      sonosRetryAt = now() + SONOS_RETRY_MS
    }
    sonos.find(track, target.name).then(
      (group) => {
        const current = state.target
        if (
          !holdsSonosLease(lease) ||
          sonosChecked !== key ||
          !sameDevice(current, target) ||
          !isObserved(current)
        )
          return
        const { name, type } = current
        if (group) {
          sonosTries = 0
          set({
            target: { kind: 'sonos', name, type, group },
            volume: volumeTimer ? state.volume : group.volume,
            findingSonos: false,
          })
          return
        }
        again()
        set({
          findingSonos: sonosChecked === null,
          ...(current.kind === 'sonos'
            ? { target: { kind: 'restricted', name, type }, volume: null }
            : {}),
        })
      },
      // A failed lookup leaves the device shown only; the next track tries again.
      () => {
        if (holdsSonosLease(lease) && sonosChecked === key)
          set({ findingSonos: false })
      },
    )
  }

  function groupId(target: SonosTarget) {
    return target.kind === 'room' ? target.room.id : target.group.id
  }

  /**
   * Sends a command to a Sonos group, after `after` when given. The group is
   * read again once Sonos has answered, not before: a report from before the
   * answer would undo what the command is expected to change.
   */
  function sonosCommand(
    groupId: string,
    command: SonosCommand,
    after?: Promise<unknown>,
  ): Promise<void> {
    const sonos = options.sonos
    if (!sonos || !holdsSonosLease()) return Promise.resolve()
    const lease = sonosLease
    const generation = roomRun
    const paused = latest?.paused
    const waiting =
      after &&
      command.action === 'next' &&
      session &&
      session.pendingRoomIndex === session.index + 1
        ? session.sent[session.index + 1]
        : undefined
    sonosPending += 1
    sonosEpoch += 1
    const send = () => {
      if (!holdsSonosLease(lease) || generation !== roomRun)
        return Promise.resolve()
      if (waiting) {
        if (!session || !latest || roomExpected?.uri !== waiting.uri)
          return Promise.resolve()
        const confirmed =
          session.pendingRoomIndex !== session.index + 1 &&
          session.sent[session.index + 1] === waiting
        if (
          (latest.paused && (!paused || !confirmed)) ||
          now() >= roomExpected.until
        ) {
          roomExpected = null
          set({ current: session.item, snapshot: latest })
          return Promise.resolve()
        }
        // A skip after an unsuccessful insert could play the old successor.
        // Use the same explicit start as Next after a lost reply.
        if (!confirmed) {
          startNext()
          return Promise.resolve()
        }
        expectRoomTrack(waiting, 0, latest.paused)
      }
      return sonos.command(groupId, command)
    }
    const sent = after ? after.then(send) : send()
    const answered = () => {
      if (!holdsSonosLease(lease)) return
      sonosPending -= 1
      sonosEpoch += 1
      if (sonosPending === 0 && state.target.kind === 'room') schedule(0)
    }
    sent.then(answered, answered)
    return sent
  }

  function sonosSend(
    groupId: string,
    command: SonosCommand,
    after?: Promise<unknown>,
  ) {
    const lease = sonosLease
    sonosCommand(groupId, command, after).catch((error: unknown) => {
      if (!holdsSonosLease(lease)) return
      // The group may have changed; look it up again with the next report.
      sonosChecked = null
      roomExpected = null
      fail(error)
    })
  }

  /**
   * Shows the track a Sonos group was told to play before the group reports
   * it, which takes a second or more.
   */
  function expectRoomTrack(
    item: PlayableItem,
    positionMs: number,
    paused: boolean,
    preview = false,
  ) {
    const at = now()
    roomExpected = { uri: item.uri, until: at + ROOM_EXPECT_MS }
    const expected = roomTrack({
      trackUri: item.uri,
      linkedFromUri: null,
      trackName: '',
      artists: '',
      albumName: '',
      albumUri: null,
      artistLinks: [],
      artworkUrl: null,
      durationMs: 0,
      positionMs,
      paused,
      contextUri: null,
      hasNext: null,
      trackNumber: null,
      discNumber: null,
      at,
    })
    // While Next waits for an insert, show the selection without taking it
    // out of the queue. A pause can still cancel the skip.
    if (preview) set({ current: item, snapshot: expected })
    else observe(expected)
  }

  /** Reads Spotify's details of a track a Sonos group plays, once. */
  function describeRoomTrack(uri: string) {
    if (
      !holdsSonosLease() ||
      roomTracks.has(uri) ||
      describingRoomTracks.has(uri)
    )
      return
    const lease = sonosLease
    describingRoomTracks.add(uri)
    api.track(uri).then(
      (details) => {
        if (!holdsSonosLease(lease)) return
        describingRoomTracks.delete(uri)
        roomTracks.set(uri, details)
        if (state.target.kind !== 'room' || latest?.trackUri !== uri) return
        latest = roomTrack(latest)
        publish(latest)
      },
      // The track stays as Sonos and the queue describe it.
      () => {
        if (!holdsSonosLease(lease)) return
        describingRoomTracks.delete(uri)
        roomTracks.set(uri, null)
      },
    )
  }

  /**
   * Sonos reports only the URI of a track it loaded by ID. Its name, artists,
   * artwork and length come from Spotify, and until that answers, from the
   * item this app queued.
   */
  function roomTrack(snapshot: PlaybackSnapshot): PlaybackSnapshot {
    const uri = snapshot.trackUri
    if (!uri || (snapshot.trackName && snapshot.durationMs > 0)) return snapshot
    describeRoomTrack(uri)
    const details = roomTracks.get(uri)
    if (details)
      return {
        ...snapshot,
        ...details,
        // The session follows the URI the group reports.
        trackUri: uri,
        linkedFromUri: details.trackUri === uri ? details.linkedFromUri : null,
        ...(details.trackUri &&
        details.trackUri !== uri &&
        details.linkedFromUri === uri
          ? { relinkedTrackUri: details.trackUri }
          : {}),
        albumUri: details.albumUri ?? snapshot.albumUri,
        artworkUrl: details.artworkUrl ?? snapshot.artworkUrl,
      }
    const item =
      session?.sent.find((sent) => sent.uri === uri) ??
      (state.current?.uri === uri ? state.current : null)
    if (!item) return snapshot
    return {
      ...snapshot,
      trackName: snapshot.trackName || item.title,
      artists: snapshot.artists || item.artist,
      albumName: snapshot.albumName || item.albumTitle,
      artworkUrl: snapshot.artworkUrl ?? item.artworkUrl,
    }
  }

  function scrobbling() {
    return holdsSonosLease() && options.scrobbles?.enabled() === true
  }

  /** Spotify's details of a track, as read for the dock where they were. */
  function trackDetails(uri: string): Promise<TrackDetails | null> {
    if (!holdsSonosLease()) return Promise.resolve(null)
    const lease = sonosLease
    const known = roomTracks.get(uri)
    if (known) return Promise.resolve(known)
    return api.track(uri).then(
      (details) => {
        if (!holdsSonosLease(lease)) return null
        roomTracks.set(uri, details)
        return details
      },
      () => null,
    )
  }

  function trackLengths(items: readonly PlayableItem[]) {
    return Promise.all(
      items
        .filter((item) => item.kind === 'track')
        .map(async ({ uri }) => ({
          uri,
          durationMs: (await trackDetails(uri))?.durationMs ?? 0,
        })),
    )
  }

  /**
   * Hands plays on for scrobbling under the names Spotify has for them, and
   * the queued item's where Spotify cannot be asked. Only the first artist is
   * named, as in Spotify's own scrobbles.
   */
  function reportPlays(plays: readonly RoomPlay[], given: PlaybackSession) {
    const scrobbles = options.scrobbles
    if (!scrobbles || plays.length === 0 || !holdsSonosLease())
      return Promise.resolve(false)
    const lease = sonosLease
    return Promise.all(
      plays.map(async ({ uri, startedAt }): Promise<LastfmPlay[]> => {
        const details = await trackDetails(uri)
        const item = given.sent.find(
          (sent) => sent.kind === 'track' && sent.uri === uri,
        )
        const track = details?.trackName || item?.title || ''
        const artist =
          details?.artistLinks[0]?.name ||
          item?.credits?.[0]?.name ||
          item?.artist ||
          ''
        if (!track || !artist) return []
        return [
          {
            trackUri: uri,
            track,
            artist,
            album: details?.albumName || item?.albumTitle || '',
            durationMs: details ? Math.round(details.durationMs) : null,
            startedAt: Math.round(startedAt),
          },
        ]
      }),
    ).then((found) => {
      const known = found.flat()
      if (!known.length || !holdsSonosLease(lease)) return false
      scrobbles.report(known)
      return true
    })
  }

  /**
   * Counts what a Sonos group has played of the tracks this app gave it
   * since it was last read, and reports each track once enough of it was
   * heard. Other music on the group is not counted.
   */
  function heardRoom(after: PlaybackSnapshot) {
    const active = session
    if (
      !scrobbling() ||
      state.target.kind !== 'room' ||
      active?.phase !== 'playing' ||
      !after.trackUri ||
      sentIndex(active, after) !== active.index
    )
      return
    const before = sighted
    const reached: Sighting = {
      uri: after.trackUri,
      index: active.index,
      positionMs: after.positionMs,
      at: after.at,
    }
    const step = hearRoom(
      listen,
      before,
      { ...reached, durationMs: after.durationMs },
      active.startedAt,
    )
    sighted = reached
    listen = step.listen
    if (before && step.earlier) {
      const lease = sonosLease
      const { listen: left, budgetMs } = step.earlier
      const passed =
        active.item.kind === 'track'
          ? active.sent.slice(before.index + 1, reached.index)
          : []
      // A track already reported with none passed since leaves nothing to add.
      if (passed.length > 0 || !left?.reported)
        void Promise.all([
          left && left.durationMs > 0
            ? left.durationMs
            : trackDetails(before.uri).then(
                (details) => details?.durationMs ?? 0,
              ),
          trackLengths(passed),
        ]).then(([beforeDurationMs, lengths]) => {
          if (!holdsSonosLease(lease)) return
          reportPlays(
            earlierPlays({
              listen: left,
              before,
              beforeDurationMs,
              passed: lengths,
              budgetMs,
              until: reached.at - reached.positionMs,
            }),
            active,
          )
        })
    }
    if (!listenDue(listen)) return
    const due = listen
    if (
      reportingListen?.uri === due.uri &&
      reportingListen.startedAt === due.startedAt
    )
      return
    reportingListen = due
    const lease = sonosLease
    void reportPlays([{ uri: due.uri, startedAt: due.startedAt }], active).then(
      (reported) => {
        if (!holdsSonosLease(lease)) return
        if (reportingListen === due) reportingListen = null
        // Do not save a play as reported if lease loss prevented the report.
        if (
          reported &&
          listen?.uri === due.uri &&
          listen.startedAt === due.startedAt
        )
          listen = { ...listen, reported: true }
      },
    )
  }

  /**
   * A Sonos group played everything it was given and stopped while it was
   * not read: the tracks from the one it was last on are counted as played,
   * as far as the time since allows.
   */
  function heardToEnd(active: PlaybackSession) {
    const before = sighted
    const left = listen?.uri === before?.uri ? listen : null
    listen = null
    sighted = null
    if (!scrobbling() || !before) return
    const lease = sonosLease
    const budgetMs = now() - before.at
    const rest =
      active.item.kind === 'track' ? active.sent.slice(before.index + 1) : []
    void Promise.all([
      left && left.durationMs > 0
        ? left.durationMs
        : trackDetails(before.uri).then((details) => details?.durationMs ?? 0),
      trackLengths(rest),
    ]).then(([beforeDurationMs, lengths]) => {
      if (!holdsSonosLease(lease)) return
      reportPlays(
        finishedPlays({
          listen: left,
          before,
          beforeDurationMs,
          rest: lengths,
          budgetMs,
        }),
        active,
      )
    })
  }

  /**
   * The tracks of a Sonos group's queue that the account's play history
   * lists since the group was last read, up to the one now `due`. Spotify
   * dates a play by its end.
   */
  function heardInHistory(
    active: PlaybackSession,
    history: readonly PlayedTrack[],
    since: number,
    due: number,
  ) {
    const left = listen
    const next = active.sent[due]
    const latest = Math.max(since, ...history.map((entry) => entry.playedAt))
    // The group is counted from the track now due, should it play on.
    listen = null
    sighted = next
      ? { uri: next.uri, index: due, positionMs: 0, at: latest }
      : null
    if (!scrobbling()) return
    const lease = sonosLease
    const played = active.sent.slice(active.index, due).flatMap((item) => {
      const entry = history.find(
        (heard) =>
          heard.playedAt > since &&
          (heard.uri === item.uri || sameName(heard.name, item.title)),
      )
      const reported = left?.uri === item.uri && left.reported
      return entry && !reported && item.kind === 'track'
        ? [{ uri: item.uri, endedAt: entry.playedAt }]
        : []
    })
    void Promise.all(
      played.map(async ({ uri, endedAt }) => ({
        uri,
        startedAt: endedAt - ((await trackDetails(uri))?.durationMs ?? 0),
      })),
    ).then((plays) => {
      if (holdsSonosLease(lease)) reportPlays(plays, active)
    })
  }

  /** Reads what a Sonos group plays and keeps its queue supplied. */
  async function pollRoom(target: RoomTarget) {
    const sonos = options.sonos
    // The answer to a command on its way starts the next read.
    if (!sonos || !holdsSonosLease() || sonosPending > 0) return
    const lease = sonosLease
    let reported: SonosGroupState
    let epoch: number
    const restored = restores
    do {
      epoch = sonosEpoch
      roomPolls += 1
      const reason = !session
        ? 'room-watching'
        : roomPlaying()
          ? 'room-playing'
          : 'room-paused'
      try {
        reported = await sonos.state(
          target.room.id,
          roomPolls % ROOM_VOLUME_EVERY === 1,
          reason,
        )
      } catch (error) {
        if (!holdsSonosLease(lease)) return
        throw error
      }
      if (
        !holdsSonosLease(lease) ||
        !sameDevice(state.target, target) ||
        restored !== restores
      )
        return
      pollErrors = 0
      // A report read across a command may predate it, so it is read again.
    } while (epoch !== sonosEpoch && sonosPending === 0)
    if (epoch !== sonosEpoch) return
    if (
      reported.volume !== undefined &&
      !volumeTimer &&
      reported.volume !== state.volume
    )
      set({ volume: reported.volume })
    const snapshot = roomSnapshot(reported, now())
    if (roomExpected) {
      if (
        snapshot?.trackUri !== roomExpected.uri &&
        now() < roomExpected.until
      ) {
        // The group has not caught up with what it was told to play.
        schedule(FOLLOW_UP_MS)
        return
      }
      roomExpected = null
    }
    if (!snapshot) {
      missed()
      if (missing === MISSING_STATES && (session || latest)) playbackStopped()
      return
    }
    missing = 0
    const shown = roomTrack(snapshot)
    reconcileRoomAddition(shown)
    observe(shown, target)
    heardRoom(shown)
    maintainRoom()
    // The track due next is described ahead, so a skip to it shows at once.
    const following = session?.sent[session.index + 1]
    if (following?.kind === 'track') describeRoomTrack(following.uri)
  }

  function observeLocal(payload: unknown) {
    const snapshot = sdkPlayback(payload, now())
    if (snapshot) {
      sawLocalState = true
      missing = 0
      observe(snapshot, LOCAL)
      if (!timer && !ticking && shouldPoll()) schedule(LOCAL_POLL_MS)
      return true
    }
    return false
  }

  /** The target once a followed device has gone quiet: the one chosen before it. */
  function quietTarget(): Partial<PlaybackState> {
    const restored = fallback ?? (isObserved(state.target) ? LOCAL : null)
    fallback = null
    if (!restored) return {}
    if (restored.kind === 'local') sawLocalState = false
    return {
      target: restored,
      volume: restored.kind === 'local' ? localVolume : restored.device.volume,
    }
  }

  /**
   * Picks the session up from what its device reports now, like a saved
   * session's device: followed where it still holds the queue, and left as
   * it is otherwise. This is for a device this page stopped following: one
   * last read too long ago to know what it played since, as after the
   * computer slept, or one that has gone quiet. Nothing is started on it.
   */
  function recheck(after: PlaybackSnapshot | null) {
    const seen = latest
    reattach(
      { snapshot: seen, current: state.current, savedAt: seen?.at ?? now() },
      after,
      UNFOLLOWED,
    )
  }

  /** The device no longer reports playback. */
  function playbackStopped() {
    if (sourceStarting) return
    if (connectRun) {
      latest = null
      set({ snapshot: null })
      return
    }
    if (session?.phase === 'starting')
      trace?.('failed', { reason: 'no-device' })
    const since = missing > 0 && quietAt !== null ? quietAt : now()
    const playing = session?.phase === 'playing' && latest !== null
    // A page that was not reading the device cannot tell that its track ran
    // out just now, so nothing follows by itself.
    const ended =
      playing &&
      latest !== null &&
      since - latest.at <= WATCHED_MS &&
      !latest.paused &&
      latest.durationMs > 0 &&
      positionAt(latest, now()) >= latest.durationMs
    roomExpected = null
    // A device can go quiet instead of resetting when its last track runs out.
    if (ended && continueQueue()) return
    if (playing && !ended) {
      // The item did not finish: it is kept to start again where it stopped.
      recheck(null)
      set(quietTarget())
      return
    }
    detach()
    latest = null
    set({
      active: used || state.queue.length > 0,
      snapshot: null,
      current: null,
      starting: false,
      ...quietTarget(),
    })
  }

  /**
   * Makes a device that was not chosen here the target. The earlier target
   * comes back once that device goes quiet.
   */
  function aim(target: FollowedTarget) {
    if (state.target.kind === 'local' || state.target.kind === 'remote')
      fallback ??= state.target
    missing = 0
    set({ target, volume: targetVolume(target) })
  }

  /** Follows playback on a device that was not chosen here. */
  function follow(target: FollowedTarget, snapshot: PlaybackSnapshot) {
    const sameRecording =
      options.serverConnect &&
      !connectRun &&
      state.target.kind === 'local' &&
      target.kind === 'remote' &&
      session?.phase === 'playing' &&
      session.item.kind === 'track' &&
      !snapshot.paused &&
      snapshot.trackUri !== null &&
      (snapshot.trackUri === session.anchorUri ||
        playbackReportsTrack(snapshot, session.item.uri)) &&
      (!snapshot.linkedFromUri ||
        snapshot.linkedFromUri === session.item.uri) &&
      !snapshot.contextUri?.startsWith('spotify:playlist:')
    const moved =
      sameRecording &&
      latest &&
      !latest.paused &&
      snapshot.at - latest.at <= WATCHED_MS &&
      Math.abs(snapshot.positionMs - positionAt(latest, snapshot.at)) <=
        TRANSFER_SETTLE_MS
    if (sameRecording && !moved) {
      detach()
      currentFromSource = false
      set({ current: null })
    }
    if (moved && session) session = { ...session, anchorUri: snapshot.trackUri }
    aim(target)
    observe(snapshot, target)
    if (moved && session?.phase === 'playing' && state.target === target) {
      connectRun = `transfer-${crypto.randomUUID()}`
      connectSnapshot = snapshot
      set({ connectManaged: true, albumFirst: currentAlbum(session.item) })
    }
  }

  /**
   * The device of the item kept here is heard again. It is picked up from
   * what it reports, which may be further on in the tracks it was given.
   */
  function rejoinKept(after: PlaybackSnapshot) {
    const kept = resume
    if (!kept?.given || session) return false
    session = kept.given
    reattach(
      { snapshot: state.snapshot, current: state.current, savedAt: kept.since },
      after,
      UNFOLLOWED,
    )
    return true
  }

  /**
   * Whether a paused device has moved on from the item kept here: to a
   * later one of its tracks, past all of them, or to other music.
   */
  function keptMoved(after: PlaybackSnapshot) {
    const given = resume?.given
    if (!given) return false
    const verdict = rejoinVerdict(given, state.snapshot, after, false)
    if (verdict.verdict === 'rejoined') return verdict.index > given.index
    return verdict.verdict === 'changed' || verdict.finished
  }

  /** The device Spotify reports playback on, if any. */
  function reported(
    remote: RemoteState,
  ): Exclude<PlaybackTarget, RoomTarget> | null {
    if (remote.device)
      return remote.device.id === localId
        ? LOCAL
        : { kind: 'remote', device: remote.device }
    if (!remote.restricted) return null
    const found: ObservedTarget = { kind: 'restricted', ...remote.restricted }
    return left && sameDevice(left, found) ? null : found
  }

  /**
   * Keeps the target in step with the device Spotify reports, so commands go
   * to the device that has the playback even after another app moved it.
   */
  function retarget(target: FollowedTarget, remote: RemoteState) {
    const found = reported(remote)
    if (!found) return
    if (sameDevice(target, found)) {
      if (
        target.kind === 'remote' &&
        found.kind === 'remote' &&
        !volumeTimer &&
        (found.device.volume !== target.device.volume ||
          found.device.name !== target.device.name)
      )
        set({ target: found, volume: found.device.volume })
      return
    }
    // A start or transfer made here takes a moment to show in Spotify's report.
    if (session?.phase === 'starting' || now() < settlesAt) return
    if (found.kind === 'local') {
      fallback = null
      sawLocalState = true
      set({ target: found, volume: localVolume })
      return
    }
    if (target.kind === 'remote') fallback ??= target
    set({ target: found, volume: targetVolume(found) })
  }

  /** Follows playback at once when another device already reports it. */
  async function lookElsewhere() {
    if (lookingElsewhere) return
    lookingElsewhere = true
    try {
      const remote = await api.state()
      if (state.target.kind !== 'local' || disposed) return
      const found = reported(remote)
      if (found && found.kind !== 'local' && remote.snapshot)
        follow(found, remote.snapshot)
    } catch {
      // The regular checks decide what a failing report means.
    } finally {
      lookingElsewhere = false
    }
    if (!timer && !ticking && pollDelay() !== null) schedule(FOLLOW_UP_MS)
  }

  /** This browser stopped reporting playback; it may have moved to another device. */
  async function followElsewhere() {
    try {
      const remote = await api.state()
      if (state.target.kind !== 'local') return
      const found = reported(remote)
      if (found && found.kind !== 'local' && remote.snapshot)
        follow(found, remote.snapshot)
      else playbackStopped()
    } catch (error) {
      playbackStopped()
      if (playbackFailure(error).status === 'expired') fail(error)
    }
  }

  /** Looks for playback the account started elsewhere, so it can be shown and controlled. */
  async function findPlayback() {
    const remote = await api.state().catch((error: unknown) => {
      // A failed background check is simply repeated at the next one.
      if (!followingSonos && playbackFailure(error).status === 'expired')
        fail(error)
      return null
    })
    if (!remote || session || latest || disposed || followingSonos) return
    const found = reported(remote)
    const snapshot = remote.snapshot
    if (!found || found.kind === 'local' || !snapshot) return
    if (!snapshot.paused) {
      follow(found, snapshot)
      return
    }
    // Paused playback is left alone, unless another app moved the device on
    // from the item kept here and paused it there.
    if (!keptMoved(snapshot)) return
    aim(found)
    rejoinKept(snapshot)
  }

  function roomPlaying() {
    return session?.phase === 'starting' || latest?.paused === false
  }

  function shouldPoll() {
    if (state.failure?.status === 'expired') return false
    if (connectRun) return visible()
    if (state.target.kind === 'room')
      return roomPlaying() && (session !== null || visible())
    if (session) return true
    return latest !== null && !latest.paused && visible()
  }

  /** Time to the next check: frequent while following playback, occasional while watching for it. */
  function pollDelay(): number | null {
    if (followingSonos || (!sonosPolling && state.target.kind === 'room'))
      return null
    const room = state.target.kind === 'room'
    if (shouldPoll()) {
      if (room && session?.phase !== 'starting') return ROOM_PLAYING_POLL_MS
      if (
        state.target.kind === 'remote' &&
        session?.phase === 'playing' &&
        latest &&
        !latest.paused &&
        latest.durationMs > latest.positionMs &&
        (state.queue.length || source?.upcoming.length)
      ) {
        // An edit in the final moments, an album or a repeated URI may need
        // a separate start. Read just past the boundary before acting.
        const remaining = latest.durationMs - positionAt(latest, now())
        if (remaining > 0) return Math.min(REMOTE_POLL_MS, remaining + 100)
      }
      return state.target.kind === 'local' ? LOCAL_POLL_MS : REMOTE_POLL_MS
    }
    const idle =
      (watching || (room && session !== null)) &&
      visible() &&
      state.failure?.status !== 'expired'
    if (!idle) return null
    return room ? ROOM_IDLE_POLL_MS : IDLE_POLL_MS
  }

  async function pollConnect(
    target: Extract<PlaybackTarget, { kind: 'remote' }>,
  ) {
    if (remoteCommand || connectStarting() || !visible()) return
    const generation = run
    const revision = remoteCommandRevision
    const remote = await api.state()
    if (
      disposed ||
      generation !== run ||
      revision !== remoteCommandRevision ||
      state.target !== target
    )
      return
    pollErrors = 0
    if (remote.device?.id !== target.device.id || !remote.snapshot) {
      missed()
      if (missing === MISSING_STATES) playbackStopped()
      return
    }
    missing = 0
    retarget(target, remote)
    latest = withVerifiedPlaybackTrack(
      remote.snapshot,
      session?.item ?? null,
      session?.verifiedRecordingUri,
    )
    observation = { snapshot: latest, target: state.target }
    if (!sameShown(state.snapshot, latest) || options.needsObservation?.())
      set({ active: true, snapshot: latest, observation })
  }

  async function tick() {
    if (ticking || disposed || followingSonos) return
    ticking = true
    try {
      const target = state.target
      if (target.kind === 'room') {
        if (session || latest || (watching && visible())) await pollRoom(target)
      } else if (connectRun && target.kind === 'remote') {
        await pollConnect(target)
      } else if (!session && !latest) {
        if (watching && visible()) await findPlayback()
      } else if (target.kind === 'local') {
        const sdk = player ? await player.getCurrentState() : null
        const found = state.target.kind === 'local' && observeLocal(sdk)
        if (!found && sawLocalState) {
          missed()
          // A paused browser player that lost its playback has usually handed
          // it to another device.
          const handedOver = watching && !session && latest?.paused === true
          if (missing === MISSING_STATES || handedOver) await followElsewhere()
          else await lookElsewhere()
        }
      } else if (!remoteCommand) {
        const generation = run
        const revision = remoteCommandRevision
        const before = latest
        const remote = await api.state()
        pollErrors = 0
        if (
          !disposed &&
          state.target === target &&
          generation === run &&
          revision === remoteCommandRevision
        ) {
          if (remote.snapshot) {
            missing = 0
            retarget(target, remote)
            observe(remote.snapshot, reported(remote))
            if (
              remote.device &&
              state.target.kind === 'remote' &&
              remote.device.id === state.target.device.id &&
              generation === run &&
              latest === remote.snapshot &&
              (!before || remote.snapshot.at - before.at <= WATCHED_MS)
            )
              await updateRemoteQueue(remote.device.id, remote.snapshot)
          } else {
            missed()
            if (missing === MISSING_STATES) playbackStopped()
          }
        }
      }
      if (
        session?.phase === 'starting' &&
        now() - session.startedAt > START_TIMEOUT_MS
      ) {
        trace?.('failed', { reason: 'start-timeout' })
        detach()
        set({ starting: false, failure: NOT_STARTED })
      }
    } catch (error) {
      // One failed check is not the end of playback; repeated failures are.
      if (followingSonos) return
      pollErrors += 1
      if (
        pollErrors >= MISSING_STATES ||
        playbackFailure(error).status === 'expired'
      ) {
        pollErrors = 0
        // A Sonos group showing nothing is only being watched; its failed
        // reads are repeated quietly.
        const shown = session !== null || latest !== null
        playbackStopped()
        if (shown || state.target.kind !== 'room') fail(error)
      }
    } finally {
      ticking = false
    }
    const delay = pollDelay()
    if (!timer && delay !== null) schedule(delay)
  }

  /** Shows the expected result of a command before the device confirms it. */
  function expect(patch: Partial<PlaybackSnapshot>) {
    if (!latest) return
    const at = now()
    latest = { ...latest, positionMs: positionAt(latest, at), at, ...patch }
    if (session?.phase !== 'starting') set({ snapshot: latest })
  }

  function seek(positionMs: number) {
    const target = state.target
    if (!canControl(target)) return
    if (!latest && resume && state.snapshot) {
      // Nothing plays yet: this moves where the restored item will start.
      const position = Math.max(
        0,
        Math.min(positionMs, state.snapshot.durationMs),
      )
      resume = { ...resume, positionMs: position }
      set({ snapshot: { ...state.snapshot, positionMs: position, at: now() } })
      return
    }
    if (!latest || target.kind === 'restricted') return
    if (target.kind === 'sonos' && !target.group.actions.seek) return
    const position = Math.max(0, Math.min(positionMs, latest.durationMs))
    set({ failure: null })
    expect({ positionMs: position })
    if (target.kind === 'local') guard(player?.seek(position))
    else if (target.kind === 'remote')
      guard(sendRemote(() => api.seek(target.device.id, position)))
    else
      sonosSend(groupId(target), {
        action: 'seek',
        positionMs: Math.round(position),
      })
    schedule(FOLLOW_UP_MS)
  }

  /** Pauses the device playback is being taken from. */
  function quiet(target: PlaybackTarget) {
    const ignored = () => undefined
    if (target.kind === 'local') {
      if (localId) api.pause(localId).catch(ignored)
    } else if (target.kind === 'remote')
      sendRemote(() => api.pause(target.device.id)).catch(ignored)
    else if (isSonosTarget(target) && holdsSonosLease())
      options.sonos
        ?.command(groupId(target), { action: 'pause' })
        .catch(ignored)
  }

  function selectedVolume(next: SelectableTarget) {
    if (next.kind === 'local') return localVolume
    return next.kind === 'remote' ? next.device.volume : null
  }

  /**
   * Moves playback to or from a Sonos group. Spotify cannot move a session
   * there, so what is playing is started again on the chosen device at the
   * same position and paused where it was.
   */
  function moveTo(next: SelectableTarget) {
    const from = state.target
    if (!canControl(from) || !canControl(next)) return
    if (sameDevice(from, next)) {
      set({ transfer: { target: next, status: 'selected' } })
      return
    }
    activate(next)
    if (resume && !latest) {
      // Nothing plays yet: the restored item starts on the chosen device.
      roomPolls = 0
      set({
        target: next,
        transfer: { target: next, status: 'selected' },
        volume: selectedVolume(next),
        failure: null,
        findingSonos: false,
        rejoin: null,
      })
      schedule(0)
      return
    }
    const shown = latest
    const playing = shown !== null && !shown.paused
    const position = shown ? positionAt(shown, now()) : 0
    const started = session?.item
    const item = !playing
      ? null
      : started
        ? started.kind === 'album' && shown.trackUri
          ? { ...started, startUri: shown.trackUri }
          : started
        : shownTrack(shown)
    // The group itself is taken over by the queue started on it.
    const sameGroup =
      from.kind === 'sonos' &&
      next.kind === 'room' &&
      from.group.id === next.room.id
    if (playing && !sameGroup) quiet(from)
    run += 1
    clearConnect()
    detach()
    latest = null
    roomExpected = null
    fallback = null
    // Spotify keeps reporting a device it would not let this app pause.
    left = from.kind === 'restricted' ? from : null
    sawLocalState = false
    missing = 0
    roomPolls = 0
    settlesAt = 0
    if (!started || !item) currentFromSource = false
    set({
      target: next,
      connectManaged: false,
      albumFirst: false,
      transfer: item ? undefined : { target: next, status: 'selected' },
      volume: selectedVolume(next),
      snapshot: null,
      current: item,
      starting: false,
      failure: null,
      findingSonos: false,
      rejoin: null,
    })
    if (item) void start(item, undefined, position, Boolean(started))
    else schedule(0)
  }

  /** The target in terms another browser can resolve. */
  function savedTarget(): SavedTarget {
    const target = state.target
    if (target.kind === 'room') return { kind: 'room', room: target.room }
    if (target.kind === 'remote') {
      const { id, name, type, volume } = target.device
      return {
        kind: 'spotify',
        device: { id, name, type, volume },
        browser: null,
      }
    }
    if (target.kind === 'local')
      return {
        kind: 'spotify',
        device: localId
          ? {
              id: localId,
              name: options.playerName,
              type: 'computer',
              volume: localVolume,
            }
          : null,
        browser: options.browserId ?? null,
      }
    return { kind: 'spotify', device: null, browser: null }
  }

  function savedSource(): SavedSource | null {
    const active = source
    if (!active) return retainedConnectSource
    const descriptor = active?.definition.descriptor
    if (
      !active ||
      !descriptor ||
      active.initializing ||
      active.definition.length === undefined
    )
      return null
    const { label, href, length, startIndex, kind } = active.definition
    return {
      descriptor,
      label,
      href,
      length,
      startIndex,
      kind,
      remaining: indexRanges(active.remaining),
      played: [...active.played],
      skipped: [...active.skipped],
      exhausted: [...active.exhausted],
      upcoming: active.upcoming.slice(0, SAVED_TRACKS),
      history: active.history.slice(-SAVED_TRACKS),
    }
  }

  /**
   * What this app is playing and has queued, for the shared session. Null
   * when there is nothing of its own to carry on with.
   */
  function saved(): SavedPlayback | null {
    const kept = savedSource()
    // The tracks a quiet device was given are saved with the item kept, so
    // the page opened next can tell that it played on through them.
    const active = session ?? resume?.given ?? null
    if (
      !connectRun &&
      !active &&
      !state.current &&
      !state.queue.length &&
      !kept
    )
      return null
    const at = now()
    const from = active && active.sent.length > SAVED_SENT ? active.index : 0
    const pending =
      pendingRemoteQueue?.active === active ? pendingRemoteQueue : null
    const sent = active?.sent.slice(from, from + SAVED_SENT) ?? []
    const index = active ? active.index - from : 0
    const queuedThrough = remainingQueuedThrough(
      (active?.queuedThrough ?? 0) - from,
      index,
      sent.length,
    )
    const pendingSent = pending?.sent.slice(0, SAVED_SENT)
    const pendingQueuedThrough = remainingQueuedThrough(
      pending?.queuedThrough,
      0,
      pendingSent?.length ?? 0,
    )
    return {
      version: 1,
      savedAt: at,
      queue: state.queue,
      sequence,
      // Next can preview an insertion that has not reached the room yet.
      current:
        active?.pendingRoomIndex !== undefined ? active.item : state.current,
      currentFromSource,
      session: active
        ? {
            item: active.item,
            albumKey: active.albumKey,
            sent,
            index,
            ...(active.pendingRoomIndex !== undefined &&
              active.pendingRoomIndex > active.index && {
                pendingRoomIndex: active.pendingRoomIndex - from,
              }),
            anchorUri: active.anchorUri,
            ...(active.verifiedRecordingUri
              ? { verifiedRecordingUri: active.verifiedRecordingUri }
              : {}),
            ...(queuedThrough ? { queuedThrough } : {}),
            ...(pendingSent ? { pendingSent } : {}),
            ...(pendingQueuedThrough ? { pendingQueuedThrough } : {}),
          }
        : null,
      snapshot: connectRun
        ? connectSnapshot
        : latest
          ? { ...latest, positionMs: positionAt(latest, at), at }
          : resume
            ? state.snapshot
            : null,
      shuffle: state.shuffle,
      target: connectTarget ?? savedTarget(),
      source: kept,
      listen,
      ...(connectRun ? { connectRun } : {}),
      ...(connectRun && expandedAlbum ? { expandedAlbum } : {}),
    }
  }

  function restoredTarget(target: SavedTarget): SelectableTarget {
    if (target.kind === 'room')
      return options.sonos ? { kind: 'room', room: target.room } : LOCAL
    const { device, browser } = target
    // This page's own player, now or before a reload, is this browser.
    if (
      !device ||
      device.id === localId ||
      (browser !== null && browser === options.browserId)
    )
      return LOCAL
    return {
      kind: 'remote',
      device: { ...device, active: false, restricted: false },
    }
  }

  /** Where the device is in the tracks it was given: an index into them, or -1. */
  function sentIndex(active: PlaybackSession, after: PlaybackSnapshot) {
    if (active.item.kind === 'album')
      return after.contextUri === active.item.uri ? active.index : -1
    const index = givenIndex(active.sent, active.index, after)
    // Spotify may have played another recording of the current track.
    if (index < 0 && after.trackUri && after.trackUri === active.anchorUri)
      return active.index
    return index
  }

  function remainingQueuedThrough(
    queuedThrough: number | undefined,
    index: number,
    length: number,
  ) {
    const end = Math.min(queuedThrough ?? 0, length - 1)
    return end > index ? end : undefined
  }

  /** A track can confirm a pending replacement only by its recording URI. */
  function observedReplacement(
    confirmed: PlaybackSession | null,
    pending: SavedPlayback['session'] | undefined,
    before: PlaybackSnapshot | null,
    after: PlaybackSnapshot | null,
  ) {
    const sent = pending?.pendingSent
    if (!confirmed || !sent || !after?.trackUri) return null
    const matches = (item: PlayableItem) =>
      item.uri === after.trackUri || item.uri === after.linkedFromUri
    if (sent.filter(matches).length !== 1) return null
    const replacement: PlaybackSession = {
      ...confirmed,
      sent,
      index: 0,
      queuedThrough: remainingQueuedThrough(
        pending?.pendingQueuedThrough,
        0,
        sent.length,
      ),
    }
    const verdict = rejoinVerdict(replacement, before, after, false)
    if (verdict.verdict !== 'rejoined' || verdict.index === 0) return null
    return {
      replacement,
      index: verdict.index,
      ambiguous:
        after.trackUri === confirmed.anchorUri || confirmed.sent.some(matches),
    }
  }

  function targetName(target: PlaybackTarget): string | null {
    if (target.kind === 'local') return null
    if (target.kind === 'room') return target.room.name
    return target.kind === 'remote' ? target.device.name : target.name
  }

  /**
   * Moves the queue on past the tracks the account played while no page was
   * following the device, as Spotify's play history lists them. `held` is
   * the item kept to start again, which gives way to the first track not
   * played; null when other playback is shown instead.
   */
  function catchUp(
    active: PlaybackSession,
    since: number,
    held: PlayableItem | null,
    /** The session played on a Sonos group, whose plays are scrobbled here. */
    room: boolean,
  ) {
    if (active.item.kind !== 'track' || (room && !holdsSonosLease())) return
    const checked = run
    const lease = sonosLease
    api.played(since).then(
      (history) => {
        if (
          !history ||
          checked !== run ||
          disposed ||
          session ||
          (room && !holdsSonosLease(lease))
        )
          return
        if ((resume?.item ?? null) !== held) return
        const due = playedThrough(active.sent, active.index, history, since)
        if (due <= active.index) return
        if (room) heardInHistory(active, history, since, due)
        pass(active, due - 1)
        if (!held) return
        const next = active.sent[due]
        const first = planned()[0]
        // A saved edit may put another item ahead of Spotify's next track.
        const reached = first && next?.uri === first.item.uri ? first : null
        if (reached) take(reached)
        currentFromSource = reached?.from === 'source'
        resume =
          next && reached
            ? {
                item: next,
                positionMs: 0,
                given: {
                  ...active,
                  item: next,
                  index: due,
                  anchorUri: null,
                  verifiedRecordingUri: undefined,
                },
                // The history has been counted up to its latest entry.
                since: Math.max(
                  since,
                  ...history.map((entry) => entry.playedAt),
                ),
              }
            : null
        set({ current: resume?.item ?? null, snapshot: null })
      },
      // The queue stays where this page last saw it.
      () => undefined,
    )
  }

  /**
   * Picks a session up from what its device reports, after a time in which
   * no page followed it. A device still on the tracks it was given is
   * followed from the track it has reached. When nothing plays them any
   * more, the item is kept to start again where it stopped, or the queue is
   * moved on past what was played meanwhile. Nothing is sent to the device.
   *
   * With `check`, the device was not followed for a while, perhaps hours. It
   * is rejoined only when it holds the same queue further along; a Sonos
   * group that holds anything else is left alone.
   */
  function reattach(
    saved: Pick<SavedPlayback, 'snapshot' | 'current' | 'savedAt'>,
    after: PlaybackSnapshot | null,
    check: {
      idle: boolean
      unreadable: boolean
      announce: boolean
      /** The saved device's name, for a device that has gone since. */
      device: string | null
    } | null,
    candidate?: SavedPlayback['session'],
  ) {
    rejoining = null
    resume = null
    const pending = observedReplacement(
      session,
      candidate,
      saved.snapshot,
      after,
    )
    const active = pending && !pending.ambiguous ? pending.replacement : session
    const room = state.target.kind === 'room'
    const device = targetName(state.target) ?? check?.device ?? null
    const report = (status: PlaybackRejoin['status']) => {
      if (check?.announce) set({ rejoin: { status, device } })
    }
    const verdict =
      active && check
        ? rejoinVerdict(active, saved.snapshot, after, check.idle)
        : null
    const index =
      !after || !active
        ? -1
        : !verdict
          ? sentIndex(active, after)
          : verdict.verdict === 'rejoined'
            ? verdict.index
            : -1
    if (after && active && index >= 0) {
      const item = active.sent[index]
      if (item && index > active.index) {
        // If the report fits both lists, keep anything either may not have played.
        const alsoReached = pending?.ambiguous
          ? new Set(
              pending.replacement.sent
                .slice(1, pending.index + 1)
                .map((track) => track.uri),
            )
          : undefined
        const reached = pass(active, index, alsoReached)
        if (reached) currentFromSource = reached.from === 'source'
        session = {
          ...active,
          item,
          index,
          anchorUri: after.trackUri,
          verifiedRecordingUri: undefined,
          queuedThrough: remainingQueuedThrough(
            active.queuedThrough,
            index,
            active.sent.length,
          ),
        }
        set({ current: item })
      }
      latest = withVerifiedPlaybackTrack(
        after,
        session?.item ?? null,
        session?.verifiedRecordingUri,
      )
      heard = after.trackUri
      heardFor = session?.sent[session.index]?.uri ?? null
      set({ active: true, snapshot: latest, starting: false })
      if (room && check?.announce && active.pendingRoomIndex !== undefined) {
        const addition = active.sent[active.pendingRoomIndex]
        if (addition) {
          roomAdditionFailure = unconfirmedRoomAddition(addition)
          set({ failure: roomAdditionFailure })
        }
      }
      report('rejoined')
      findSonos()
      maintainRoom()
      return
    }
    detach()
    /** The session the device left, when it was not being followed. */
    const unfollowed = check ? active : null
    const changed = verdict?.verdict === 'changed'
    if (changed && state.target.kind === 'room') {
      // The room plays or holds something else now. It is left alone, and
      // the queue and source are kept for whatever is played next.
      currentFromSource = false
      latest = null
      set({
        current: null,
        snapshot: null,
        starting: false,
        target: LOCAL,
        volume: localVolume,
      })
      report('changed')
      if (unfollowed) catchUp(unfollowed, saved.savedAt, null, room)
      return
    }
    if (after && (changed || !after.paused)) {
      // Other playback has taken the device, playing or paused there. It is
      // shown and controlled as it is; the queue and source are kept.
      currentFromSource = false
      latest = after
      heard = after.trackUri
      heardFor = null
      set({ current: null, snapshot: after, starting: false })
      report('changed')
      findSonos()
      if (unfollowed) catchUp(unfollowed, saved.savedAt, null, room)
      return
    }
    latest = null
    if (
      active &&
      verdict?.verdict === 'ended' &&
      verdict.finished &&
      !pending
    ) {
      // The device played all it was given, so the queue goes on after it.
      const finished = room ? confirmedRoomQueue(active) : active
      if (room) heardToEnd(finished)
      pass(finished, finished.sent.length)
      currentFromSource = false
      set({ current: null, snapshot: null, starting: false })
      report('ended')
      return
    }
    const shown = saved.snapshot
    const item = saved.current
    resume = item
      ? {
          item:
            item.kind === 'album' && shown?.trackUri
              ? { ...item, startUri: shown.trackUri }
              : item,
          positionMs: shown?.positionMs ?? 0,
          given: active,
          since: saved.savedAt,
        }
      : null
    set({
      snapshot: shown && item ? { ...shown, paused: true, at: now() } : null,
      starting: false,
    })
    report(check?.unreadable ? 'unreadable' : 'ended')
    if (unfollowed && resume)
      catchUp(unfollowed, saved.savedAt, resume.item, room)
  }

  /**
   * Takes a saved session over: its queue, source and device, then what the
   * device is playing now. Nothing is sent to the device, also when this page
   * was the one playing and has just been reloaded. `claimed` is set when the
   * session is taken from a page that was running it a moment ago, so its
   * device is followed as it is; otherwise the device is checked for the
   * queue it was given, as when the app is opened again after every page
   * was closed.
   */
  async function restore(
    restored: SavedPlayback,
    { claimed = false }: { claimed?: boolean } = {},
  ) {
    const restoringRoom = restored.target.kind === 'room'
    if (disposed || (restoringRoom && !holdsSonosLease())) return
    const lease = sonosLease
    run += 1
    roomRun += 1
    restores += 1
    const restoring = run
    rejoining = restoring
    const shown = restored.snapshot
    const live = latest
    const previousTarget = state.target
    const previousConnectRun = connectRun
    const current = () =>
      restoring === run &&
      !disposed &&
      (!restoringRoom || holdsSonosLease(lease))
    stop()
    const kept = restored.source
    const definition = kept ? (options.restoreSource?.(kept) ?? null) : null
    const active: SourceSession | null =
      kept && definition
        ? {
            definition,
            tracks: new Map(),
            remaining: rangeIndexes(kept.remaining),
            played: new Set(kept.played),
            skipped: new Set(kept.skipped),
            exhausted: new Set(kept.exhausted),
            upcoming: [...kept.upcoming],
            history: [...kept.history],
            initializing: false,
            revision: 0,
            filling: null,
            draws: [],
          }
        : null
    source = active
    sourceStarting = false
    // Without its source, the app cannot reconstruct the list the device has.
    remoteSourceUnavailable =
      !active && (kept !== null || restored.currentFromSource)
    rejectedRemoteTrack = null
    currentFromSource = active !== null && restored.currentFromSource
    sequence = Math.max(sequence, restored.sequence)
    used = true
    latest = null
    skippedAt = null
    sawLocalState = false
    missing = 0
    pollErrors = 0
    fallback = null
    left = null
    settlesAt = 0
    sonosChecked = null
    roomExpected = null
    roomRetryAt = 0
    roomPolls = 0
    resume = null
    const storedSession = restored.session
    session = storedSession
      ? {
          item: storedSession.item,
          albumKey: storedSession.albumKey,
          sent: storedSession.sent,
          index: storedSession.index,
          pendingRoomIndex:
            restoringRoom &&
            storedSession.pendingRoomIndex !== undefined &&
            storedSession.pendingRoomIndex > storedSession.index &&
            storedSession.pendingRoomIndex < storedSession.sent.length
              ? storedSession.pendingRoomIndex
              : undefined,
          anchorUri: storedSession.anchorUri,
          verifiedRecordingUri: storedSession.verifiedRecordingUri,
          queuedThrough: remainingQueuedThrough(
            storedSession.queuedThrough,
            storedSession.index,
            storedSession.sent.length,
          ),
          phase: 'playing',
          startedAt: now(),
        }
      : null
    listen = restored.listen ?? null
    // The group is counted from where the session was saved.
    sighted =
      restored.session && shown?.trackUri
        ? {
            uri: shown.trackUri,
            index: restored.session.index,
            positionMs: shown.positionMs,
            at: shown.at,
          }
        : null
    const target = restoredTarget(restored.target)
    connectRun = target.kind === 'room' ? undefined : restored.connectRun
    connectTarget = connectRun ? restored.target : undefined
    expandedAlbum = connectRun ? restored.expandedAlbum : undefined
    connectSnapshot = connectRun ? shown : null
    retainedConnectSource = connectRun && !active ? kept : null
    if (connectRun) currentFromSource = restored.currentFromSource
    const savedName =
      restored.target.kind === 'room'
        ? restored.target.room.name
        : (restored.target.device?.name ?? null)
    // Playback in a browser stops when its page closes, so there is nothing
    // to rejoin there.
    const announce =
      !claimed &&
      restored.session !== null &&
      !connectRun &&
      (restored.target.kind === 'room' || restored.target.browser === null)
    if (connectRun) {
      rejoining = null
      followingSonos = false
      latest =
        previousConnectRun === connectRun &&
        sameDevice(previousTarget, target) &&
        live &&
        (!shown || live.trackUri === shown.trackUri)
          ? live
          : shown && { ...shown, at: now() }
    }
    set({
      active: true,
      current: restored.current,
      snapshot: latest,
      queue: restored.queue,
      source: active
        ? { label: active.definition.label, href: active.definition.href }
        : retainedConnectSource && {
            label: retainedConnectSource.label,
            href: retainedConnectSource.href,
          },
      upcoming: upcomingEntries(
        active?.upcoming ?? retainedConnectSource?.upcoming ?? [],
      ),
      shuffle: restored.shuffle,
      sourceLoading: false,
      target,
      volume: selectedVolume(target),
      starting: !connectRun && restored.current !== null,
      connectManaged: Boolean(connectRun),
      albumFirst: connectAlbumFirst(restored),
      failure: null,
      findingSonos: false,
      rejoin: announce ? { status: 'checking', device: savedName } : null,
    })
    trace = traceAttempt()
    if (connectRun) {
      if (pollDelay() !== null) schedule(FOLLOW_UP_MS)
      return
    }
    if (active) previewSource(active)
    let found: PlaybackSnapshot | null = null
    let idle = false
    let unreadable = false
    try {
      if (target.kind === 'room') {
        const reported = await options.sonos?.state(
          target.room.id,
          true,
          'room-rejoin',
        )
        if (!current()) return
        if (reported?.volume !== undefined) set({ volume: reported.volume })
        const snapshot = reported ? roomSnapshot(reported, now()) : null
        found = snapshot ? roomTrack(snapshot) : null
        reconcileRoomAddition(found)
        idle = reported?.state === 'idle'
      } else {
        const remote = await api.state()
        if (!current()) return
        const device = reported(remote)
        if (device && remote.snapshot) {
          if (!sameDevice(state.target, device))
            set({
              target: device,
              volume:
                device.kind === 'local' ? localVolume : targetVolume(device),
            })
          if (device.kind === 'local') sawLocalState = true
          found = remote.snapshot
        } else if (target.kind === 'remote') {
          // The device may have gone since the session was saved.
          const devices = await api.devices().catch(() => null)
          if (!current()) return
          if (devices && !devices.some(({ id }) => id === target.device.id))
            set({ target: LOCAL, volume: localVolume })
        }
      }
    } catch (error) {
      if (!current()) return
      unreadable = true
      if (playbackFailure(error).status === 'expired') fail(error)
    }
    reattach(
      restored,
      found,
      claimed ? null : { idle, unreadable, announce, device: savedName },
      restored.target.kind === 'spotify' && restored.target.browser === null
        ? storedSession
        : undefined,
    )
    if (!timer && pollDelay() !== null) schedule(FOLLOW_UP_MS)
  }

  /** Watches another device without touching what it plays. */
  function watchTarget(next: SelectableTarget) {
    latest = null
    missing = 0
    roomPolls = 0
    roomExpected = null
    fallback = null
    sawLocalState = false
    set(
      { target: next, volume: selectedVolume(next), snapshot: null },
      sonosPolling,
    )
    schedule(0)
  }

  /** A shared session grants Sonos observation only to the current driver. */
  function setSonosPolling(enabled: boolean) {
    if (disposed || enabled === sonosPolling) return
    sonosPolling = enabled
    sonosLease += 1
    if (enabled) {
      followingSonos = false
      if (!timer && pollDelay() !== null) schedule(0)
      return
    }
    sonosChecked = null
    sonosTries = 0
    sonosRetryAt = 0
    sonosPending = 0
    roomRun += 1
    roomExpected = null
    reportingListen = null
    describingRoomTracks.clear()
    if (isSonosTarget(state.target)) {
      // Keep the last display while the driver's shared report is arriving.
      followingSonos = latest !== null || state.target.kind === 'sonos'
      stop()
      if (volumeTimer) clearTimeout(volumeTimer)
      volumeTimer = null
    }
    if (state.findingSonos) set({ findingSonos: false })
  }

  /** Mirrors a driver's report without observing, loading or scrobbling it. */
  function followSonos(playback: SharedSonosObservation | null) {
    if (
      disposed ||
      sonosPolling ||
      !options.sonos ||
      (!playback && !followingSonos && !isSonosTarget(state.target))
    )
      return
    followingSonos = playback !== null
    stop()
    latest = playback?.snapshot ? { ...playback.snapshot, at: now() } : null
    missing = 0
    pollErrors = 0
    sawLocalState = false
    fallback = null
    set(
      {
        target: playback?.target ?? LOCAL,
        snapshot: latest,
        volume: playback ? playback.volume : localVolume,
        active: latest !== null || used || state.queue.length > 0,
        findingSonos: false,
      },
      false,
    )
    if (!timer && pollDelay() !== null) schedule(0)
  }

  return {
    getState: () => state,
    request,
    followAttempt(report: PlaybackTrace | undefined) {
      if (trace && state.starting) trace('ended', { reason: 'superseded' })
      trace = report
    },
    saved,
    restore,
    getConnectRun: () => connectRun,
    connectStarting,
    leaveConnectQueue,
    explodeAlbum,
    expandPlayingAlbum,
    reportFailure,
    setSonosPolling,
    followSonos,
    /**
     * Another client has taken the session over. The queue, source and item
     * are dropped here without a command to the device, whose playback is
     * still shown and controlled.
     */
    release() {
      trace = undefined
      run += 1
      roomRun += 1
      clearConnect()
      detach()
      source = null
      sourceStarting = false
      currentFromSource = false
      resume = null
      rejoining = null
      listen = null
      sighted = null
      set({
        rejoin: null,
        queue: [],
        current: null,
        source: null,
        upcoming: [],
        sourceLoading: false,
        starting: false,
        connectManaged: false,
        albumFirst: false,
        shuffle: preferredShuffle,
        ...(latest ? {} : { snapshot: null }),
      })
      if (!timer && pollDelay() !== null) schedule(0)
    },
    /**
     * Follows the device another client's session plays on, so its playback
     * is shown here. Spotify devices are found through the account's own
     * report; a Sonos group has to be named.
     */
    watchSaved(target: SavedTarget) {
      if (followingSonos) return
      const shown = state.target
      if (target.kind === 'room') {
        if (!options.sonos) return
        if (shown.kind === 'room' && shown.room.id === target.room.id) return
        watchTarget({ kind: 'room', room: target.room })
      } else if (shown.kind === 'room') watchTarget(LOCAL)
    },
    /** Unlocks audio in this browser; call it inside the user's gesture. */
    activate,
    pauseBrowserAudio() {
      if (state.target.kind === 'local' && latest && !latest.paused)
        quiet(LOCAL)
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** Loads the browser player ahead of the first click, so that click can unlock audio. */
    prepare() {
      set({ localPlayerLoading: true })
      const report = traceAttempt()
      report?.('sdk', { reason: 'pending', target: 'local' })
      void loadPlayer().then(
        () => {
          report?.('sdk', { reason: 'ready', target: 'local' })
          set({ localPlayerLoading: false })
        },
        () => {
          report?.('failed', { reason: 'load-failed', target: 'local' })
          set({ localPlayerLoading: false })
        },
      )
    },
    /** Starts noticing playback on the account that this app did not start. */
    watch() {
      watching = true
      schedule(0)
    },
    /** Checks playback again, for example when the page becomes visible. */
    refresh() {
      if (pollDelay() !== null) schedule(0)
    },
    /** Dismisses the error or the note about rejoining a saved session. */
    clearFailure() {
      if (state.failure || state.rejoin) set({ failure: null, rejoin: null })
    },
    play(
      item: PlayableItem,
      definition?: PlaybackSource | PendingPlaybackSource,
    ) {
      if (refused()) return
      activate()
      if (definition) rememberPlaybackSource(definition)
      if (definition && 'resolve' in definition)
        startPendingSource(item, definition)
      else if (definition) void startSource(item, definition)
      else {
        clearSource()
        if (item.kind === 'album') set({ shuffle: false })
        void start(item, undefined, 0, true)
      }
    },
    /**
     * Shuffle is remembered for lists and playlists. On an album it applies
     * to that album only, which starts in order next time.
     */
    toggleShuffle() {
      const active = source
      const shuffle = !state.shuffle
      const album = active
        ? active.definition.kind === 'album'
        : state.current?.kind === 'album'
      if (!album) {
        preferredShuffle = shuffle
        options.onShuffle?.(shuffle)
      }
      if (!active) {
        set({ shuffle })
        traceQueueEdit('shuffle', { shuffle })
        return
      }
      const length = active.definition.length
      if (length === undefined) {
        set({ shuffle })
        traceQueueEdit('shuffle', { shuffle })
        return
      }
      if (shuffle) active.skipped.clear()
      active.revision += 1
      active.filling = null
      active.upcoming = []
      active.remaining = shuffle
        ? Array.from({ length }, (_, index) => index).filter(
            (index) => !active.exhausted.has(index),
          )
        : [...active.remaining].sort((a, b) => a - b)
      set({ shuffle, upcoming: [] })
      traceQueueEdit('shuffle', { shuffle })
      if (!active.initializing) previewSource(active)
      refreshDeviceQueue()
    },
    enqueue(item: PlayableItem) {
      if (state.queue.length >= QUEUE_LIMIT)
        return reportFailure('The queue is full.')
      sequence += 1
      used = true
      set({
        active: true,
        queue: [...state.queue, { key: `queue-${sequence}`, item }],
        announcement: `Added to queue: ${item.title}`,
      })
      traceQueueEdit('enqueue', { toIndex: state.queue.length - 1 })
      refreshDeviceQueue()
    },
    playFromQueue(key: string) {
      const entry = state.queue.find((candidate) => candidate.key === key)
      if (!entry || refused()) return
      activate()
      sourceStarting = false
      currentFromSource = false
      set({ queue: state.queue.filter((candidate) => candidate !== entry) })
      void start(entry.item, undefined, 0, true)
    },
    removeFromQueue(key: string) {
      const fromIndex = state.queue.findIndex(
        (candidate) => candidate.key === key,
      )
      const entry = state.queue[fromIndex]
      if (!entry) return
      set({
        queue: state.queue.filter((candidate) => candidate !== entry),
        announcement: `Removed from queue: ${entry.item.title}`,
      })
      traceQueueEdit('remove-queue', { fromIndex })
      refreshDeviceQueue()
    },
    moveInQueue(from: number, to: number) {
      const entry = state.queue[from]
      if (!entry || to < 0 || to >= state.queue.length || from === to) return
      set({
        queue: moveEntry(state.queue, from, to),
        announcement: `${entry.item.title}: position ${to + 1} of ${state.queue.length}`,
      })
      traceQueueEdit('move-queue', { fromIndex: from, toIndex: to })
      refreshDeviceQueue()
    },
    clearQueue() {
      if (!state.queue.length) return
      set({ queue: [], announcement: 'Queue cleared' })
      traceQueueEdit('clear-queue')
      refreshDeviceQueue()
    },
    /**
     * Skips ahead in the source to one of its upcoming tracks. The tracks
     * before it are passed over; the manual queue is kept and plays next.
     */
    playUpcoming(key: string) {
      const found = upcomingTrack(key)
      if (!found || refused()) return
      activate()
      const { active, entry } = found
      const at = active.upcoming.indexOf(entry)
      for (const passed of active.upcoming.slice(0, at))
        active.skipped.add(sourceTrackKey(passed.index, passed.position))
      active.upcoming = active.upcoming.slice(at)
      consumeSource(active, entry, true)
    },
    /** Takes an upcoming track out of the source; the source goes on without it. */
    removeUpcoming(key: string) {
      const found = upcomingTrack(key)
      if (!found) return
      const { active, entry } = found
      const fromIndex = active.upcoming.indexOf(entry)
      rearrangeSource(active, withdrawSource(active, entry), {
        announcement: `Removed from upcoming tracks: ${entry.item.title}`,
      })
      traceQueueEdit('remove-upcoming', { fromIndex })
    },
    moveUpcoming(from: number, to: number) {
      const active = source
      const entry = active?.upcoming[from]
      if (!active || !entry || from === to) return
      if (to < 0 || to >= active.upcoming.length) return
      rearrangeSource(active, moveEntry(active.upcoming, from, to), {
        announcement: `${entry.item.title}: position ${to + 1} of upcoming tracks`,
      })
      traceQueueEdit('move-upcoming', { fromIndex: from, toIndex: to })
    },
    /**
     * Moves an upcoming source track into the manual queue, at `to` or at its
     * end. The source goes on without it.
     */
    queueUpcoming(key: string, to?: number) {
      if (state.queue.length >= QUEUE_LIMIT)
        return reportFailure('The queue is full.')
      const found = upcomingTrack(key)
      if (!found) return
      const { active, entry } = found
      const fromIndex = active.upcoming.indexOf(entry)
      sequence += 1
      const queue = [...state.queue]
      const at = Math.min(Math.max(0, to ?? queue.length), queue.length)
      queue.splice(at, 0, { key: `queue-${sequence}`, item: entry.item })
      rearrangeSource(active, withdrawSource(active, entry), {
        queue,
        announcement: `Moved to queue: ${entry.item.title}`,
      })
      traceQueueEdit('queue-upcoming', { fromIndex, toIndex: at })
    },
    toggle() {
      if (!canControl(state.target)) return
      if (session?.phase === 'starting' || sourceStarting) {
        trace?.('command', { reason: 'pending' })
        return
      }
      activate()
      acted()
      if (currentFromSource && source?.initializing && state.current) {
        const { length, ...definition } = source.definition
        if (length !== undefined)
          void startSource(state.current, { ...definition, length })
        return
      }
      if (!latest || (resume && latest.paused)) {
        // Nothing is loaded on the device: start the restored item where it
        // stopped, retry the item, or start the queue.
        if (refused()) return
        if (resume) void start(resume.item, undefined, resume.positionMs, true)
        else if (state.current) void start(state.current, undefined, 0, true)
        else startNext(true)
        return
      }
      const target = state.target
      if (target.kind === 'restricted') return
      set({ failure: null })
      trace?.('command', { reason: latest.paused ? 'manual' : 'paused' })
      if (target.kind === 'local') guard(player?.togglePlay())
      else {
        const paused = latest.paused
        expect({ paused: !paused })
        if (target.kind === 'remote')
          guard(
            sendRemote(() =>
              paused
                ? api.resume(target.device.id)
                : api.pause(target.device.id),
            ),
          )
        else sonosSend(groupId(target), { action: paused ? 'play' : 'pause' })
      }
      schedule(FOLLOW_UP_MS)
    },
    next() {
      const target = state.target
      if (!canControl(target)) return
      acted()
      if (options.serverConnect && target.kind === 'remote') {
        if (connectStarting()) return
        const active = source
        const given =
          latest && session
            ? givenIndex(session.sent, session.index, latest)
            : -1
        const passed =
          session && given > session.index
            ? session.sent
                .slice(session.index + 1, given + 1)
                .map(({ uri }) => uri)
            : []
        const protectedTrack =
          connectRun && active
            ? active.upcoming.find(
                (entry) =>
                  sameSourceAlbum(active, entry) &&
                  !passed.includes(entry.item.uri),
              )
            : undefined
        const nativeNext =
          session?.sent[(given < 0 ? session.index : given) + 1]
        const due = state.queue[0]?.item ?? active?.upcoming[0]?.item
        const canSkip =
          (latest && !due) ||
          (!expandedAlbum &&
            session?.item.kind === 'album' &&
            (session.sent[0]?.kind === 'album' ||
              Boolean(nativeNext) ||
              !due)) ||
          (nativeNext && nativeNext.uri === (protectedTrack?.item ?? due)?.uri)
        const requested = run
        guard(
          sendRemote(async () => {
            if (disposed || requested !== run) return
            const tracks: PlayableItem[] = []
            if (!canSkip) {
              // Spotify can still hold the buffer after the server has given
              // up ownership. Never drain it to implement a single Next.
              const queue = await api.queue().catch(() => null)
              if (
                disposed ||
                requested !== run ||
                state.target.kind !== 'remote' ||
                state.target.device.id !== target.device.id
              )
                return
              const head = queue?.upcoming[0]
              const startManual =
                !session &&
                !active &&
                state.queue.length &&
                head &&
                head.uri !== due?.uri &&
                head.linkedFromUri !== due?.uri
              if (queue && (!head || startManual)) {
                if (
                  active &&
                  active === source &&
                  protectedTrack &&
                  active.upcoming.includes(protectedTrack)
                )
                  consumeSource(active, protectedTrack, 'next')
                else startNext('next')
                return
              }
              if (queue && !session && !connectRun) {
                for (const { item } of planned().slice(0, CONNECT_BUFFER)) {
                  const row = queue.upcoming[tracks.length]
                  if (
                    !row ||
                    (item.uri !== row.uri && item.uri !== row.linkedFromUri)
                  )
                    break
                  tracks.push(item)
                }
              }
            }
            set({ failure: null })
            await api.next(target.device.id)
            if (disposed || requested !== run) return
            skippedAt = now()
            skippedBuffer = tracks.length
              ? { run, deviceId: target.device.id, tracks }
              : null
            schedule(FOLLOW_UP_MS)
          }),
        )
        return
      }
      // A Sonos group skips to the next track in its queue when that is the
      // track due; otherwise the track due is started on it.
      const queued =
        session?.phase === 'playing' && session.item.kind === 'track'
          ? session.sent[session.index + 1]
          : undefined
      const due = state.queue[0]?.item ?? source?.upcoming[0]?.item
      const pendingNext =
        session?.pendingRoomIndex !== undefined &&
        session.pendingRoomIndex === session.index + 1
      const inStep =
        queued !== undefined &&
        queued.uri === due?.uri &&
        (!pendingNext || roomBusy > 0)
      const skip = (group: string, after?: Promise<unknown>) => {
        skippedAt = now()
        set({ failure: null })
        sonosSend(group, { action: 'next' }, after)
        schedule(FOLLOW_UP_MS)
      }
      if (isObserved(target)) {
        if (target.kind !== 'sonos') return
        const skips = latest !== null && target.group.actions.next
        if (skips && (inStep || !roomBehind(target)))
          return skip(groupId(target))
        if (roomBehind(target) && startNext()) return
        if (skips) skip(groupId(target))
        return
      }
      const itemEnds =
        !session ||
        session.phase === 'starting' ||
        session.item.kind === 'track' ||
        latest?.hasNext === false
      activate()
      if (target.kind === 'room') {
        if (!(inStep && latest) && itemEnds && startNext()) return
        if (!latest) return
        const paused = latest.paused
        // A queue change on its way to the group goes first, so the track
        // is there to skip to.
        skip(groupId(target), roomBusy > 0 ? roomWork : undefined)
        if (inStep && queued) expectRoomTrack(queued, 0, paused, pendingNext)
        return
      }
      const skipNative =
        target.kind === 'remote' &&
        inStep &&
        latest &&
        !latest.paused &&
        session &&
        (session.queuedThrough ?? 0) > session.index
      if (connectRun && target.kind === 'local' && queued) {
        guard(player?.nextTrack())
        schedule(FOLLOW_UP_MS)
        return
      }
      if (connectRun && target.kind === 'local' && source && itemEnds) {
        const active = source
        const protectedTrack = active.upcoming.find((entry) =>
          sameSourceAlbum(active, entry),
        )
        if (protectedTrack) {
          consumeSource(active, protectedTrack, 'next')
          return
        }
      }
      if (!skipNative && itemEnds && startNext(Boolean(connectRun))) return
      if (!latest) return
      skippedAt = now()
      set({ failure: null })
      if (target.kind === 'local') guard(player?.nextTrack())
      else guard(sendRemote(() => api.next(target.device.id)))
      schedule(FOLLOW_UP_MS)
    },
    previous() {
      const target = state.target
      if (!latest || target.kind === 'restricted' || !canControl(target)) return
      acted()
      if (positionAt(latest, now()) > RESTART_AFTER_MS) return seek(0)
      if (target.kind === 'sonos') {
        // Sonos refuses to go back in some Spotify Connect sessions.
        if (!target.group.actions.previous) return seek(0)
        set({ failure: null })
        sonosSend(groupId(target), { action: 'previous' })
        schedule(FOLLOW_UP_MS)
        return
      }
      if (currentFromSource && source && source.history.length > 1) {
        const previous = source.history.at(-2)
        const current = source.history.pop()
        if (previous && current) {
          source.upcoming = [current, ...source.upcoming].slice(
            0,
            SOURCE_AHEAD_SIZE,
          )
          source.revision += 1
          source.filling = null
          set({ upcoming: upcomingEntries(source.upcoming) })
          void start(previous.item, undefined, 0, true)
          previewSource(source)
          return
        }
      }
      set({ failure: null })
      if (target.kind === 'local') guard(player?.previousTrack())
      else if (target.kind === 'room') {
        const lease = sonosLease
        // The group's queue has nothing before the track it started with.
        sonosCommand(target.room.id, { action: 'previous' }).catch(() => {
          if (holdsSonosLease(lease)) seek(0)
        })
      } else
        sendRemote(() => api.previous(target.device.id)).catch(
          (error: unknown) => {
            // Spotify refuses to go back from the first track of a context.
            if (error instanceof PlaybackApiError && error.status === 403)
              seek(0)
            else fail(error)
          },
        )
      schedule(FOLLOW_UP_MS)
    },
    seek,
    setVolume(value: number) {
      const volume = Math.min(1, Math.max(0, value))
      const target = state.target
      if (target.kind === 'restricted' || !canControl(target)) return
      if (target.kind === 'sonos' && target.group.volume === null) return
      if (target.kind === 'room' && state.volume === null) return
      const confirm = () => {
        if (sameDevice(target, state.target) && state.volume === volume)
          set({ volumeReceipt: { target, volume } })
      }
      set({ volume })
      if (target.kind === 'local') {
        localVolume = volume
        options.onLocalVolume?.(volume)
        guard(player?.setVolume(volume).then(confirm))
        return
      }
      if (volumeTimer) clearTimeout(volumeTimer)
      const lease = sonosLease
      volumeTimer = setTimeout(() => {
        volumeTimer = null
        if (target.kind === 'remote')
          guard(api.volume(target.device.id, volume).then(confirm))
        else if (holdsSonosLease(lease))
          guard(
            sonosCommand(groupId(target), { action: 'volume', volume }).then(
              () => {
                if (holdsSonosLease(lease)) confirm()
              },
            ),
          )
      }, VOLUME_DEBOUNCE_MS)
    },
    async refreshDevices() {
      set({ devicesStatus: 'loading' })
      try {
        const devices = await api.devices()
        set({
          devices: devices.filter((device) => device.id !== localId),
          devicesStatus: 'idle',
        })
      } catch (error) {
        set({ devicesStatus: 'error' })
        if (playbackFailure(error).status === 'expired') fail(error)
      }
    },
    /** Moves playback to this browser or another device and controls it there. */
    async selectDevice(next: SelectableTarget) {
      if (next.kind === 'room' || state.target.kind === 'room')
        return moveTo(next)
      const from = state.target
      const playing = latest !== null && !latest.paused
      const moving = latest !== null || session !== null
      const leaving = isObserved(state.target) ? state.target : null
      activate(next)
      connectTransfer = Boolean(options.serverConnect && moving)
      set({ failure: null, rejoin: null })
      try {
        if (next.kind === 'local') {
          const id = await ensureLocal()
          if (moving)
            await sendRemote(() =>
              onLocalDevice(id, () => api.transfer(id, playing)),
            )
          if (connectRun && session) {
            connectRun = `transfer-${crypto.randomUUID()}`
            connectTarget = undefined
            connectSnapshot = latest
          } else clearConnect()
          set({
            target: next,
            connectManaged: Boolean(connectRun),
            albumFirst: Boolean(
              connectRun && session && currentAlbum(session.item),
            ),
            volume: localVolume,
            transfer: {
              target: next,
              status: moving ? 'accepted' : 'selected',
            },
          })
        } else {
          if (moving)
            await sendRemote(() => api.transfer(next.device.id, playing))
          if (
            options.serverConnect &&
            session?.phase === 'playing' &&
            !sameDevice(from, next)
          ) {
            connectRun = `transfer-${crypto.randomUUID()}`
            connectTarget = undefined
            connectSnapshot = latest
          }
          set({
            target: next,
            connectManaged: Boolean(connectRun),
            albumFirst: Boolean(
              connectRun && session && currentAlbum(session.item),
            ),
            volume: next.device.volume,
            transfer: {
              target: next,
              status: moving ? 'accepted' : 'selected',
            },
          })
        }
        fallback = null
        sawLocalState = false
        missing = 0
        left = null
        settlesAt = moving ? now() + TRANSFER_SETTLE_MS : 0
        if (moving) schedule(FOLLOW_UP_MS)
      } catch (error) {
        const kept =
          leaving !== null &&
          error instanceof PlaybackApiError &&
          error.status === 403
        if (!kept) return fail(error)
        // Spotify would not move the playback, so it stays on that device and
        // the chosen one takes whatever is started next.
        left = leaving
        fallback = null
        clearConnect()
        detach()
        latest = null
        sawLocalState = false
        missing = 0
        set({
          target: next,
          transfer: { target: next, status: 'fallback' },
          volume: next.kind === 'local' ? localVolume : next.device.volume,
          snapshot: null,
          current: null,
          starting: false,
          connectManaged: false,
          albumFirst: false,
        })
      } finally {
        if (connectTransfer) {
          connectTransfer = false
          set({})
        }
      }
    },
    dispose() {
      disposed = true
      stop()
      if (volumeTimer) clearTimeout(volumeTimer)
      if (rejoinTimer) clearTimeout(rejoinTimer)
      waitingForDevice?.reject(new SdkFailure('disposed'))
      listeners.clear()
      player?.disconnect()
    },
  }
}

export type PlaybackEngine = ReturnType<typeof createPlaybackEngine>
