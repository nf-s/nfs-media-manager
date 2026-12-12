import {
  PlaylistExploreQuerySchema,
  type PlaylistExplore,
  type PlaylistExploreLink,
} from '@repo/schemas/playlist-explore'
import { similarItemKey, type SimilarItem } from '@repo/schemas/tidal'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import type { ExploreEvidence } from './similar-explore'

export const playlistExploreSize = 100

export function playlistExplorePage(params: URLSearchParams) {
  return (
    PlaylistExploreQuerySchema.shape.page.safeParse(params.get('explorePage'))
      .data ?? 1
  )
}

/** A ranked page already includes its Browse fields. Never request a track's Similar list for a playlist ID. */
export function playlistExploreRows(data: PlaylistExplore) {
  const items: SimilarItem[] = []
  const evidence = new Map<string, ExploreEvidence>()
  function lists(links: PlaylistExploreLink[], of: number) {
    if (!links.length) return undefined
    return {
      of,
      links: links.flatMap(({ track, position }) => {
        const source = data.tracks[track]
        if (!source) return []
        const from = [source.artists.join(', '), source.title]
          .filter(Boolean)
          .join(' – ')
        return [{ from, position }]
      }),
    }
  }
  for (const row of data.rows) {
    const item = row[row.primary]
    if (!item) continue
    items.push(item)
    evidence.set(similarItemKey(item), {
      tidal: null,
      lastfm: null,
      playlistTracks: row.evidence.tracks,
      sources: row.evidence.sources,
      links: row.evidence.links,
      tidalLists: lists(row.evidence.tidal, data.tidal.read),
      lastfmLists: lists(row.evidence.lastfm, data.lastfm.read),
    })
  }
  return { items, evidence }
}

const requests = { one: 'request', other: 'requests' }

export function playlistExploreCost({ tidal, lastfm }: PlaylistExplore) {
  return [
    `TIDAL ${formatItemCount(tidal.missing, requests)}`,
    `Last.fm ${formatItemCount(lastfm.missing, requests)}`,
    tidal.skipped && `${formatCount(tidal.skipped)} without a TIDAL ID`,
    lastfm.skipped && `${formatCount(lastfm.skipped)} without Last.fm names`,
    lastfm.budget &&
      `Last.fm ${formatCount(lastfm.budget.remaining)} left this month`,
  ]
    .filter(Boolean)
    .join(' · ')
}
