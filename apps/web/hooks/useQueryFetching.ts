'use client'

import { useCallback, useSyncExternalStore } from 'react'
import {
  hashKey,
  notifyManager,
  partialMatchKey,
  useQueryClient,
  type QueryKey,
} from '@tanstack/react-query'

/**
 * Fetching state for one query or one key prefix, in place of
 * `useIsFetching`.
 *
 * `useIsFetching` is called back for every event of the query cache, and any
 * query hook that renders, mounts or unmounts emits one. Each callback is
 * delivered in a zero-delay timer and scans the whole cache. With one
 * subscriber per list row that is events × rows × cached queries of work in
 * the timer queue that also delivers every query result, so results wait
 * seconds to reach the screen. These hooks listen to the cache directly and
 * do nothing for an event about another query.
 */

const notFetching = () => false
const noneFetching = () => 0

/** Whether the query with exactly this key is fetching. */
export function useQueryFetching(queryKey: QueryKey): boolean {
  const client = useQueryClient()
  const hash = hashKey(queryKey)
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const notify = notifyManager.batchCalls(onStoreChange)
      return client.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === hash) notify()
      })
    },
    [client, hash],
  )
  return useSyncExternalStore(
    subscribe,
    () => client.getQueryCache().get(hash)?.state.fetchStatus === 'fetching',
    notFetching,
  )
}

/**
 * How many queries whose key starts with `queryKey` are fetching. For one
 * component on a page, not one per row: it subscribes again when `queryKey`
 * is a new array, and counts by scanning the cache.
 */
export function useQueriesFetching(queryKey: QueryKey): number {
  const client = useQueryClient()
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const notify = notifyManager.batchCalls(onStoreChange)
      return client.getQueryCache().subscribe((event) => {
        if (partialMatchKey(event.query.queryKey, queryKey)) notify()
      })
    },
    [client, queryKey],
  )
  return useSyncExternalStore(
    subscribe,
    () => client.isFetching({ queryKey }),
    noneFetching,
  )
}
