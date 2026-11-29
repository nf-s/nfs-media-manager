'use client'

import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArtistDetailSchema } from '@repo/schemas/creators'
import { fetchApiData } from '@/utils/api'
import { personDetailOptions } from '@/utils/detail-queries'
import { detailQuery, detailRequestSignal } from '@/utils/detail-request'
import { detailPageHref } from '@/utils/detail-inspector'
import {
  personRoleLabels,
  type CreatorBrowseScope,
} from '@/utils/creator-browse'
import { BrowseFilterPill } from './browse-controls'
import { useConfig } from './providers'

export function CreatorScopeChip({
  scope,
  film = false,
  onMoved,
  onRemove,
}: {
  scope: CreatorBrowseScope
  film?: boolean
  /** The scope names an artist that was merged into another: the kept artist's ID. */
  onMoved: (creatorId: string) => void
  onRemove: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const { creatorId, creatorRole } = scope
  const person = useQuery({
    ...personDetailOptions(apiBaseUrl, creatorId),
    enabled: film,
  })
  // The artist detail observes this key too: the same limit, retry and network rules.
  const artist = useQuery({
    queryKey: ['artist', creatorId],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/artists/${encodeURIComponent(creatorId)}`,
        ArtistDetailSchema,
        { signal: detailRequestSignal(signal) },
      ),
    ...detailQuery,
    enabled: !film,
  })
  const creator = film ? person.data : artist.data
  const currentId = creator?.id
  useEffect(() => {
    if (currentId !== undefined && currentId !== creatorId) onMoved(currentId)
  }, [creatorId, currentId, onMoved])
  const label = creatorRole
    ? personRoleLabels[creatorRole]
    : film
      ? 'Person'
      : 'Artist'
  return (
    <BrowseFilterPill
      mode="required"
      destination={{
        href: detailPageHref({
          kind: film ? 'person' : 'artist',
          id: creatorId,
        }),
        label: creator?.name ?? label,
      }}
      removeLabel={`Remove ${label.toLowerCase()} filter`}
      onRemove={onRemove}
    >
      {creator ? `${label}: ${creator.name}` : label}
    </BrowseFilterPill>
  )
}
