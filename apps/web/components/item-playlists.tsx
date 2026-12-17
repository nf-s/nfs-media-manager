'use client'

import { useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ListMusic } from 'lucide-react'
import type {
  LibraryPlaylistLibrary,
  LibraryPlaylistSummary,
} from '@repo/schemas/library-playlists'
import { Thumb } from '@repo/ui/components/ds/artwork'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, Skeleton, State } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { Button } from '@repo/ui/components/ui/button'
import type { DetailMenuItem } from './action-menu'
import { DetailLink } from './detail-link'
import { outsideItemMenuItems } from './item-more'
import {
  LibraryPlaylistPicker,
  type PlaylistPickerPlayback,
} from './library-playlist-picker'
import { useConfig } from './providers'
import { PlaylistHierarchy } from './playlist-folders'
import { ReadButton } from './read-button'
import type { LibraryAddition } from '@/hooks/use-library-addition'
import {
  fetchLibraryPlaylistMemberships,
  itemSubject,
  libraryItemCount,
  libraryPlaylistMembershipsKey,
  outsideItemSubject,
  type PlaylistSubject,
} from '@/utils/library-playlists'

type Item = { id: string; title: string }

/** What the menu's picker adds, chosen when it opens. */
type MenuPicking = PlaylistPickerPlayback & {
  subject: PlaylistSubject
  prepare?: () => Promise<PlaylistSubject>
  spotifyItemId?: string
}

/**
 * PL-25: Add to playlist for one item's details: the header button (the
 * playlist icon, then a chevron) and **Add to playlist…** for its More menu,
 * each opening the picker on the button that chose it. The picker lists
 * library playlists and, for a track or album, the Spotify playlists that
 * accept it. For an item outside the library pass its `addition`:
 * `menuItems` are then Add to Library and Add to playlist…, whose library
 * playlists add the item to the library first and whose Spotify playlists
 * leave it outside. The header button (`action`) opens the same picker, so
 * show it for a library item, one with an `addition`, or while it is `open`,
 * since an addition ends before the details read the item as listed. Pass
 * the addition's saved ID as `item.id`. Render `menuPicker` beside the More
 * menu whenever `menuItems` are offered. For a track, `playback` is the
 * recording its Play uses, which its Spotify playlist additions send.
 */
export function useItemAddToPlaylist(
  library: LibraryPlaylistLibrary,
  item: Item,
  addition?: LibraryAddition,
  playback: PlaylistPickerPlayback = {},
) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const menuAnchor = useRef<HTMLElement | null>(null)
  // What the header's picker adds, kept from when it opened, so an item
  // saved to the library meanwhile keeps the choice it was made for.
  const [opened, setOpened] = useState<MenuPicking | null>(null)
  const [fromMenu, setFromMenu] = useState<MenuPicking | null>(null)
  const picking: MenuPicking = addition
    ? {
        subject: outsideItemSubject(library, item.title),
        prepare: async () =>
          itemSubject(library, { id: await addition.add(), title: item.title }),
        spotifyItemId: item.id,
        ...playback,
      }
    : { subject: itemSubject(library, item), ...playback }
  const pick = (anchor: HTMLElement) => {
    menuAnchor.current = anchor
    setFromMenu(picking)
  }
  const menuItem: DetailMenuItem = {
    label: 'Add to playlist…',
    icon: <ListMusic className="ds-i" data-size="sm" aria-hidden />,
    onSelect: pick,
  }
  const menuItems = addition
    ? outsideItemMenuItems({ addition, onAdd: pick })
    : [menuItem]
  const action = (
    <>
      <Button
        ref={button}
        size="md"
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={Boolean(opened)}
        aria-controls={id}
      >
        <ListMusic className="ds-i" data-size="sm" aria-hidden />
        Add to playlist
        <ChevronDown className="ds-i" data-size="sm" aria-hidden />
      </Button>
      <LibraryPlaylistPicker
        id={id}
        subject={(opened ?? picking).subject}
        prepare={(opened ?? picking).prepare}
        spotifyItemId={(opened ?? picking).spotifyItemId}
        spotifyTrackId={(opened ?? picking).spotifyTrackId}
        similar={(opened ?? picking).similar}
        onMatchSpotifyTrack={(opened ?? picking).onMatchSpotifyTrack}
        anchor={button}
        onOpenChange={(next) => setOpened(next ? picking : null)}
      />
    </>
  )
  // Rendered by the header whatever it shows, so the menu's picker opens for
  // an item outside the library too.
  const menuPicker = (
    <>
      {fromMenu && (
        <LibraryPlaylistPicker
          subject={fromMenu.subject}
          prepare={fromMenu.prepare}
          spotifyItemId={fromMenu.spotifyItemId}
          spotifyTrackId={fromMenu.spotifyTrackId}
          similar={fromMenu.similar}
          onMatchSpotifyTrack={fromMenu.onMatchSpotifyTrack}
          anchor={menuAnchor}
          sheet
          showOnMount
          onOpenChange={(next) => {
            if (!next) setFromMenu(null)
          }}
        />
      )}
    </>
  )
  return { action, open: Boolean(opened), menuItems, menuPicker }
}

