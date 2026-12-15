'use client'

import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookPlus, ListMusic, Maximize2, X } from 'lucide-react'
import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import { RowMoreMenu, type DetailMenuItem } from './action-menu'
import { CatalogItemMore } from './catalog-detail'
import { SpotifyReleaseReviewDialog } from './spotify-release-review'
import { spotifyConflictAction } from '@/utils/spotify-release-review'
import { useDetailInspector } from './detail-inspector-context'
import {
  LibraryPlaylistPicker,
  type PlaylistPickerPlayback,
} from './library-playlist-picker'
import { useRowSpotifyTrackMatch } from './track-spotify-match-action'
import type { LibraryAddition } from '@/hooks/use-library-addition'
import { detailPageHref } from '@/utils/detail-inspector'
import {
  itemSubject,
  libraryDetailKinds,
  outsideItemSubject,
  type PlaylistSubject,
} from '@/utils/library-playlists'

/**
 * The playlist a row is listed in. A library playlist's entry can be removed
 * (`onRemove`, which removes it and reports the result); an imported
 * playlist only allows removing an unsent addition.
 */
export type ItemMorePlaylist =
  | { kind: 'imported'; id: string; onRemove?: () => void; reason?: string }
  | { kind: 'library'; id: string; onRemove: () => void }

const icon = {
  library: <BookPlus className="ds-i" data-size="sm" aria-hidden />,
  add: <ListMusic className="ds-i" data-size="sm" aria-hidden />,
  remove: <X className="ds-i" data-size="sm" aria-hidden />,
  open: <Maximize2 className="ds-i" data-size="sm" aria-hidden />,
}

function removalItems(playlist?: ItemMorePlaylist): DetailMenuItem[] {
  return playlist?.onRemove
    ? [
        {
          label: 'Remove from this playlist',
          icon: icon.remove,
          onSelect: playlist.onRemove,
        },
      ]
    : []
}

/**
 * An item's More menu: Add to playlist… and Open details; inside a playlist
 * Add to another playlist… and, for a removable entry, Remove from this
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
    ...removalItems(playlist),
    typeof open === 'string'
      ? { label: 'Open details', icon: icon.open, href: open }
      : { label: 'Open details', icon: icon.open, onSelect: open },
  ]
}

/**
 * Add to library in an item's More menu. It is disabled while the addition
 * runs; the menu's button shows how it is going.
 */
export function libraryAddMenuItem(addition: LibraryAddition): DetailMenuItem {
  return {
    label: 'Add to library',
    icon: icon.library,
    disabled: addition.disabled || addition.feedback?.phase === 'pending',
    onSelect: (button) => {
      if (addition.choose) addition.choose(button)
      // The menu's button and the item's own error report the failure.
      else addition.add().catch(() => undefined)
    },
  }
}

/**
 * The More menu of an item outside the library: Add to library, then Add to
 * playlist…, which adds the item to the library before adding it to the
 * chosen playlist.
 */
export function outsideItemMenuItems({
  addition,
  onAdd,
}: {
  addition: LibraryAddition
  onAdd: (anchor: HTMLElement) => void
}): DetailMenuItem[] {
  return [
    libraryAddMenuItem(addition),
    {
      label: 'Add to playlist…',
      icon: icon.add,
      disabled: addition.disabled,
      onSelect: onAdd,
    },
  ]
}

/** What the picker adds, chosen when it opens. */
type Picking = PlaylistPickerPlayback & {
  subject: PlaylistSubject
  prepare?: () => Promise<PlaylistSubject>
  playlistEntryKey?: string
  spotifyItemId?: string
}

/**
 * More actions for one item, after Play and Add to queue (or alone with
 * `place`, for an item that cannot be played). A library item's menu is
 * `itemMoreMenuItems`; with `addition`, the item is outside the library and
 * its menu is `outsideItemMenuItems`. Once added, the same button holds the
 * library item's menu. Add to playlist… replaces the menu with the picker,
 * opened from the same button, and the group stays shown while it is open.
 */
