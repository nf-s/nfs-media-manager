'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { BrowseActions, PlayPair } from '@repo/ui/components/ds/play'
import type { ButtonFeedback } from '@repo/ui/components/ui/button'
import type { MixItem } from '@/utils/mix-queue'
import { mixRecording } from '@/utils/mix-recording'
import { useMixPlayback } from './mix-playback-provider'

export function useMixPlayControls(item: MixItem) {
  const playback = useMixPlayback()
  const [queueFeedback, setQueueFeedback] = useState<ButtonFeedback>()
  useEffect(() => {
    if (!queueFeedback) return
    const timer = window.setTimeout(() => setQueueFeedback(undefined), 3500)
    return () => window.clearTimeout(timer)
  }, [queueFeedback])

  if (!playback.available || !mixRecording(item)) return null

  return {
    title: item.title,
    playing: playback.currentId === item.id && playback.playing,
    queueFeedback,
    onPlay: () => playback.play(item),
    onQueue: () => {
      if (playback.enqueue(item))
        setQueueFeedback({ phase: 'done', label: 'Queued in app' })
    },
  }
}

export function MixBrowseActions({
  item,
  place,
  more,
}: {
  item: MixItem
  place: 'tile' | 'row'
  more?: ReactNode
}) {
  const controls = useMixPlayControls(item)
  if (controls) return <PlayPair place={place} {...controls} more={more} />
  return more ? <BrowseActions place={place}>{more}</BrowseActions> : null
}
