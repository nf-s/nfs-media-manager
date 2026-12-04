import type { MixWidgetControls } from './mix-widget-sdk'

export const widgetCommandTimeout = 8_000
const resumeTimeout = 2_000

interface MixWidgetPlaybackCallbacks {
  onPlayingChange: (playing: boolean) => void
  onPosition: (seconds: number) => void
  onEnded: () => void
  onError: () => void
}

export function createMixWidgetPlayback(
  startPosition: number,
  callbacks: MixWidgetPlaybackCallbacks,
) {
  let controls: MixWidgetControls | null = null
  let requestedPlaying = false
  let observedPlaying = false
  let pending: {
    playing: boolean
    timer: ReturnType<typeof setTimeout>
    onUnconfirmed: () => void
  } | null = null
  let resumePosition =
    Number.isFinite(startPosition) && startPosition > 0 ? startPosition : null
  let resumeTimer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let errorReported = false

  function clearPending() {
    if (pending) clearTimeout(pending.timer)
    pending = null
  }

  function finishResume() {
    if (resumeTimer !== null) clearTimeout(resumeTimer)
    resumeTimer = null
  }

  function resume() {
    if (!controls || resumePosition === null) return
    const position = resumePosition
    resumePosition = null
    try {
      const seek = controls.seek(position)
      if (seek) {
        // Mixcloud may decline a seek. Report the position the widget actually plays.
        resumeTimer = setTimeout(finishResume, resumeTimeout)
        void Promise.resolve(seek).then(finishResume, finishResume)
      }
    } catch {
      finishResume()
    }
  }

  function applyRequest() {
    if (!controls || stopped) return
    if (
      pending
        ? pending.playing === requestedPlaying
        : observedPlaying === requestedPlaying
    )
      return

    clearPending()
    const playing = requestedPlaying
    const onUnconfirmed = () => {
      if (pending !== command) return
      clearPending()
      requestedPlaying = observedPlaying
      callbacks.onPlayingChange(observedPlaying)
    }
    const command = {
      playing,
      timer: setTimeout(onUnconfirmed, widgetCommandTimeout),
      onUnconfirmed,
    }
    pending = command
    try {
      // A refused autoplay request leaves the widget available for a manual start.
      const result = playing ? controls.play() : controls.pause()
      void Promise.resolve(result).catch(onUnconfirmed)
    } catch {
      onUnconfirmed()
    }
  }

  function dispose() {
    stopped = true
    clearPending()
    finishResume()
  }

  return {
    setPlaying(playing: boolean) {
      requestedPlaying = playing
      applyRequest()
    },
    dispose,
    events: {
      autoplayBlocked() {
        if (pending?.playing) pending.onUnconfirmed()
      },
      ready(widget: MixWidgetControls) {
        if (stopped) return
        controls = widget
        applyRequest()
      },
      playing(playing: boolean) {
        if (stopped) return
        const changed = observedPlaying !== playing
        observedPlaying = playing
        if (pending && pending.playing !== playing) return
        const confirmed = Boolean(pending)
        clearPending()
        requestedPlaying = playing
        if (playing) {
          errorReported = false
          resume()
        }
        if (changed || confirmed) callbacks.onPlayingChange(playing)
      },
      position(seconds: number) {
        if (!stopped && resumePosition === null && resumeTimer === null)
          callbacks.onPosition(seconds)
      },
      ended() {
        if (stopped) return
        dispose()
        callbacks.onEnded()
      },
      error() {
        if (stopped || errorReported) return
        errorReported = true
        clearPending()
        observedPlaying = false
        requestedPlaying = false
        callbacks.onPlayingChange(false)
        callbacks.onError()
      },
    },
  }
}
