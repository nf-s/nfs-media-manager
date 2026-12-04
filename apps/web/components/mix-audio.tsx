'use client'

import type Hls from 'hls.js'
import { useEffect, useRef } from 'react'
import type { MixRecording } from '@/utils/mix-recording'

const HLS_MIME_TYPE = 'application/vnd.apple.mpegurl'
const RECORDING_ERROR = 'Could not play this recording.'

interface MixAudioProps {
  recording: MixRecording
  occurrenceKey: string
  title: string
  playing: boolean
  startPosition: number
  onPlayingChange: (playing: boolean) => void
  onPosition: (seconds: number) => void
  onEnded: () => void
  onError: (message: string) => void
}

export function MixAudio({
  recording: { kind, url },
  occurrenceKey,
  title,
  playing,
  startPosition,
  onPlayingChange,
  onPosition,
  onEnded,
  onError,
}: MixAudioProps) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const latestPosition = useRef(0)
  const setPlaying = useRef<((playing: boolean) => void) | null>(null)

  useEffect(() => {
    latestPosition.current =
      Number.isFinite(startPosition) && startPosition > 0 ? startPosition : 0
  }, [startPosition])

  useEffect(() => {
    const element = audioRef.current
    if (!element || (kind !== 'mp3' && kind !== 'hls')) return

    const audio = element
    const lifetime = new AbortController()
    const { signal } = lifetime
    const initialPosition = latestPosition.current
    let hls: Hls | undefined
    let attached = false
    let failed = false
    let wantedPlaying = false
    let playRequest = 0
    let positionApplied = initialPosition === 0

    function fail(message: string) {
      if (signal.aborted || failed) return
      failed = true
      audio.pause()
      onError(message)
    }

    function applyPlayback() {
      if (!attached || failed) return
      const request = ++playRequest
      if (!wantedPlaying) {
        audio.pause()
      } else if (audio.paused) {
        void audio.play().catch((error: unknown) => {
          if (signal.aborted || request !== playRequest || failed) return
          if (error instanceof DOMException) {
            if (error.name === 'AbortError') return
            if (error.name === 'NotAllowedError') {
              onPlayingChange(false)
              return
            }
          }
          fail(RECORDING_ERROR)
        })
      }
    }

    setPlaying.current = (next) => {
      wantedPlaying = next
      applyPlayback()
    }

    audio.addEventListener(
      'loadedmetadata',
      () => {
        if (
          !attached ||
          positionApplied ||
          audio.readyState < HTMLMediaElement.HAVE_METADATA
        )
          return
        audio.currentTime = Number.isFinite(audio.duration)
          ? Math.min(initialPosition, audio.duration)
          : initialPosition
        positionApplied = true
      },
      { signal },
    )
    audio.addEventListener(
      'timeupdate',
      () => {
        if (
          attached &&
          positionApplied &&
          !failed &&
          audio.readyState >= HTMLMediaElement.HAVE_METADATA
        ) {
          onPosition(audio.currentTime)
        }
      },
      { signal },
    )
    audio.addEventListener(
      'playing',
      () => {
        if (attached && !audio.paused && !failed) onPlayingChange(true)
      },
      { signal },
    )
    audio.addEventListener(
      'pause',
      () => {
        if (attached && audio.paused && !audio.ended && !failed)
          onPlayingChange(false)
      },
      { signal },
    )
    audio.addEventListener(
      'ended',
      () => {
        if (attached && audio.ended && !failed) onEnded()
      },
      { signal },
    )
    audio.addEventListener(
      'error',
      () => {
        if (attached && audio.error) fail(RECORDING_ERROR)
      },
      { signal },
    )

    function attachNative() {
      if (audio.getAttribute('src') === url) audio.load()
      else audio.src = url
      attached = true
      applyPlayback()
    }

    const nativeHls = Boolean(audio.canPlayType(HLS_MIME_TYPE))
    // Prefer native HLS for AirPlay. Some other browsers advertise HLS while
    // relying on MSE to reliably play archive streams.
    if (
      kind === 'mp3' ||
      (nativeHls && 'webkitShowPlaybackTargetPicker' in audio)
    ) {
      attachNative()
    } else {
      if (audio.hasAttribute('src')) {
        audio.removeAttribute('src')
        audio.load()
      }
      void import('hls.js')
        .then(({ default: HlsPlayer }) => {
          if (signal.aborted) return
          if (!HlsPlayer.isSupported()) {
            if (nativeHls) attachNative()
            else fail('This browser cannot play this recording.')
            return
          }
          hls = new HlsPlayer({ startPosition: initialPosition || -1 })
          hls.on(HlsPlayer.Events.MEDIA_ATTACHED, () => {
            attached = true
            applyPlayback()
          })
          hls.on(HlsPlayer.Events.ERROR, (_event, error) => {
            if (error.fatal) fail(RECORDING_ERROR)
          })
          hls.loadSource(url)
          hls.attachMedia(audio)
        })
        .catch(() => fail(RECORDING_ERROR))
    }

    return () => {
      lifetime.abort()
      setPlaying.current = null
      hls?.destroy()
      audio.pause()
      if (!audio.isConnected) {
        audio.removeAttribute('src')
        audio.load()
      }
    }
  }, [occurrenceKey, kind, url, onEnded, onError, onPlayingChange, onPosition])

  useEffect(() => {
    setPlaying.current?.(playing)
  }, [
    occurrenceKey,
    kind,
    url,
    onEnded,
    onError,
    onPlayingChange,
    onPosition,
    playing,
  ])

  return <audio ref={audioRef} aria-label={title} controls preload="metadata" />
}
