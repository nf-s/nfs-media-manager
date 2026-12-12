'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  type RefObject,
} from 'react'
import { browsePreferences, restoreSavedBrowse } from '@/utils/media-grid'
import {
  composeSharedBrowse,
  sharedBrowseKey,
  sharedBrowseLibrary,
} from '@/utils/shared-browse'
import { locationHref, type WorkspaceTab } from '@/utils/workspace-tabs'

/**
 * The selected workspace tab, as Browse pages see it. An empty query on a
 * restored Browse tab is an explicit part of its snapshot.
 */
export const WorkspaceBrowseNavigation = createContext<{
  /** Keys the page content, so a tab switch remounts only the page. */
  tabId: string
  /** Whether this tab still owns the page while a transition is pending. */
  ownsPage: () => boolean
  restored: RefObject<WorkspaceTab | null>
  replace: (href: string) => void
  /** The Browse query this tab last had on `collection`'s page. */
  remembered: (collection: string) => string | null
  remember: (collection: string, query: string) => void
}>({
  tabId: 'initial',
  ownsPage: () => true,
  restored: { current: null },
  replace: (href) => window.history.replaceState(null, '', href),
  remembered: () => null,
  remember: () => undefined,
})

export function useWorkspaceTabId() {
  return useContext(WorkspaceBrowseNavigation).tabId
}

function browserStorage() {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/**
 * Puts back what this tab last had on a Browse page opened without settings,
 * with the preferences every tab shares. A page another tab changed opens at
 * its defaults here.
 */
export function useRestoreBrowsePreferences() {
  const navigation = useContext(WorkspaceBrowseNavigation)
  return useCallback(
    (collection: string, pageHref: string) => {
      if (
        window.location.search ||
        navigation.restored.current?.href === locationHref()
      )
        return false
      const page = navigation.remembered(collection)
      const library = sharedBrowseLibrary(collection)
      const saved = restoreSavedBrowse(
        browserStorage(),
        collection,
        library
          ? composeSharedBrowse(
              page,
              navigation.remembered(sharedBrowseKey(library)),
            )
          : page,
      )
      if (!saved) return false
      navigation.replace(`${pageHref}?${saved}`)
      return true
    },
    [navigation],
  )
}

/**
 * Remembers a Browse page's settings: the query for this tab, and the view
 * and columns for every tab.
 */
export function useRememberBrowse() {
  const navigation = useContext(WorkspaceBrowseNavigation)
  return useCallback(
    (collection: string, settings: URLSearchParams) => {
      navigation.remember(collection, settings.toString())
      try {
        window.localStorage.setItem(
          `browse:${collection}`,
          browsePreferences(settings),
        )
      } catch {
        /* The URL and the tab keep the settings when storage is unavailable. */
      }
    },
    [navigation],
  )
}

/**
 * Remembers on this tab the Browse query a page shows, including one it was
 * opened with by a link or a filter pill. Shared preferences are left alone:
 * a link's view is not a choice of view.
 */
export function useRememberShownBrowse(collection: string, query: string) {
  const navigation = useContext(WorkspaceBrowseNavigation)
  useEffect(() => {
    if (query) navigation.remember(collection, query)
  }, [collection, query, navigation])
}
