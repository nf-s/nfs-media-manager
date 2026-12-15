'use client'

import {
  skipToken,
  queryOptions,
  useQueries,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import type { ButtonFeedback } from '@repo/ui/components/ui/button'
import { spotifyConflictAction } from '@/utils/spotify-release-review'

/** The noun an Add to Library action names its item by. */
export type LibraryActionKind =
  | 'track'
  | 'album'
  | 'film'
  | 'artist'
  | 'person'
  | 'playlist'
  | 'collection'
  | 'show'
  | 'item'

/** Add to Library for an item outside the library, offered in its More menu. */
export type LibraryAddition = {
  /** Adds the item and resolves with its library ID. */
  add: () => Promise<string>
  /**
   * What choosing Add to Library does when it is more than `add`, as in the
   * manual add dialog, which then opens the added item. Add to playlist…
   * always uses `add`.
   */
  choose?: (anchor: HTMLElement) => void
  /** How the addition is going, shown on the menu's button. */
  feedback?: ButtonFeedback
  disabled?: boolean
}

type LibraryTarget = {
  kind: string
  catalogId?: string | null
  externalId?: string | null
}

type LibraryReceipt = {
  feedback?: ButtonFeedback
  committedId?: string
  revision: number
  request?: Promise<string>
}

const receiptDuration = 3500
let nextRevision = 0
const receiptKey = (
  kind: string,
  source: 'catalog' | 'external',
  id: string,
) => ['library-addition-receipt', kind, source, id]

function receiptKeys({ kind, catalogId, externalId }: LibraryTarget) {
  return [
    ...(catalogId ? [receiptKey(kind, 'catalog', catalogId)] : []),
    ...(externalId ? [receiptKey(kind, 'external', externalId)] : []),
  ]
}

export function useLibraryAddition(
  target: LibraryTarget,
  recordedMembership?: boolean,
) {
  const client = useQueryClient()
  const { kind, catalogId, externalId } = target
  const identity = catalogId ?? externalId
  const previous = useRef<{ identity: string; inLibrary: boolean } | null>(null)
  useEffect(() => {
    if (!identity || recordedMembership === undefined) return
    if (
      previous.current?.identity === identity &&
      previous.current.inLibrary &&
      !recordedMembership
    )
      forgetLibraryAddition(client, { kind, catalogId, externalId })
    previous.current = { identity, inLibrary: recordedMembership }
  }, [client, kind, catalogId, externalId, identity, recordedMembership])
  return useQueries({
    queries: receiptKeys(target).map((queryKey) =>
      queryOptions<LibraryReceipt | null>({ queryKey, queryFn: skipToken }),
    ),
    combine: (results) =>
      results
        .flatMap(({ data }) => (data ? [data] : []))
        .sort((a, b) => b.revision - a.revision)[0],
  })
}

/**
 * Whether each target has a saved addition, for a list that sorts by library
 * membership while each row reads its own with `useLibraryAddition`.
 */
export function useLibraryAdditionsSaved(targets: readonly LibraryTarget[]) {
  const groups = targets.map(receiptKeys)
  return useQueries({
    queries: groups
      .flat()
      .map((queryKey) =>
        queryOptions<LibraryReceipt | null>({ queryKey, queryFn: skipToken }),
      ),
    combine: (results) => {
      let start = 0
      return groups.map((group) => {
        const receipts = results
          .slice(start, start + group.length)
          .flatMap(({ data }) => (data ? [data] : []))
        start += group.length
        const latest = receipts.sort((a, b) => b.revision - a.revision)[0]
        return Boolean(latest?.committedId)
      })
    },
  })
}

export function libraryAdditionUnavailable(
  client: QueryClient,
  target: LibraryTarget,
) {
  return receiptKeys(target).some((key) => {
    const receipt = client.getQueryData<LibraryReceipt>(key)
    return Boolean(receipt?.request || receipt?.committedId)
  })
}

/**
 * The addition already running or saved for the target, so a second Add, or
 * Add to playlist after Add to Library, reuses it instead of writing again.
 */
export function existingLibraryAddition(
  client: QueryClient,
  target: LibraryTarget,
): Promise<string> | undefined {
  for (const key of receiptKeys(target)) {
    const receipt = client.getQueryData<LibraryReceipt>(key)
    if (receipt?.request) return receipt.request
    if (receipt?.committedId) return Promise.resolve(receipt.committedId)
  }
  return undefined
}

/** A confirmed removal invalidates both the catalog ID and any saved aliases. */
export function forgetLibraryAddition(
  client: QueryClient,
  target: LibraryTarget,
) {
  const targets = receiptKeys(target)
  const known = new Set(
    targets.flatMap((key) => {
      const id = client.getQueryData<LibraryReceipt>(key)?.committedId
      return id ? [id] : []
    }),
  )
  for (const [key, receipt] of client.getQueriesData<LibraryReceipt>({
    queryKey: ['library-addition-receipt', target.kind],
  })) {
    if (receipt?.committedId && known.has(receipt.committedId))
      client.setQueryData(key, null)
  }
}

/** The write is complete as soon as its validated response returns an ID. */
export function saveLibraryAddition(
  client: QueryClient,
  target: LibraryTarget,
  write: () => Promise<string>,
) {
  const keys = receiptKeys(target)
  const existing = existingLibraryAddition(client, target)
  if (existing) return existing
  function publish(
    feedback: ButtonFeedback,
    catalogId?: string,
    request?: Promise<string>,
  ) {
    const receipt = {
      feedback,
      revision: ++nextRevision,
      request,
      committedId: catalogId,
    }
    const destinations = [...keys]
    if (catalogId && catalogId !== target.catalogId)
      destinations.push(receiptKey(target.kind, 'catalog', catalogId))
    for (const key of destinations) client.setQueryData(key, receipt)
    if (feedback.phase === 'done') {
      setTimeout(() => {
        for (const key of destinations)
          if (
            client.getQueryData<LibraryReceipt>(key)?.revision ===
            receipt.revision
          )
            client.setQueryData(key, {
              revision: receipt.revision,
              committedId: catalogId,
            })
      }, receiptDuration)
    }
  }

  const request = Promise.resolve()
    .then(write)
    .then(
      (id) => {
        publish({ phase: 'done', label: 'Added' }, id)
        return id
      },
      (error: unknown) => {
        // The review is the next step. A retry badge would follow the album
        // into the inspector even after the user had resolved the conflict.
        if (target.kind === 'album' && spotifyConflictAction(error)) {
          for (const key of keys) client.setQueryData(key, null)
          throw error
        }
        const status =
          error !== null && typeof error === 'object' && 'statusCode' in error
            ? error.statusCode
            : undefined
        publish(
          typeof status === 'number' && status >= 400 && status < 500
            ? { phase: 'failed', label: 'Add failed · retry' }
            : { phase: 'unconfirmed', label: 'Add unconfirmed · retry' },
        )
        throw error
      },
    )
  publish({ phase: 'pending', label: 'Adding…' }, undefined, request)
  return request
}
