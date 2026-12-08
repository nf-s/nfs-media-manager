import type { SavedTarget } from '@repo/schemas/playback'
import {
  PlaybackDiagnosticInputSchema,
  type PlaybackDiagnosticInput,
} from '@repo/schemas/playback-diagnostics'
import type { PlaybackSessionRecord } from './playback-session'
import type { ConnectJournal } from './spotify-connect-queue'

function targetKind(target?: SavedTarget): PlaybackDiagnosticInput['target'] {
  if (!target) return undefined
  if (target.kind === 'room') return 'sonos'
  return target.browser === null ? 'spotify' : 'local'
}

function deviceType(
  target?: SavedTarget,
): PlaybackDiagnosticInput['deviceType'] {
  if (target?.kind !== 'spotify' || !target.device) return undefined
  switch (target.device.type.toLowerCase()) {
    case 'smartphone':
      return 'phone'
    case 'computer':
      return 'computer'
    case 'tablet':
      return 'tablet'
    case 'speaker':
      return 'speaker'
    case 'tv':
      return 'tv'
    default:
      return 'other'
  }
}

function targetChanged(before: SavedTarget, after: SavedTarget) {
  if (before.kind === 'room')
    return after.kind !== 'room' || before.room.id !== after.room.id
  return (
    after.kind !== 'spotify' ||
    before.browser !== after.browser ||
    before.device?.id !== after.device?.id
  )
}

function sessionDiagnostic(
  record: PlaybackSessionRecord,
  reason: 'state-accepted' | 'device-confirmed' | 'track-transition',
  at: number,
): PlaybackDiagnosticInput {
  const { state, revision } = record
  const target = state?.target
  return {
    attemptId: crypto.randomUUID(),
    at,
    browser: 'other',
    stage: 'connect',
    reason,
    revision,
    target: targetKind(target),
    deviceType: deviceType(target),
    source: state?.source?.descriptor.type ?? 'none',
    queued: state?.queue.length ?? 0,
    upcoming: state?.source?.upcoming.length ?? 0,
    shuffle: state?.shuffle ?? false,
  }
}

/** Reports accepted queue changes and target changes, omitting progress saves. */
export function acceptedPlaybackDiagnostic(
  previous: PlaybackSessionRecord,
  next: PlaybackSessionRecord,
  at: number,
): PlaybackDiagnosticInput | undefined {
  if (previous.revision === next.revision || !next.state) return
  const before = previous.state
  const after = next.state
  const queue = before?.queue ?? []
  const upcoming = before?.source?.upcoming ?? []
  const changes: NonNullable<PlaybackDiagnosticInput['changes']> = []
  if (
    queue.length !== after.queue.length ||
    queue.some((entry, index) => {
      const accepted = after.queue[index]
      return entry.key !== accepted?.key || entry.item.uri !== accepted.item.uri
    })
  )
    changes.push('queue')
  // A source can fill its lookahead without an edit. Report existing rows
  // changing or being withdrawn, while ignoring a tail of new lookahead rows.
  if (
    upcoming.some((track, index) => {
      const accepted = after.source?.upcoming[index]
      return (
        track.index !== accepted?.index ||
        track.position !== accepted.position ||
        track.item.uri !== accepted.item.uri
      )
    })
  )
    changes.push('upcoming')
  if ((before?.shuffle ?? false) !== after.shuffle) changes.push('shuffle')
  if (
    after.expandedAlbum &&
    (after.expandedAlbum.key !== before?.expandedAlbum?.key ||
      after.expandedAlbum.uri !== before.expandedAlbum.uri)
  )
    changes.push('album')
  const changedTarget =
    before !== null && targetChanged(before.target, after.target)
  if (changedTarget) changes.push('target')
  if (!changes.length) return
  return {
    ...sessionDiagnostic(next, 'state-accepted', at),
    changes,
    ...(changedTarget && {
      fromTarget: targetKind(before.target),
      fromDeviceType: deviceType(before.target),
    }),
  }
}

/** The worker commits these observations after matching the device and order. */
export function observedConnectDiagnostics(
  previous: PlaybackSessionRecord,
  next: PlaybackSessionRecord,
  before: ConnectJournal,
  after: ConnectJournal,
  at: number,
): PlaybackDiagnosticInput[] {
  const current = after.current
  if (!current || !previous.state || !next.state) return []
  const events: PlaybackDiagnosticInput[] = []
  const moved = targetChanged(previous.state.target, next.state.target)
  if (!before.current || moved)
    events.push({
      ...sessionDiagnostic(next, 'device-confirmed', at),
      ...(moved && {
        fromTarget: targetKind(previous.state.target),
        fromDeviceType: deviceType(previous.state.target),
      }),
      nativeQueued: after.native.length,
    })
  if (
    before.current &&
    current !== before.current &&
    next.state.snapshot !== null &&
    next.state.snapshot !== previous.state.snapshot &&
    (current.item.uri !== before.current.item.uri ||
      before.native.includes(current) ||
      before.context.includes(current) ||
      before.pending?.occurrence === current)
  )
    events.push({
      ...sessionDiagnostic(next, 'track-transition', at),
      nativeQueued: after.native.length,
      trackOrigin: current.origin.kind,
      ...(current.origin.kind === 'source' && {
        sourceIndex: PlaybackDiagnosticInputSchema.shape.sourceIndex.safeParse(
          current.origin.track.index,
        ).data,
      }),
    })
  return events
}
