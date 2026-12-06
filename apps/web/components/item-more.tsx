'use client'

import { useRef, useState } from 'react'
import { ListMusic, Maximize2, X } from 'lucide-react'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import { RowMoreMenu, type DetailMenuItem } from './action-menu'
import { useDetailInspector } from './detail-inspector-context'
import { LibraryPlaylistPicker } from './library-playlist-picker'
import { detailPageHref } from '@/utils/detail-inspector'
import { itemSubject, libraryDetailKinds } from '@/utils/library-playlists'

/**
 * The playlist a row is listed in. A library playlist's entry can be removed
 * (`onRemove`, which removes it and reports the result); an imported
 * playlist's cannot.
 */
export type ItemMorePlaylist =
  | { kind: 'imported'; id: string }
  | { kind: 'library'; id: string; onRemove: () => void }

const icon = {
  add: <ListMusic className="ds-i" data-size="sm" aria-hidden />,
  remove: <X className="ds-i" data-size="sm" aria-hidden />,
  open: <Maximize2 className="ds-i" data-size="sm" aria-hidden />,
}

/**
 * An item's More menu: Add to playlist… and Open details; inside a playlist
 * Add to another playlist… and, for a library playlist, Remove from this
 * playlist. `open` is the Open details action, or its page when there is no
 * inspector.
 */
export function itemMoreMenuItems({
  playlist,
  onAdd,
  open,
}: {
  playlist?: ItemMorePlaylist
  onAdd: (anchor: HTMLElement) => void
  open: ((anchor: HTMLElement) => void) | string
}): DetailMenuItem[] {
  return [
    {
      label: playlist ? 'Add to another playlist…' : 'Add to playlist…',
      icon: icon.add,
      onSelect: onAdd,
    },
    ...(playlist?.kind === 'library'
      ? [
          {
            label: 'Remove from this playlist',
            icon: icon.remove,
            onSelect: playlist.onRemove,
          },
        ]
      : []),
    typeof open === 'string'
      ? { label: 'Open details', icon: icon.open, href: open }
      : { label: 'Open details', icon: icon.open, onSelect: open },
  ]
}

/**
 * More actions for one library item, after Play and Add to queue (or alone
 * with `place`, for an item that cannot be played). Add to playlist…
 * replaces the menu with the picker, opened from the same button, and the
 * group stays shown while it is open.
 */
export function ItemMore({
  library,
  item,
  detailView,
  playlist,
  place,
  variant,
  extraItems = [],
  chooseLibraryPlaylist,
  playlistEntryKey,
}: {
  library: LibraryPlaylistLibrary
  item: { id?: string; title: string }
  detailView?: Record<string, string>
  playlist?: ItemMorePlaylist
  extraItems?: readonly DetailMenuItem[]
  chooseLibraryPlaylist?: () => void
  playlistEntryKey?: string
  place?: 'tile' | 'row'
  variant?: 'ghost'
}) {
  const inspector = useDetailInspector()
  const anchor = useRef<HTMLElement | null>(null)
  const [picking, setPicking] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const view = detailView && new URLSearchParams(detailView)
  const target = item.id && {
    kind: libraryDetailKinds[library],
    id: item.id,
    view: view?.toString(),
  }
  function openPicker(button: HTMLElement) {
    anchor.current = button
    setPicking(true)
  }
  const items = target
    ? itemMoreMenuItems({
        playlist,
        onAdd: chooseLibraryPlaylist ?? openPicker,
        open: inspector
          ? (button) => inspector.open(target, button)
          : detailPageHref(target, view),
      })
    : []
  if (chooseLibraryPlaylist || playlistEntryKey)
    items.splice(1, 0, {
      label: 'Add to Spotify playlist…',
      onSelect: openPicker,
    })
  return (
    <>
      <RowMoreMenu
        title={item.title}
        items={[...items, ...extraItems]}
        place={place}
        expanded={pickerOpen}
        variant={variant}
      />
      {picking && (
        <LibraryPlaylistPicker
          subject={
            item.id
              ? itemSubject(library, { id: item.id, title: item.title })
              : { library, selection: { ids: [] }, count: 1, title: item.title }
          }
          playlistEntryKey={playlistEntryKey}
          anchor={anchor}
          sheet
          showOnMount
          excludePlaylistId={playlist?.id}
          onOpenChange={(open) => {
            setPickerOpen(open)
            if (!open) setPicking(false)
          }}
        />
      )}
    </>
  )
}

/**
 * More for an item of a library list, as a play control's `more`; an item
 * outside the library has none.
 */
export function libraryItemMore(
  library: LibraryPlaylistLibrary,
  item: { id: string; title: string; inLibrary?: boolean },
  playlist?: ItemMorePlaylist,
) {
  return item.inLibrary === false ? undefined : (
    <ItemMore
      library={library}
      item={{ id: item.id, title: item.title }}
      playlist={playlist}
    />
  )
}
