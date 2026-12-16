import { z } from 'zod'
import { SavedSourceSchema } from '@repo/schemas/playback'
import { MixSubscriptionItemSchema } from '@repo/schemas/subscriptions'
import { detailPageHref } from './detail-inspector'
import type { MixItem } from './mix-queue'
import { mixRecording } from './mix-recording'
import type { PendingPlaybackSource, PlaybackSource } from './playback'
import { describeSavedView } from './saved-view-sentence'
import { isWorkspaceHref } from './workspace-tab-destination'

const storageKey = 'media-manager:recently-played-from'
const limit = 8
const ItemKind = z.enum([
  'album',
  'playlist',
  'library-playlist',
  'artist',
  'mix',
  'similar',
  'explore',
])
const ItemId = z
  .string()
  .min(1)
  .max(500)
  .refine((id) => !id.includes('\0') && id !== '.' && id !== '..')
export const ExistingSourcesSchema = z.object({
  sources: z.array(z.object({ kind: ItemKind, itemId: ItemId })).max(limit),
})

function sourceHref(href: string) {
  // Library playlist details have a second path segment, like public playlists.
  return isWorkspaceHref(
    href.replace(/^\/playlists\/library\//, '/playlists/public/'),
  )
}
const RecentSourceSchema = z.object({
  key: z.string().min(1),
  kind: z.union([ItemKind, z.enum(['browse', 'search'])]),
  title: z.string().min(1),
  detail: z.string().nullable(),
  href: SavedSourceSchema.shape.href.refine(sourceHref),
  artworkUrl: z.string().nullable(),
  itemId: ItemId.nullable(),
  inLibrary: z.boolean().optional(),
  replay: SavedSourceSchema.pick({
    descriptor: true,
    label: true,
    length: true,
  }).nullable(),
  mix: MixSubscriptionItemSchema.nullable(),
  playedAt: z.string().datetime(),
})
export type RecentSource = z.infer<typeof RecentSourceSchema>
function sourceKey({
  kind,
  href,
  itemId,
}: Pick<RecentSource, 'kind' | 'href' | 'itemId'>) {
  if (itemId) return kind + ':' + itemId
  const url = new URL(href, 'https://workspace.invalid')
  url.searchParams.sort()
  return kind + ':' + url.pathname + url.search + url.hash
}
function validSource(entry: RecentSource) {
  const { kind, itemId, replay, mix } = entry
  if (
    sourceKey(entry) !== entry.key ||
    ItemKind.safeParse(kind).success !== Boolean(itemId)
  )
    return false
  if (mix || kind === 'mix')
    return (
      kind === 'mix' &&
      mix !== null &&
      mix.id === itemId &&
      !replay &&
      Boolean(mixRecording(mix))
    )
  if (!replay)
    return (
      kind === 'album' ||
      kind === 'artist' ||
      kind === 'browse' ||
      kind === 'search'
    )
  const { descriptor } = replay
  switch (descriptor.type) {
    case 'album':
      return false
    case 'browse':
      return (
        kind === 'browse' ||
        kind === 'search' ||
        kind === 'artist' ||
        kind === 'library-playlist'
      )
    case 'similar-tracks':
      return (
        descriptor.itemId === itemId &&
        ['explore', 'similar', 'playlist', 'library-playlist'].includes(kind)
      )
    default:
      return descriptor.type === kind && descriptor.id === itemId
  }
}
const CheckedSource = RecentSourceSchema.refine(validSource)
const RecentList = z
  .array(CheckedSource)
  .max(limit)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => entry.key)).size === entries.length,
  )