/** PL-16: the library playlists that hold an item. */
export function useLibraryPlaylistMemberships(
  library: LibraryPlaylistLibrary,
  itemId: string,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: libraryPlaylistMembershipsKey(library, itemId),
    queryFn: ({ signal }) =>
      fetchLibraryPlaylistMemberships(apiBaseUrl, library, itemId, signal),
  })
}

/** "Library · 18 tracks" under a playlist that holds an item. */
export function membershipLine(playlist: LibraryPlaylistSummary) {
  return `Library · ${libraryItemCount(playlist.library, playlist.entryCount ?? 0)}`
}

/** One row per playlist: its name, which opens it, and "Library · 18 tracks". */
export function LibraryPlaylistMembershipRows({
  playlists,
}: {
  playlists: readonly LibraryPlaylistSummary[]
}) {
  const library = playlists[0]?.library
  if (!library) return null
  return (
    <PlaylistHierarchy
      library={library}
      entries={playlists.map((playlist) => ({
        playlist,
        playlistId: playlist.id,
        origin: 'library',
      }))}
      renderItem={({ playlist }) => (
        <ListRow
          thumb={
            <Thumb size={40}>
              <ListMusic className="ds-i" aria-hidden="true" />
            </Thumb>
          }
          title={
            <RowTitle>
              <DetailLink kind="library-playlist" id={playlist.id}>
                {playlist.name}
              </DetailLink>
            </RowTitle>
          }
          by={membershipLine(playlist)}
        />
      )}
    />
  )
}

/** A failed read of the playlists that hold an item, with Retry. */
export function MembershipsError({ retry }: { retry: () => Promise<unknown> }) {
  return (
    <Notice
      tone="danger"
      action={
        <ReadButton size="xs" read={retry}>
          Retry
        </ReadButton>
      }
    >
      Could not load playlists.
    </Notice>
  )
}

/**
 * The Playlists section of details that list no imported playlists: the
 * library playlists that hold the item, or "In no playlist".
 */
export function ItemPlaylistsSection({
  library,
  itemId,
}: {
  library: LibraryPlaylistLibrary
  itemId: string
}) {
  const memberships = useLibraryPlaylistMemberships(library, itemId)
  const playlists = memberships.data ?? []
  return (
    <Section title="Playlists">
      {memberships.isPending && <Skeleton />}
      {memberships.isError && (
        <MembershipsError retry={() => memberships.refetch()} />
      )}
      {memberships.isSuccess &&
        (playlists.length ? (
          <List compact>
            <LibraryPlaylistMembershipRows playlists={playlists} />
          </List>
        ) : (
          <State size="sm" title="In no playlist" />
        ))}
    </Section>
  )
}
