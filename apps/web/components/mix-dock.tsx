'use client'

import { useLayoutEffect, useMemo, useRef } from 'react'
import { DockPopover } from './dock-popover'
import Link from 'next/link'
import { ListMusic, Play, Pause, SkipForward, X } from 'lucide-react'
import { Button } from '@repo/ui/components/ui/button'
import { mixRecording } from '@/utils/mix-recording'
import { MixAudio } from './mix-audio'
import { MixEmbed } from './mix-embed'
import type { useMixPlayer } from './mix-playback-provider'

export function MixDock({
  player,
}: {
  player: NonNullable<ReturnType<typeof useMixPlayer>>
}) {
  const { queue, playing, failure } = player
  const { current, upcoming } = queue
  const mix = current?.mix
  const recording = useMemo(() => (mix ? mixRecording(mix) : null), [mix])
  const media = recording &&
    current && {
      recording,
      title: current.mix.title,
      playing,
      startPosition: queue.position,
      onEnded: player.onEnded,
      onError: player.onError,
      onPlayingChange: player.onPlayingChange,
      onPosition: player.onPosition,
    }
  const dock = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const node = dock.current
    const shell = node?.closest('.app-shell')
    if (!node || !(shell instanceof HTMLElement)) return
    const measure = () =>
      shell.style.setProperty('--mix-dock-height', node.offsetHeight + 'px')
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => {
      observer.disconnect()
      shell.style.removeProperty('--mix-dock-height')
    }
  }, [])
  const label = failure ? 'Retry mix' : playing ? 'Pause mix' : 'Play mix'
  return (
    <section
      ref={dock}
      className="player-dock"
      data-mix-player=""
      aria-label="Mix player"
    >
      <div className="mix-player-row">
        <div className="player-text">
          <strong>
            {mix ? (
              <Link href={'/mixes/' + encodeURIComponent(mix.id)}>
                {mix.title}
              </Link>
            ) : (
              'Mix queue'
            )}
          </strong>
          <span>{mix?.sourceTitle ?? upcoming[0]?.mix.title}</span>
        </div>
        <div className="player-buttons">
          <Button
            icon
            size="sm"
            aria-label={label}
            title={label}
            onClick={player.toggle}
          >
            {playing ? (
              <Pause aria-hidden className="ds-i" />
            ) : (
              <Play aria-hidden className="ds-i" />
            )}
          </Button>
          <Button
            icon
            size="sm"
            variant="ghost"
            aria-label="Next mix"
            title="Next mix"
            disabled={!upcoming.length}
            onClick={() => player.startNext()}
          >
            <SkipForward aria-hidden className="ds-i" />
          </Button>
          <DockPopover
            title="Mix queue"
            action={
              player.showMusic && (
                <Button size="xs" variant="ghost" onClick={player.showMusic}>
                  Music player
                </Button>
              )
            }
            label={`Mix queue: ${upcoming.length} queued`}
            trigger={
              <>
                <ListMusic aria-hidden className="ds-i" />
                <span>{upcoming.length}</span>
              </>
            }
          >
            {(close) =>
              upcoming.length ? (
                <ol className="queue-list">
                  {upcoming.map((entry) => (
                    <li key={entry.key} className="queue-row">
                      <Button
                        variant="ghost"
                        className="queue-item"
                        aria-label={`Play ${entry.mix.title}`}
                        onClick={() => {
                          player.startNext(entry.key)
                          close()
                        }}
                      >
                        {entry.mix.title}
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        icon
                        aria-label={`Remove ${entry.mix.title} from queue`}
                        onClick={() => player.remove(entry.key)}
                      >
                        <X aria-hidden className="ds-i" />
                      </Button>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="quiet">No mixes queued.</p>
              )
            }
          </DockPopover>
          <Button
            size="sm"
            icon
            variant="ghost"
            title="Stop and clear mix queue"
            aria-label="Stop and clear mix queue"
            onClick={player.clear}
          >
            <X aria-hidden className="ds-i" />
          </Button>
        </div>
      </div>
      {failure && mix && (
        <div className="player-alert" role="alert">
          <span>{failure}</span>
          <a href={mix.url} rel="noopener noreferrer" target="_blank">
            Open station page
          </a>
        </div>
      )}
      {media &&
        current &&
        (recording?.kind === 'mp3' || recording?.kind === 'hls' ? (
          <MixAudio occurrenceKey={current.key} {...media} />
        ) : (
          <MixEmbed key={current.key} {...media} />
        ))}
    </section>
  )
}
