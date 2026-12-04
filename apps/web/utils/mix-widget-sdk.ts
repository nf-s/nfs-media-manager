import type { MixRecording } from './mix-recording'

export type MixWidgetKind = Extract<
  MixRecording['kind'],
  'soundcloud' | 'mixcloud'
>

export const mixWidgetDetails = {
  soundcloud: {
    name: 'SoundCloud',
    script: 'https://w.soundcloud.com/player/api.js',
    player: 'https://w.soundcloud.com/player/',
    height: 166,
  },
  mixcloud: {
    name: 'Mixcloud',
    script: 'https://widget.mixcloud.com/media/js/widgetApi.js',
    player: 'https://www.mixcloud.com/widget/iframe/',
    height: 120,
  },
}

export function mixWidgetUrl(kind: MixWidgetKind, recordingUrl: string) {
  const url = new URL(mixWidgetDetails[kind].player)
  if (kind === 'soundcloud') {
    url.searchParams.set('url', recordingUrl)
    url.searchParams.set('auto_play', 'false')
  } else {
    url.searchParams.set('feed', recordingUrl)
    url.searchParams.set('hide_cover', '1')
    url.searchParams.set('light', '1')
  }
  return url.href
}

export interface MixWidgetControls {
  play: () => void | PromiseLike<unknown>
  pause: () => void | PromiseLike<unknown>
  seek: (seconds: number) => void | PromiseLike<unknown>
}

interface MixWidgetEvents {
  ready: (controls: MixWidgetControls) => void
  playing: (playing: boolean) => void
  position: (seconds: number) => void
  ended: () => void
  error: () => void
}

type WidgetListener = (value: unknown) => void
type SoundCloudEvent =
  | 'READY'
  | 'PLAY'
  | 'PAUSE'
  | 'FINISH'
  | 'ERROR'
  | 'PLAY_PROGRESS'
  | 'SEEK'

interface SoundCloudWidget {
  play(): void
  pause(): void
  seekTo(milliseconds: number): void
  bind(event: string, listener: WidgetListener): void
  unbind(event: string): void
}

interface SoundCloudWidgetFactory {
  (frame: HTMLIFrameElement): SoundCloudWidget
  Events: Record<SoundCloudEvent, string>
}

interface MixcloudEvent {
  on(listener: WidgetListener): void
  off(listener: WidgetListener): void
}

interface MixcloudWidget {
  ready: PromiseLike<unknown>
  play(): PromiseLike<unknown>
  pause(): PromiseLike<unknown>
  seek(seconds: number): PromiseLike<unknown>
  events: Record<
    'play' | 'pause' | 'progress' | 'ended' | 'error',
    MixcloudEvent
  >
}

declare global {
  interface Window {
    SC?: { Widget: SoundCloudWidgetFactory }
    Mixcloud?: { PlayerWidget: (frame: HTMLIFrameElement) => MixcloudWidget }
  }
}

const widgetTimeout = 15_000
const sdkScripts = new Map<string, Promise<void>>()
const mixcloudWidgets = new WeakMap<HTMLIFrameElement, MixcloudWidget>()

export function loadMixWidgetSdk(kind: MixWidgetKind) {
  const src = mixWidgetDetails[kind].script
  const existing = sdkScripts.get(src)
  if (existing) return existing

  const loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    const failed = () => {
      clearTimeout(timeout)
      sdkScripts.delete(src)
      script.remove()
      reject(new Error('The mix player script could not be loaded'))
    }
    const timeout = setTimeout(failed, widgetTimeout)
    script.src = src
    script.async = true
    script.onload = () => {
      clearTimeout(timeout)
      resolve()
    }
    script.onerror = failed
    document.head.appendChild(script)
  })
  sdkScripts.set(src, loading)
  return loading
}

function isPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function connectSoundCloud(
  frame: HTMLIFrameElement,
  events: MixWidgetEvents,
  signal: AbortSignal,
) {
  const factory = window.SC?.Widget
  if (typeof factory !== 'function')
    throw new Error('The SoundCloud widget is unavailable')
  const widget = factory(frame)
  const names = factory.Events
  const reportPosition = (value: unknown) => {
    if (
      typeof value === 'object' &&
      value !== null &&
      'currentPosition' in value &&
      isPosition(value.currentPosition)
    ) {
      events.position(value.currentPosition / 1_000)
    }
  }
  const listeners: [SoundCloudEvent, WidgetListener][] = [
    ['PLAY', () => events.playing(true)],
    ['PAUSE', () => events.playing(false)],
    ['PLAY_PROGRESS', reportPosition],
    ['SEEK', reportPosition],
    ['FINISH', events.ended],
    ['ERROR', events.error],
  ]
  signal.addEventListener(
    'abort',
    () => {
      widget.unbind(names.READY)
      for (const [name] of listeners) widget.unbind(names[name])
    },
    { once: true },
  )
  widget.bind(names.READY, () => {
    if (signal.aborted) return
    for (const [name, listener] of listeners) widget.bind(names[name], listener)
    events.ready({
      play: () => widget.play(),
      pause: () => widget.pause(),
      seek: (seconds) => widget.seekTo(Math.round(seconds * 1_000)),
    })
  })
}

async function connectMixcloud(
  frame: HTMLIFrameElement,
  events: MixWidgetEvents,
  signal: AbortSignal,
) {
  const sdk = window.Mixcloud
  if (typeof sdk?.PlayerWidget !== 'function')
    throw new Error('The Mixcloud widget is unavailable')
  const widget = mixcloudWidgets.get(frame) ?? sdk.PlayerWidget(frame)
  mixcloudWidgets.set(frame, widget)
  await widget.ready
  if (signal.aborted) return

  const listeners: [keyof MixcloudWidget['events'], WidgetListener][] = [
    ['play', () => events.playing(true)],
    ['pause', () => events.playing(false)],
    [
      'progress',
      (position) => {
        if (isPosition(position)) events.position(position)
      },
    ],
    ['ended', events.ended],
    ['error', events.error],
  ]
  const bound: [MixcloudEvent, WidgetListener][] = []
  signal.addEventListener(
    'abort',
    () => {
      for (const [event, listener] of bound) event.off(listener)
    },
    { once: true },
  )
  for (const [name, listener] of listeners) {
    const event = widget.events[name]
    if (!event) continue
    event.on(listener)
    bound.push([event, listener])
  }
  events.ready({
    play: () => widget.play(),
    pause: () => widget.pause(),
    seek: (seconds) => widget.seek(seconds),
  })
}

export async function connectMixWidget(
  kind: MixWidgetKind,
  frame: HTMLIFrameElement,
  events: MixWidgetEvents,
  signal: AbortSignal,
) {
  const timeout = setTimeout(events.error, widgetTimeout)
  const clearReadyTimeout = () => clearTimeout(timeout)
  signal.addEventListener('abort', clearReadyTimeout, { once: true })
  const untilReady = {
    ...events,
    ready: (controls: MixWidgetControls) => {
      clearReadyTimeout()
      if (!signal.aborted) events.ready(controls)
    },
    error: () => {
      clearReadyTimeout()
      if (!signal.aborted) events.error()
    },
  }

  try {
    if (kind === 'soundcloud') connectSoundCloud(frame, untilReady, signal)
    else await connectMixcloud(frame, untilReady, signal)
  } catch {
    untilReady.error()
  }
}
