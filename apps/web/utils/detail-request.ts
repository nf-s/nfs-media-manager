import type { NetworkMode } from '@tanstack/react-query'

/**
 * A detail view's own request ends: it answers, fails, or is aborted after
 * `DETAIL_REQUEST_TIMEOUT_MS`, so the view never sits in a loading state
 * for ever. Pass `signal: detailRequestSignal(signal)` to `fetchApiData`
 * from the query function and spread `detailQuery` into the query.
 */
export const DETAIL_REQUEST_TIMEOUT_MS = 20_000

/** TanStack Query's default number of retries. */
const DEFAULT_RETRIES = 3

/**
 * A signal that aborts when `signal` aborts, with its reason, or after
 * `timeoutMs` with a `TimeoutError` carrying `message`. The time limit uses
 * `setTimeout` rather than `AbortSignal.timeout`, so it follows the page's
 * timers.
 */
export function timedRequestSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  message: string,
): AbortSignal {
  const timer = new AbortController()
  const handle = setTimeout(
    () => timer.abort(new DOMException(message, 'TimeoutError')),
    timeoutMs,
  )
  if (!signal) return timer.signal
  if (signal.aborted) {
    clearTimeout(handle)
    return signal
  }
  signal.addEventListener('abort', () => clearTimeout(handle), { once: true })
  if (typeof AbortSignal.any === 'function')
    return AbortSignal.any([signal, timer.signal])
  const both = new AbortController()
  const forward = (source: AbortSignal) => () => both.abort(source.reason)
  signal.addEventListener('abort', forward(signal), { once: true })
  timer.signal.addEventListener('abort', forward(timer.signal), {
    once: true,
  })
  return both.signal
}

/** The query's signal joined with a detail's time limit. */
export function detailRequestSignal(
  signal?: AbortSignal,
  timeoutMs = DETAIL_REQUEST_TIMEOUT_MS,
): AbortSignal {
  return timedRequestSignal(signal, timeoutMs, 'The detail request timed out.')
}

/** Whether a request ended because a `timedRequestSignal` time limit passed. */
export function isDetailTimeout(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === 'TimeoutError'
  )
}

/** No retry after the time limit; otherwise TanStack Query's default of three. */
export function detailRetry(failureCount: number, error: unknown): boolean {
  return !isDetailTimeout(error) && failureCount < DEFAULT_RETRIES
}

/**
 * A detail request's network rules, for a query that sets its own retry. In
 * the default mode TanStack Query holds a request while the browser reports
 * itself offline, before the time limit starts; `always` sends it, so it
 * fails and ends in the failure state. `always` also turns TanStack Query's
 * refetch on reconnect off by default, so it is set again: when the browser
 * reports itself online, a mounted query that is stale is requested again.
 * A query without data (a failed one) is always stale; a record is stale
 * only once its `staleTime` has passed or it has been invalidated, so a
 * fresh record is not requested again.
 */
export const detailNetwork = {
  networkMode: 'always',
  refetchOnReconnect: true,
} satisfies { networkMode: NetworkMode; refetchOnReconnect: boolean }

/**
 * A detail query's retry rule and network rules: an offline request fails, is
 * retried by `detailRetry` (after 1, 2 and 4 seconds), ends in the failure
 * state and is requested again when the browser comes back online.
 */
export const detailQuery = {
  retry: detailRetry,
  ...detailNetwork,
}
