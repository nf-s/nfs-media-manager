'use client'

import { useEffect, useRef, useState } from 'react'
import type { MixRecording } from '@/utils/mix-recording'
import { createMixWidgetPlayback } from '@/utils/mix-widget-playback'
import {
  connectMixWidget,
  loadMixWidgetSdk,
  mixWidgetDetails,
  mixWidgetUrl,
  type MixWidgetKind,
} from '@/utils/mix-widget-sdk'
import { MixVideoEmbed } from './mix-video-embed'

export interface MixEmbedProps {
  recording: MixRecording
  title: string
  playing: boolean
  startPosition: number
  onPlayingChange: (playing: boolean) => void
  onPosition: (seconds: number) => void
  onEnded: () => void
  onError: (message: string) => void
}

export function MixEmbed({ recording, ...props }: MixEmbedProps) {
  if (recording.kind === 'youtube')
    return <MixVideoEmbed {...props} url={recording.url} />
  if (recording.kind !== 'soundcloud' && recording.kind !== 'mixcloud')
    return null
  return <MixWidgetEmbed {...props} kind={recording.kind} url={recording.url} />
}

function MixWidgetEmbed({
  kind,
  url,
  title,
  playing,
  startPosition,
  onPlayingChange,
  onPosition,
  onEnded,
  onError,
}: Omit<MixEmbedProps, 'recording'> & { kind: MixWidgetKind; url: string }) {
  const [sdk, setSdk] = useState<{ kind: MixWidgetKind; ready: boolean }>()
  const frame = useRef<HTMLIFrameElement>(null)
  const playback = useRef<ReturnType<typeof createMixWidgetPlayback> | null>(
    null,
  )
  const initialPosition = useRef(startPosition)
  const { name, height } = mixWidgetDetails[kind]
  const src = mixWidgetUrl(kind, url)
  const loaded = sdk?.kind === kind

  useEffect(() => {
    let active = true
    // SoundCloud can announce its readiness as soon as the iframe loads.
    void loadMixWidgetSdk(kind).then(
      () => {
        if (active) setSdk({ kind, ready: true })
      },
      () => {
        if (active) setSdk({ kind, ready: false })
      },
    )
    return () => {
      active = false
    }
  }, [kind])

  useEffect(() => {
    if (!loaded || !frame.current) return
    const failure = `The ${name} player for this mix is unavailable.`
    if (!sdk.ready) {
      onPlayingChange(false)
      onError(failure)
      return
    }

    const abort = new AbortController()
    const player = createMixWidgetPlayback(initialPosition.current, {
      onPlayingChange,
      onPosition,
      onEnded,
      onError: () => onError(failure),
    })
    playback.current = player
    void connectMixWidget(kind, frame.current, player.events, abort.signal)
    return () => {
      player.dispose()
      abort.abort()
      playback.current = null
    }
  }, [
    kind,
    loaded,
    name,
    onEnded,
    onError,
    onPlayingChange,
    onPosition,
    sdk,
    src,
  ])

  useEffect(() => playback.current?.setPlaying(playing), [playing, sdk, src])

  if (!loaded) return null
  return (
    <iframe
      key={src}
      ref={frame}
      src={src}
      title={`${title} on ${name}`}
      width="100%"
      height={height}
      frameBorder="0"
      allow="autoplay; encrypted-media; fullscreen"
      referrerPolicy="strict-origin"
    />
  )
}
