'use client'

import { toast, Toaster } from '@repo/ui/components/ui/sonner'
import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
  type Query,
} from '@tanstack/react-query'
import { usePathname } from 'next/navigation'
import { createContext, useContext, useLayoutEffect } from 'react'
import type { LibraryActionKind } from '@repo/ui/components/ds/library-action'
import { observeDocumentBrowsePath } from '@/hooks/useBrowsePerformance'
import { clientQueryDefaults } from '@/utils/query-cache'
import {
  isPlaybackCatalogBusy,
  offerPlaybackCatalogRetry,
} from '@/utils/playback-catalog'
import { initializeKeyNotation } from '@/utils/key-notation'
import { startDeviceStore } from '@/utils/device-store/bootstrap'
import { trackListFetches } from '@/utils/library-writes'

initializeKeyNotation()

type ServerErrorLike = {
  statusCode: number
  message: string
  description?: string | null
}

type BetterAuthErrorLike = Error & {
  error: {
    message: string
  }
}

function isServerErrorLike(value: unknown): value is ServerErrorLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'statusCode' in value &&
    typeof value.statusCode === 'number' &&
    'message' in value &&
    typeof value.message === 'string'
  )
}

function isBetterAuthErrorLike(value: Error): value is BetterAuthErrorLike {
  return (
    'error' in value &&
    typeof value.error === 'object' &&
    value.error !== null &&
    'message' in value.error &&
    typeof value.error.message === 'string'
  )
}

function isMessageOnlyObject(value: unknown): value is { message: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'message' in value &&
    typeof value.message === 'string'
  )
}

function handleError(data: unknown): void {
  const message =
    typeof data === 'string'
      ? data
      : isMessageOnlyObject(data)
        ? data.message
        : undefined
  if (!message) return
  const detail = isServerErrorLike(data)
    ? data.description
    : data instanceof Error
      ? isBetterAuthErrorLike(data)
        ? data.error.message
        : data.cause?.toString()
      : undefined
  const description = detail && detail !== message ? detail : undefined
  const notify = () =>
    toast.error(message, {
      description,
      id: JSON.stringify([message, description]),
    })
  if (typeof window === 'undefined') {
    notify()
    return
  }
  // The cache reports the error before the component renders its alert.
  window.setTimeout(
    () =>
      window.requestAnimationFrame(() => {
        for (const alert of document.querySelectorAll<HTMLElement>(
          '[role="alert"]',
        )) {
          if (!alert.checkVisibility() || alert.closest('[data-sonner-toast]'))
            continue
          const text = alert.innerText
          if (
            text.includes(message) &&
            (!description || text.includes(description))
          )
            return
        }
        notify()
      }),
    0,
  )
}

const playbackCatalogNotices = new WeakMap<object, string | number>()
const busyPlaybackSaves = new Set<Query<unknown, unknown>>()
let busyPlaybackNotice: string | number | undefined

function clearBusyPlaybackSave(query: Query<unknown, unknown>) {
  if (
    !busyPlaybackSaves.delete(query) ||
    busyPlaybackSaves.size ||
    busyPlaybackNotice === undefined
  )
    return
  toast.dismiss(busyPlaybackNotice)
  busyPlaybackNotice = undefined
}

async function retryBusyPlaybackSaves() {
  busyPlaybackNotice = undefined
  for (const query of [...busyPlaybackSaves])
    await query.fetch().catch(() => undefined)
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: clientQueryDefaults,
  },
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.queryKey[0] === 'playback-catalog') {
        if (isPlaybackCatalogBusy(error)) {
          if (query.queryKey[1] === 'playback-queue') return
          busyPlaybackSaves.add(query)
          busyPlaybackNotice ??= offerPlaybackCatalogRetry(
            error,
            retryBusyPlaybackSaves,
          )
          return
        }
        clearBusyPlaybackSave(query)
        const notice = offerPlaybackCatalogRetry(
          error,
          () => void query.fetch().catch(() => undefined),
          playbackCatalogNotices.get(query),
        )
        playbackCatalogNotices.set(query, notice)
      } else handleError(error)
    },
    onSuccess: (_, query) => {
      clearBusyPlaybackSave(query)
      const notice = playbackCatalogNotices.get(query)
      if (notice === undefined) return
      toast.dismiss(notice)
      playbackCatalogNotices.delete(query)
    },
  }),
  mutationCache: new MutationCache({
    onError: handleError,
  }),
})
// Before any query fetches, so a detail's placeholder knows when each list was requested.
trackListFetches(queryClient)

export const ConfigContext = createContext<{
  appUrl: string
  apiBaseUrl: string
}>({
  appUrl: '',
  apiBaseUrl: '',
})

export const useConfig = () => {
  return useContext(ConfigContext)
}

interface Props {
  children?: React.ReactNode
  appUrl: string
  apiBaseUrl: string
}

type AnnounceLibraryAddition = (
  kind: LibraryActionKind,
  title: string,
  receiptId?: string,
) => void
const LibraryAnnouncementContext = createContext<AnnounceLibraryAddition>(
  () => {},
)
export const useAnnounceLibraryAddition = () =>
  useContext(LibraryAnnouncementContext)

function BrowseDocumentTiming() {
  const pathname = usePathname()
  useLayoutEffect(() => {
    if (pathname) observeDocumentBrowsePath()
  }, [pathname])
  return null
}

const Providers: React.FC<Props> = ({ children, appUrl, apiBaseUrl }) => {
  // A hook, not an element: an element added here or beside the shell moves
  // the shell's place in the useId tree, and hydration that waits for part of
  // the page can then lose it, so every id under the shell differs from the
  // server's. Layout effects run before any query subscribes, so the first
  // Browse read can use the copy.
  useLayoutEffect(
    () => startDeviceStore({ apiBaseUrl, client: queryClient }),
    [apiBaseUrl],
  )
  return (
    <ConfigContext.Provider value={{ appUrl, apiBaseUrl }}>
      <QueryClientProvider client={queryClient}>
        <BrowseDocumentTiming />
        <LibraryAnnouncementContext.Provider
          value={(kind, title, receiptId) => {
            const message = `Added ${kind} to library · ${title}`
            const announce = () => toast.success(message, { id: message })
            if (!receiptId) {
              announce()
              return
            }
            // The mutation cache and its Add buttons render before deciding whether a toast is needed.
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const visibleReceipt = [
                  ...document.querySelectorAll<HTMLButtonElement>(
                    '[data-library-receipt]',
                  ),
                ].some(
                  (button) =>
                    button.dataset.libraryReceipt === receiptId &&
                    button.getClientRects().length > 0 &&
                    getComputedStyle(button).visibility === 'visible',
                )
                if (!visibleReceipt) announce()
              })
            })
          }}
        >
          {children}
        </LibraryAnnouncementContext.Provider>
        <Toaster />
      </QueryClientProvider>
    </ConfigContext.Provider>
  )
}

export default Providers