export function ItemMore({
  library,
  item,
  onNavigate,
  detailView,
  playlist,
  place,
  variant,
  addition,
  extraItems = [],
  onMenuOpenChange,
  playlistEntryKey,
  spotifyItemId,
  spotifyTrackId,
  similar,
}: Omit<PlaylistPickerPlayback, 'onMatchSpotifyTrack'> & {
  library: LibraryPlaylistLibrary
  /** The item's library ID; an item outside the library may have none. */
  item: { id?: string; title: string }
  onNavigate?: () => void
  detailView?: Record<string, string>
  playlist?: ItemMorePlaylist
  /** Adds an item outside the library; leave it out for a library item. */
  addition?: LibraryAddition
  extraItems?: readonly DetailMenuItem[]
  onMenuOpenChange?: (open: boolean) => void
  /** A playlist entry's key, through which its Spotify track is added. */
  playlistEntryKey?: string
  /**
   * The stored track a Spotify playlist receives in place of the item's
   * library ID, as the track playback stored the playing recording as.
   * Adding it there leaves it outside the library.
   */
  spotifyItemId?: string
  place?: 'tile' | 'row'
  variant?: 'ghost'
}) {
  const inspector = useDetailInspector()
  const matchRowOnSpotify = useRowSpotifyTrackMatch()
  const anchor = useRef<HTMLElement | null>(null)
  const [picking, setPicking] = useState<Picking | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [review, setReview] = useState<{
    albumId: string
    spotifyAlbumId: string
    container: Element
  }>()
  const view = detailView && new URLSearchParams(detailView)
  const { id, title } = item
  /**
   * Add to playlist…: library playlists, to which an item outside the library
   * is added first, and for a library track or album or a playlist entry the
   * Spotify playlists that accept it, which leave the library as it is. An
   * entry that cannot be added to the library is offered Spotify playlists
   * only.
   */
  function pick(button: HTMLElement) {
    anchor.current = button
    const spotify = {
      playlistEntryKey,
      spotifyItemId,
      spotifyTrackId,
      similar,
      onMatchSpotifyTrack: matchRowOnSpotify
        ? () => matchRowOnSpotify(button)
        : undefined,
    }
    if (addition) {
      const add = addition.add
      setPicking({
        subject: outsideItemSubject(library, title),
        prepare: async () => itemSubject(library, { id: await add(), title }),
        ...spotify,
      })
    } else if (id)
      setPicking({ subject: itemSubject(library, { id, title }), ...spotify })
    else if (playlistEntryKey)
      setPicking({ subject: outsideItemSubject(library, title), ...spotify })
  }
  const target = id && {
    kind: libraryDetailKinds[library],
    id,
    view: view?.toString(),
  }
  // List and player rows have no detail header to hold a recovery notice.
  function openAlbum(id: string) {
    onNavigate?.()
    inspector?.open({ kind: 'album', id })
  }
  function addAlbum(
    button: HTMLElement,
    albumId: string,
    add: () => Promise<string>,
  ) {
    void add().catch((error: unknown) => {
      const conflict = spotifyConflictAction(error)
      if (conflict?.action === 'review-spotify-release')
        setReview({
          albumId,
          spotifyAlbumId: conflict.spotifyAlbumId,
          container: button.closest('[popover]') ?? document.body,
        })
      else if (conflict?.action === 'open-chosen-album')
        openAlbum(conflict.targetId)
    })
  }
  const items = addition
    ? outsideItemMenuItems({
        addition:
          library === 'albums' && id && !addition.choose
            ? {
                ...addition,
                choose: (button) => addAlbum(button, id, addition.add),
              }
            : addition,
        onAdd: pick,
      })
    : target
      ? itemMoreMenuItems({
          playlist,
          onAdd: pick,
          open: inspector
            ? (button) => inspector.open(target, button)
            : detailPageHref(target, view),
        })
      : playlistEntryKey
        ? [{ label: 'Add to playlist…', icon: icon.add, onSelect: pick }]
        : []
  return (
    <>
      <RowMoreMenu
        title={
          playlist?.kind === 'imported' && playlist.reason
            ? `${title} · Not sent: ${playlist.reason}`
            : title
        }
        items={[
          ...items,
          ...(addition || !target ? removalItems(playlist) : []),
          ...extraItems,
        ]}
        place={place}
        expanded={pickerOpen}
        variant={variant}
        feedback={addition?.feedback}
        onOpenChange={onMenuOpenChange}
      />
      {/* Keep the Queue popover open, outside its fixed-size row buttons. */}
      {review &&
        review.albumId === id &&
        createPortal(
          <SpotifyReleaseReviewDialog
            albumId={review.albumId}
            spotifyAlbumId={review.spotifyAlbumId}
            onClose={() => setReview(undefined)}
            onSaved={({ target }) => {
              if (target) openAlbum(target.id)
            }}
          />,
          review.container,
        )}
      {picking && (
        <LibraryPlaylistPicker
          subject={picking.subject}
          prepare={picking.prepare}
          playlistEntryKey={picking.playlistEntryKey}
          spotifyItemId={picking.spotifyItemId}
          spotifyTrackId={
            spotifyTrackId === undefined
              ? picking.spotifyTrackId
              : spotifyTrackId
          }
          similar={picking.similar}
          onMatchSpotifyTrack={picking.onMatchSpotifyTrack}
          anchor={anchor}
          sheet
          showOnMount
          excludePlaylistId={playlist?.id}
          onOpenChange={(open) => {
            setPickerOpen(open)
            if (!open) setPicking(null)
          }}
        />
      )}
    </>
  )
}

/**
 * More for an item of a library list, as a play control's `more`. An album,
 * track or film outside the library, whose ID is then its catalog ID, has Add
 * to library and Add to playlist… (PL-28); other kinds outside the library
 * have none.
 */
export function libraryItemMore(
  library: LibraryPlaylistLibrary,
  item: { id: string; title: string; inLibrary?: boolean },
  playlist?: ItemMorePlaylist,
) {
  if (item.inLibrary !== false)
    return (
      <ItemMore
        library={library}
        item={{ id: item.id, title: item.title }}
        playlist={playlist}
      />
    )
  const kind = libraryDetailKinds[library]
  return kind === 'album' || kind === 'track' || kind === 'film' ? (
    <CatalogItemMore
      library={library}
      kind={kind}
      item={item}
      playlist={playlist}
    />
  ) : undefined
}