type Definition = PlaybackSource | PendingPlaybackSource
type Identity = Pick<RecentSource, 'kind' | 'itemId' | 'title' | 'detail'>
function identity(source: Definition): Identity | null {
  const { descriptor, href, label } = source
  const title = source.title ?? label
  const detail = source.detail ?? null
  if (!descriptor) return null
  switch (descriptor.type) {
    case 'album':
      return {
        kind: 'album',
        itemId: source.itemId ?? descriptor.tracks[0]?.albumId ?? null,
        title,
        detail,
      }
    case 'playlist':
    case 'library-playlist':
      return { kind: descriptor.type, itemId: descriptor.id, title, detail }
    case 'similar-tracks': {
      const kind = href.startsWith('/playlists/library/')
        ? 'library-playlist'
        : href.startsWith('/playlists/')
          ? 'playlist'
          : label === 'Explore'
            ? 'explore'
            : 'similar'
      return { kind, itemId: descriptor.itemId, title, detail }
    }
    case 'browse': {
      const smart = new URL(href, 'https://workspace.invalid').searchParams.get(
        'smartPlaylist',
      )
      if (smart)
        return {
          kind: 'library-playlist',
          itemId: smart,
          title,
          detail: 'Smart playlist',
        }
      if (source.itemId)
        return { kind: 'artist', itemId: source.itemId, title, detail }
      const view = Object.fromEntries(new URLSearchParams(descriptor.params))
      const q = view.q?.trim()
      if (
        descriptor.collection === 'tracks' &&
        q &&
        (!view.filters || view.filters === '[]') &&
        (!view.ranges || view.ranges === '[]') &&
        !view.listening &&
        !view.creatorId &&
        !view.limitResults
      ) {
        return {
          kind: 'search',
          itemId: null,
          title: 'Tracks matching “' + q + '”',
          detail: 'Tracks',
        }
      }
      return {
        kind: 'browse',
        itemId: null,
        title,
        detail: describeSavedView({
          library: descriptor.collection,
          view,
          playlistName: () => undefined,
        }),
      }
    }
  }
}

const empty: RecentSource[] = []
export const noRecentSources = () => empty
const listeners = new Set<() => void>()
let cached: { raw: string | null; items: RecentSource[] } = {
  raw: null,
  items: empty,
}

export function readRecentSources() {
  if (typeof window === 'undefined') return empty
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (raw === cached.raw) return cached.items
    let items = empty
    if (raw) {
      try {
        items = RecentList.safeParse(JSON.parse(raw)).data ?? empty
      } catch {
        items = empty
      }
    }
    cached = { raw, items }
    return items
  } catch {
    return empty
  }
}
function write(items: RecentSource[] | null) {
  try {
    if (items) window.localStorage.setItem(storageKey, JSON.stringify(items))
    else window.localStorage.removeItem(storageKey)
  } catch {
    // Private browsing and storage limits must never block playback.
    return
  }
  for (const listener of listeners) listener()
}
function remember(entry: Omit<RecentSource, 'key' | 'playedAt'>) {
  if (!sourceHref(entry.href)) return
  const key = sourceKey(entry)
  const parsed = CheckedSource.safeParse({
    ...entry,
    key,
    playedAt: new Date().toISOString(),
  })
  if (parsed.success)
    write(
      [
        parsed.data,
        ...readRecentSources().filter((item) => item.key !== key),
      ].slice(0, limit),
    )
}

export function rememberPlaybackSource(source: Definition) {
  if (typeof window === 'undefined' || !sourceHref(source.href)) return
  const info = identity(source)
  if (!info) return
  const { descriptor, href, label } = source
  // Albums are re-read in full on demand, even after playing a selection.
  const replay =
    descriptor && descriptor.type !== 'album' && 'length' in source
      ? { descriptor, label, length: source.length }
      : null
  remember({
    ...info,
    href,
    artworkUrl: source.artworkUrl ?? null,
    inLibrary: source.inLibrary,
    replay,
    mix: null,
  })
}
export function rememberMix(mix: MixItem) {
  remember({
    kind: 'mix',
    itemId: mix.id,
    title: mix.title,
    inLibrary: mix.inLibrary,
    detail: mix.sourceTitle,
    href: detailPageHref({ kind: 'mix', id: mix.id }),
    artworkUrl: mix.artworkUrl ?? mix.sourceThumbnailUrl,
    replay: null,
    mix: { ...mix, tracklist: undefined },
  })
}
export function removeRecentSource(key: string) {
  write(readRecentSources().filter((item) => item.key !== key))
}
export function renameRecentPlaylist(key: string, title: string) {
  write(
    readRecentSources().map((entry) =>
      entry.key === key
        ? {
            ...entry,
            title,
            replay: entry.replay && { ...entry.replay, label: title },
          }
        : entry,
    ),
  )
}
export function forgetRecentSources() {
  write(null)
}
export function subscribeRecentSources(listener: () => void) {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) listener()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}
