'use client'

import { useSyncExternalStore } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  findCachedEntry,
  newerPlaceholder,
  readDeviceEntry,
  type PlaceholderKind,
} from '@/utils/detail-placeholder'
import {
  libraryWriteState,
  subscribeLibraryWrites,
} from '@/utils/library-writes'

/**
 * The row a detail view shows while its own request is pending or has
 * failed, or `undefined`. Pass `enabled` as "the detail has no record yet".
 *
 * A cached list row is found during render, so the first paint already has
 * it. When the kind has an `entity`, the copy's item read also runs in the
 * background under `['detail-placeholder', kind.resource, id, generation]`.
 * The newer row wins (`newerPlaceholder`): the copy's row replaces the cached
 * one only when the copy's last sync completed after that list's data was
 * updated, since a list the copy never serves (an album's tracks, a
 * playlist's entries) can be newer than the copy, and a cached list can be
 * hours old while the copy is current. With the sync time unknown the cached
 * row stays; with no cached row the copy's row is used. The copy answers
 * nothing while the setting is off, the copy is not filled or a write holds
 * reads. A library write that starts, here or in another tab, drops the
 * placeholder until a list fetched after it settled, or the copy, gives a
 * row again.
 */
export function useDetailPlaceholder<Row extends { id: string }>(
  kind: PlaceholderKind<Row>,
  id: string,
  enabled: boolean,
): Row | undefined {
  const client = useQueryClient()
  const writes = useSyncExternalStore(
    subscribeLibraryWrites,
    libraryWriteState,
    libraryWriteState,
  )
  const active = enabled && writes.pending === 0
  const cached = active ? findCachedEntry(client, kind, id) : undefined
  const device = useQuery({
    queryKey: ['detail-placeholder', kind.resource, id, writes.generation],
    queryFn: ({ signal }) => readDeviceEntry(kind, id, signal),
    enabled: active && kind.entity !== undefined,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  })
  if (!active) return undefined
  return newerPlaceholder(cached, device.data)
}
