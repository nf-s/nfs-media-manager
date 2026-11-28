import { STORE_DIRECTORY, STORE_LOCK } from './protocol'

const removalRequestKey = 'library:device-store-removal'
const completedRemovalKey = 'library:device-store-removal-completed'
const openedCopyKey = 'library:device-store-opened'
/** The pool's files can take a moment to close after the Worker stops. */
const REMOVE_RETRY_MS = [100, 250, 500, 1_000]

function pendingRemoval() {
  try {
    const requested = window.localStorage.getItem(removalRequestKey)
    return requested !== window.localStorage.getItem(completedRemovalKey)
      ? requested
      : null
  } catch {
    return null
  }
}

export function requestDeviceCopyRemoval(reason: 'off' | 'signed-out') {
  try {
    window.localStorage.setItem(
      removalRequestKey,
      `${reason}:${crypto.randomUUID()}`,
    )
  } catch {
    // The lock and the current removal attempt work without localStorage.
  }
}

export function noteDeviceCopyOpened() {
  try {
    window.localStorage.setItem(openedCopyKey, 'yes')
  } catch {
    // Directory lookup is still available when localStorage is denied.
  }
}

export function hasKnownDeviceCopy(): boolean {
  try {
    return (
      pendingRemoval() !== null ||
      window.localStorage.getItem(openedCopyKey) === 'yes'
    )
  } catch {
    return false
  }
}

export function isSignOutRemoval(event: StorageEvent): boolean {
  return (
    event.key === removalRequestKey &&
    event.newValue?.startsWith('signed-out:') === true
  )
}

/** The caller must hold STORE_LOCK until the removal settles. */
export async function removeDeviceCopy(signal?: AbortSignal): Promise<void> {
  const request = pendingRemoval()
  const root = await navigator.storage.getDirectory()
  for (const delay of [0, ...REMOVE_RETRY_MS]) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    signal?.throwIfAborted()
    try {
      await root.removeEntry(STORE_DIRECTORY, { recursive: true })
    } catch (error) {
      if (!(error instanceof DOMException)) throw error
      if (
        error.name === 'NoModificationAllowedError' &&
        delay !== REMOVE_RETRY_MS.at(-1)
      )
        continue
      if (error.name !== 'NotFoundError') throw error
    }
    try {
      window.localStorage.removeItem(openedCopyKey)
      if (request) {
        // A newer request from another tab must stay pending.
        window.localStorage.setItem(completedRemovalKey, request)
      }
    } catch {
      // The copy is gone. A future open can retry acknowledging removal.
    }
    return
  }
}

/** An interrupted sign-out must finish removing the old copy before opening a Worker. */
export async function removePendingDeviceCopy(): Promise<void> {
  if (pendingRemoval()) await removeDeviceCopy()
}

export function hasDeviceCopyStorage(): boolean {
  return typeof navigator.storage?.getDirectory === 'function'
}

export function hasDeviceCopyLock(): boolean {
  return typeof navigator.locks?.request === 'function'
}

/** Cleans up a copy even when this page could not start a Worker. */
export async function removeDeviceCopyWhenIdle(
  signal: AbortSignal,
): Promise<boolean> {
  if (!hasDeviceCopyLock()) {
    const root = await navigator.storage.getDirectory()
    try {
      await root.getDirectoryHandle(STORE_DIRECTORY)
      return false
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError')
        return true
      throw error
    }
  }
  await navigator.locks.request(STORE_LOCK, { signal }, () =>
    removeDeviceCopy(signal),
  )
  return true
}
