'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  emptyMixQueue,
  makeMixEntry,
  mixEntryKey,
  nextMix,
  readMixQueue,
  saveMixQueue,
  type MixItem,
  type MixQueue,
} from '@/utils/mix-queue'
import { rememberMix } from '@/utils/recently-played'
import {
  PlaybackControlsContext,
  usePlayback,
  usePlaybackControls,
  type PlaybackControls,
} from './playback-provider'

type BrowseControls = {
  currentId: string | null
  playing: boolean
  available: boolean
  play: (item: MixItem) => void
  enqueue: (item: MixItem) => boolean
}
const browseContext = createContext<BrowseControls>({
  currentId: null,
  playing: false,
  available: false,
  play: () => undefined,
  enqueue: () => false,
})
export const useMixPlayback = () => useContext(browseContext)

function useBrowserMixQueue(owner: string) {
  const [queue, setQueue] = useState(emptyMixQueue)
  const model = useRef(queue)
  const [playing, setPlaying] = useState(false)
  const [failure, setFailure] = useState('')
  const spotifyView = usePlayback()
  const spotify = usePlaybackControls()
  const localMusicPlaying =
    spotifyView.target.kind === 'local' &&
    spotifyView.snapshot?.paused === false
  const update = useCallback(
    (next: MixQueue) => {
      model.current = next
      setQueue(next)
      saveMixQueue(owner, next)
    },
    [owner],
  )
  useLayoutEffect(() => {
    const restored = readMixQueue(owner)
    model.current = restored
    setQueue(restored)
    const save = () => saveMixQueue(owner, model.current)
    window.addEventListener('pagehide', save)
    return () => window.removeEventListener('pagehide', save)
  }, [owner])

  useEffect(() => {
    if (playing && localMusicPlaying) spotify.pauseBrowserAudio()
  }, [playing, localMusicPlaying, spotify])

  const choose = useCallback(
    (next: MixQueue) => {
      setFailure('')
      setPlaying(next.current !== null)
      update(next)
    },
    [update],
  )
  const play = useCallback(
    (item: MixItem) => {
      const state = model.current
      if (state.current?.mix.id === item.id && !failure) {
        update({ ...state, visible: true })
        setPlaying((wasPlaying) => !wasPlaying)
        return
      }
      const entry = makeMixEntry(item)
      if (!entry) return
      rememberMix(item)
      if (state.upcoming[0]?.mix.id === item.id) choose(nextMix(state))
      else choose({ ...state, current: entry, position: 0, visible: true })
    },
    [choose, failure, update],
  )
  const enqueue = useCallback(
    (item: MixItem) => {
      const entry = makeMixEntry(item)
      if (entry) {
        const state = model.current
        update({
          ...state,
          upcoming: [...state.upcoming, entry],
          visible: true,
        })
      }
      return entry !== null
    },
    [update],
  )
  const startNext = useCallback(
    (key?: string) => choose(nextMix(model.current, key)),
    [choose],
  )
  const suspend = useCallback(() => {
    if (!model.current.visible) return
    setPlaying(false)
    update({ ...model.current, visible: false })
  }, [update])
  // Local Spotify and station audio share the browser's output. Explicit
  // music playback returns the dock to Spotify and keeps the mix queue.
  const musicControls = useMemo<PlaybackControls>(
    () => ({
      ...spotify,
      play: (...args) => {
        suspend()
        spotify.play(...args)
      },
      toggle: () => {
        suspend()
        spotify.toggle()
      },
      playFromQueue: (key) => {
        suspend()
        spotify.playFromQueue(key)
      },
      playUpcoming: (key) => {
        suspend()
        spotify.playUpcoming(key)
      },
    }),
    [spotify, suspend],
  )
  const currentId = queue.current?.mix.id ?? null
  const browse = useMemo(
    () => ({
      available: true,
      currentId,
      playing,
      play,
      enqueue,
    }),
    [currentId, playing, play, enqueue],
  )

  const sourceKey = queue.current?.key
  const isCurrent = useCallback(
    () =>
      !!sourceKey &&
      model.current.visible &&
      model.current.current?.key === sourceKey,
    [sourceKey],
  )
  const onEnded = useCallback(() => {
    if (isCurrent()) startNext()
  }, [isCurrent, startNext])
  const onPlayingChange = useCallback(
    (value: boolean) => {
      if (isCurrent()) {
        setPlaying(value)
        if (value) setFailure('')
      }
    },
    [isCurrent],
  )
  const onError = useCallback(
    (message: string) => {
      if (!isCurrent()) return
      setPlaying(false)
      setFailure(message)
    },
    [isCurrent],
  )
  const onPosition = useCallback(
    (seconds: number) => {
      if (!isCurrent() || !Number.isFinite(seconds) || seconds < 0) return
      const state = model.current
      model.current = { ...state, position: seconds }
      if (Math.floor(seconds / 5) !== Math.floor(state.position / 5))
        saveMixQueue(owner, model.current)
    },
    [isCurrent, owner],
  )
  const toggle = () => {
    const state = model.current
    if (!state.current) startNext()
    else if (failure)
      choose({
        ...state,
        current: { ...state.current, key: mixEntryKey() },
      })
    else setPlaying((wasPlaying) => !wasPlaying)
  }
  const remove = (key: string) => {
    const state = model.current
    const upcoming = state.upcoming.filter((entry) => entry.key !== key)
    update({
      ...state,
      upcoming,
      visible: !!state.current || upcoming.length > 0,
    })
  }
  return {
    browse,
    musicControls,
    queue,
    playing,
    failure,
    startNext,
    toggle,
    remove,
    onEnded,
    onPlayingChange,
    onError,
    onPosition,
    open: () => update({ ...model.current, visible: true }),
    showMusic: spotifyView.enabled ? suspend : undefined,
    clear: () => choose(emptyMixQueue()),
  }
}

const playerContext = createContext<ReturnType<
  typeof useBrowserMixQueue
> | null>(null)
export const useMixPlayer = () => useContext(playerContext)

export function MixPlaybackProvider({
  owner,
  children,
}: {
  owner: string
  children: ReactNode
}) {
  const player = useBrowserMixQueue(owner)
  return (
    <PlaybackControlsContext.Provider value={player.musicControls}>
      <browseContext.Provider value={player.browse}>
        <playerContext.Provider value={player}>
          {children}
        </playerContext.Provider>
      </browseContext.Provider>
    </PlaybackControlsContext.Provider>
  )
}
