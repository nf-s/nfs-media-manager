'use client'

import { useEffect, useRef } from 'react'
import { createMixWidgetPlayback } from '@/utils/mix-widget-playback'
import type { MixEmbedProps } from './mix-embed'

interface YouTubePlayer {
  playVideo(): void
  pauseVideo(): void
  seekTo(seconds: number, allowSeekAhead: boolean): void
  getCurrentTime(): unknown
  destroy(): void
}

type PlayerEvent = { target: YouTubePlayer; data?: unknown }

interface YouTubeApi {
  Player: new (
    frame: HTMLIFrameElement,
    options: {
      events: {
        onReady: (event: PlayerEvent) => void
        onStateChange: (event: PlayerEvent) => void
        onAutoplayBlocked: () => void
        onError: () => void
      }
    },
  ) => YouTubePlayer
}

declare global {
  interface Window {
    YT?: YouTubeApi
    onYouTubeIframeAPIReady?: () => void
  }
}

const readyTimeout = 15_000
const minimumPlayerSize = 200
// IntersectionObserver reports crossings of the threshold, so use a value just over half.
const requiredVisibleRatio = 0.5001
const playerFailure = 'The YouTube player for this mix is unavailable.'
let sdkLoading: Promise<YouTubeApi> | null = null

function loadYouTubeApi(): Promise<YouTubeApi> {
  if (typeof window.YT?.Player === 'function') return Promise.resolve(window.YT)
  sdkLoading ??= new Promise<YouTubeApi>((resolve, reject) => {
    const script = document.createElement('script')
    const originalReady = window.onYouTubeIframeAPIReady
    const cleanUp = () => {
      clearTimeout(timeout)
      if (window.onYouTubeIframeAPIReady === onReady) {
        window.onYouTubeIframeAPIReady = originalReady
      }
    }
    const onError = () => {
      cleanUp()
      script.remove()
      sdkLoading = null
      reject(new Error(playerFailure))
    }
    const onReady = () => {
      if (typeof window.YT?.Player === 'function') {
        cleanUp()
        resolve(window.YT)
      } else {
        onError()
      }
      originalReady?.()
    }
    const timeout = setTimeout(onError, readyTimeout)
    window.onYouTubeIframeAPIReady = onReady
    script.src = 'https://www.youtube.com/iframe_api'
    script.async = true
    script.onerror = onError
    document.head.appendChild(script)
  })
  return sdkLoading
}

function createVideoFrame(videoId: string, label: string) {
  const url = new URL(`https://www.youtube-nocookie.com/embed/${videoId}`)
  url.searchParams.set('enablejsapi', '1')
  url.searchParams.set('origin', window.location.origin)
  url.searchParams.set('playsinline', '1')
  const frame = document.createElement('iframe')
  frame.src = url.href
  frame.title = label
  frame.width = '100%'
  frame.height = String(minimumPlayerSize)
  frame.style.minWidth = `${minimumPlayerSize}px`
  frame.setAttribute('frameborder', '0')
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen'
  frame.allowFullscreen = true
  frame.referrerPolicy = 'strict-origin-when-cross-origin'
  return frame
}

export function MixVideoEmbed({
  url,
  title,
  playing,
  startPosition,
  onPlayingChange,
  onPosition,
  onEnded,
  onError,
}: Omit<MixEmbedProps, 'recording'> & { url: string }) {
  const container = useRef<HTMLDivElement>(null)
  const applyPlaying = useRef<((playing: boolean) => void) | null>(null)
  const initialPosition = useRef(startPosition)

  useEffect(() => {
    const host = container.current
    if (!host) return
    const videoId = new URL(url).searchParams.get('v')
    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      onPlayingChange(false)
      onError(playerFailure)
      return
    }
    let active = true
    let player: YouTubePlayer | null = null
    let positionTimer: ReturnType<typeof setInterval> | null = null
    let visible = false
    let canStart = false
    let wantsPlayback = false
    const playback = createMixWidgetPlayback(initialPosition.current, {
      onPlayingChange,
      onPosition,
      onEnded,
      onError: () => onError(playerFailure),
    })

    const failure = () => {
      clearTimeout(timer)
      stopReportingPosition()
      if (active) playback.events.error()
    }
    const timer = setTimeout(failure, readyTimeout)
    const frameLabel = `${title} on YouTube`
    const frame = createVideoFrame(videoId, frameLabel)
    host.appendChild(frame)

    function stopReportingPosition() {
      if (positionTimer !== null) clearInterval(positionTimer)
      positionTimer = null
    }
    function reportPosition(target: YouTubePlayer) {
      const seconds = target.getCurrentTime()
      if (
        typeof seconds === 'number' &&
        Number.isFinite(seconds) &&
        seconds >= 0
      ) {
        playback.events.position(seconds)
      }
    }
    function updatePlayback() {
      if (!wantsPlayback) playback.setPlaying(false)
      else if (canStart && !document.hidden) playback.setPlaying(true)
    }
    function pauseWhenHidden() {
      stopReportingPosition()
      wantsPlayback = false
      playback.setPlaying(false)
      onPlayingChange(false)
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!active || !entry) return
        const wasVisible = visible
        visible = entry.isIntersecting && entry.intersectionRatio > 0
        canStart = visible && entry.intersectionRatio >= requiredVisibleRatio
        if (wasVisible && !visible) pauseWhenHidden()
        else updatePlayback()
      },
      { threshold: [0, 0.0001, requiredVisibleRatio] },
    )
    observer.observe(frame)

    const onVisibilityChange = () => {
      if (document.hidden) pauseWhenHidden()
      else updatePlayback()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    applyPlaying.current = (playing) => {
      wantsPlayback = playing
      updatePlayback()
    }

    void loadYouTubeApi()
      .then((api) => {
        if (!active) return
        player = new api.Player(frame, {
          events: {
            onReady({ target }) {
              if (!active) return
              clearTimeout(timer)
              frame.title = frameLabel
              playback.events.ready({
                play: () => target.playVideo(),
                pause: () => target.pauseVideo(),
                seek: (seconds) => target.seekTo(seconds, true),
              })
            },
            onStateChange({ target, data }) {
              if (!active) return
              if (data === 1) {
                if (document.hidden || !visible) {
                  target.pauseVideo()
                  pauseWhenHidden()
                  return
                }
                playback.events.playing(true)
                stopReportingPosition()
                positionTimer = setInterval(() => reportPosition(target), 1_000)
              } else if (data === 2) {
                stopReportingPosition()
                reportPosition(target)
                playback.events.playing(false)
              } else if (data === 0) {
                stopReportingPosition()
                playback.events.ended()
              }
            },
            onAutoplayBlocked() {
              if (active) playback.events.autoplayBlocked()
            },
            onError: failure,
          },
        })
      })
      .catch(failure)

    return () => {
      active = false
      applyPlaying.current = null
      playback.dispose()
      clearTimeout(timer)
      stopReportingPosition()
      observer.disconnect()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      player?.destroy()
      frame.remove()
    }
  }, [onEnded, onError, onPlayingChange, onPosition, title, url])

  useEffect(() => applyPlaying.current?.(playing), [playing, title, url])

  return <div ref={container} />
}
