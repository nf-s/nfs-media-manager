'use client'

import Link from 'next/link'
import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  ProviderSearchResponse,
  ProviderSearchResult,
} from '@repo/schemas/provider-search'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { BrowseActions } from '@repo/ui/components/ds/play'
import { ToolbarToggle } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount, formatUntil } from '@repo/ui/lib/format'
import { usePhoneWidth } from '@/hooks/useGridDensity'
import { allArtistsNamedHref, browseSearchHref } from '@/utils/browse-items'
import { spotifyTrackSearchUrl } from '@/utils/track-links'
import {
  existingLibraryAddition,
  saveLibraryAddition,
  useLibraryAddition,
} from '@/hooks/use-library-addition'
import {
  addManualMediaItem,
  invalidateManualMediaAddition,
  rememberManualMediaAddition,
} from '@/utils/manual-media-add'
import type { PlayableItem } from '@/utils/playback'
import { providerHref } from '@/utils/provider-overview'
import { providerLogoUrl } from '@/utils/provider-logos'
import {
  providerResultParts,
  providerSearchPreview,
  type PlayableSearchProviderEntry,
  type ProviderSearchView,
  type SpotifySearchReference,
} from '@/utils/resource-search'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { RetryButton, RowSkeleton } from './browse-items'
import { ItemMore } from './item-more'
import { MediaThumb } from './media-artwork'
import { LibraryTrackPlayButton } from './play-controls'
import { useAnnounceLibraryAddition, useConfig } from './providers'
import { ServiceAnchor } from './service-icon-links'
import { SpotifyPlayButton } from './similar-items'
import { SpotifySearchDetailLink } from './spotify-search-detail-link'

type Result<Kind extends ProviderSearchResult['kind']> = Extract<
  ProviderSearchResult,
  { kind: Kind }
>

/** The provider's mark, beside its name on the toggle, the offer and the section. */
export function ProviderSearchMark({
  provider,
}: {
  provider: PlayableSearchProviderEntry
}) {
  return (
    <ProviderMark
      name={provider.name}
      src={providerLogoUrl(provider.id)}
      size="sm"
      hidden
    />
  )
}

/**
 * Searches the provider as well: the toolbar's toggle, and the offer when the
 * library has no results.
 */
export function ProviderSearchToggle({
  provider,
  pressed,
  onPressedChange,
}: {
  provider: PlayableSearchProviderEntry
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
}) {
  return (
    <ToolbarToggle
      icon={<ProviderSearchMark provider={provider} />}
      aria-label={`Search ${provider.name}`}
      title={`Search ${provider.name} as well · plays on your ${provider.name} devices`}
      pressed={pressed}
      onPressedChange={onPressedChange}
    >
      {provider.name}
    </ToolbarToggle>
  )
}

/** A Spotify album as the player plays it, as Similar albums builds one. */
function spotifyAlbumItem(album: Result<'album'>): PlayableItem {
  return {
    kind: 'album',
    uri: `spotify:album:${album.id}`,
    title: album.title,
    artist: album.artists.join(', '),
    albumId: null,
    albumTitle: album.title,
    artworkUrl: album.artworkUrl,
    trackCount: album.trackCount,
    credits: album.artists.map((name) => ({ id: null, name })),
  }
}

/**
 * More for an album or track by its Spotify ID: Add to Library and Add to
 * playlist…, which adds it to the library first. Once added, the item is a
 * library item: it leaves the provider's section and joins the library
 * groups.
 */
function ProviderResultMore({
  kind,
  id,
  title,
}: {
  kind: 'album' | 'track'
  id: string
  title: string
}) {
  const client = useQueryClient()
  const { apiBaseUrl } = useConfig()
  const announce = useAnnounceLibraryAddition()
  const target = { kind, externalId: id }
  const receipt = useLibraryAddition(target, false)
  const add = useMutation({
    mutationKey: ['provider-search-add', kind, id],
    retry: false,
    mutationFn: () =>
      saveLibraryAddition(client, target, () =>
        addManualMediaItem(apiBaseUrl, kind, {
          externalId: id,
          mediaItemId: null,
        }),
      ),
    onSuccess: async (mediaItemId) => {
      rememberManualMediaAddition(client, kind, id, mediaItemId)
      announce(kind, title)
      await Promise.all([
        invalidateManualMediaAddition(client, kind),
        client.invalidateQueries({ queryKey: ['resource-search'] }),
        client.invalidateQueries({ queryKey: ['provider-search'] }),
      ])
    },
  })
  const savedId = receipt?.committedId
  return (
    <ItemMore
      library={kind === 'album' ? 'albums' : 'tracks'}
      item={{ id: savedId, title }}
      addition={
        savedId
          ? undefined
          : {
              add: () =>
                existingLibraryAddition(client, target) ?? add.mutateAsync(),
              feedback: receipt?.feedback,
            }
      }
    />
  )
}

/**
 * The controls the app has for the kind: Play, Add to queue, the provider
 * link and Add for albums and tracks; the link alone for artists and
 * playlists, which the app cannot play, queue or add by their ID.
 */
function ProviderResultControls({
  result,
  provider,
}: {
  result: ProviderSearchResult
  provider: PlayableSearchProviderEntry
}) {
  const link = (
    <ServiceAnchor
      link={{ provider: provider.id, label: provider.name, url: result.url }}
      itemTitle={result.title}
      compact
    />
  )
  switch (result.kind) {
    case 'album':
      return (
        <SpotifyPlayButton
          item={spotifyAlbumItem(result)}
          place="row"
          more={
            <ProviderResultMore
              kind="album"
              id={result.id}
              title={result.title}
            />
          }
          afterQueue={link}
        />
      )
    case 'track':
      return (
        <LibraryTrackPlayButton
          track={{
            title: result.title,
            artists: result.artists,
            album: null,
            albumName: result.albumName,
            artworkUrl: result.artworkUrl,
            spotifyTrackId: result.id,
            spotifyAlbumId: result.albumId,
          }}
          more={
            <ProviderResultMore
              kind="track"
              id={result.id}
              title={result.title}
            />
          }
          afterQueue={link}
        />
      )
    default:
      return <BrowseActions place="row">{link}</BrowseActions>
  }
}

function SearchReferenceLink({
  reference: { kind, name, spotifyId },
  snapshotId,
  children,
  ...props
}: {
  reference: SpotifySearchReference
  snapshotId?: string
  children: ReactNode
  className?: string
  title?: string
  'aria-label'?: string
  tabIndex?: number
}) {
  if (spotifyId && snapshotId)
    return (
      <SpotifySearchDetailLink
        kind={kind}
        spotifyId={spotifyId}
        snapshotId={snapshotId}
        workspaceLabel={name}
        {...props}
      >
        {children}
      </SpotifySearchDetailLink>
    )
  const href =
    kind === 'artist'
      ? allArtistsNamedHref(name)
      : browseSearchHref('/albums?libraryScope=all', { q: name })
  return (
    <Link
      {...workspaceTabLinkProps(href, name)}
      href={href}
      prefetch={false}
      {...props}
    >
      {children}
    </Link>
  )
}

function ProviderRowLink({
  result,
  snapshotId,
  thumbnail,
  className,
}: {
  result: ProviderSearchResult
  snapshotId?: string
  thumbnail?: boolean
  className?: string
}) {
  const local = result.kind === 'album' || result.kind === 'artist'
  const content = thumbnail ? (
    <MediaThumb kind={result.kind} src={result.artworkUrl} />
  ) : (
    result.title
  )
  const props = {
    className: thumbnail ? 'bi-thumb-link' : className,
    tabIndex: thumbnail ? -1 : undefined,
    title: thumbnail ? undefined : result.title,
    'aria-label': thumbnail
      ? local
        ? `Open ${result.title}`
        : `Open ${result.title} on Spotify (opens in a new tab)`
      : undefined,
  }
  if (local)
    return (
      <SearchReferenceLink
        reference={{
          kind: result.kind,
          name: result.title,
          spotifyId: result.id,
        }}
        snapshotId={snapshotId}
        {...props}
      >
        {content}
      </SearchReferenceLink>
    )
  return (
    <a href={result.url} target="_blank" rel="noopener noreferrer" {...props}>
      {content}
    </a>
  )
}

function ProviderResultRow({
  result: original,
  provider,
  snapshotId,
  id,
  selected,
}: {
  result: ProviderSearchResult
  provider: PlayableSearchProviderEntry
  snapshotId?: string
  id: string
  selected: boolean
}) {
  const result =
    provider.id === 'spotify' && original.kind === 'track'
      ? { ...original, url: spotifyTrackSearchUrl(original) }
      : original
  return (
    <ListRow
      id={id}
      selected={selected}
      thumb={
        <ProviderRowLink result={result} snapshotId={snapshotId} thumbnail />
      }
      title={
        <RowTitle>
          <ProviderRowLink result={result} snapshotId={snapshotId} />
        </RowTitle>
      }
      by={providerResultParts(result).map((part, index) =>
        typeof part === 'string' ? (
          part
        ) : (
          <SearchReferenceLink
            key={`${part.kind}:${part.spotifyId ?? part.name}:${index}`}
            reference={part}
            snapshotId={snapshotId}
          >
            {part.name}
          </SearchReferenceLink>
        ),
      )}
      play={
        <span className="ds-actions">
          <ProviderResultControls result={result} provider={provider} />
        </span>
      }
    />
  )
}

/** Why a provider answered without results, with where to fix it or Retry. */
function ProviderStatusNotice({
  provider,
  response,
  onRetry,
}: {
  provider: PlayableSearchProviderEntry
  response: ProviderSearchResponse
  onRetry: () => Promise<unknown>
}) {
  const open = (
    <Button size="xs" variant="link" asChild>
      <Link href={providerHref(provider.id, 'settings')}>Open Providers</Link>
    </Button>
  )
  switch (response.status) {
    case 'not-connected':
      return (
        <Notice action={open}>{`${provider.name} is not connected.`}</Notice>
      )
    case 'market-required':
      return (
        <Notice action={open}>
          {`Set a ${provider.name} market in Providers to search.`}
        </Notice>
      )
    case 'cooldown':
      return (
        <Notice action={<RetryButton onClick={onRetry} />}>
          {response.retryAt
            ? `${provider.name} requests are paused until ${formatUntil(response.retryAt)}.`
            : `${provider.name} requests are paused. Try again shortly.`}
        </Notice>
      )
    case 'ok':
      return null
  }
}

const statusNotes = {
  'not-connected': 'Not connected',
  'market-required': 'Market needed',
  cooldown: 'Paused',
}

function sectionNote({ short, busy, failed, response }: ProviderSearchView) {
  if (short) return 'Type two letters or more'
  if (busy) return 'Searching…'
  if (failed || !response) return undefined
  if (response.status !== 'ok') return statusNotes[response.status]
  return response.results.length
    ? formatCount(response.results.length)
    : 'No results'
}

/**
 * A provider's matches that the library results do not cover, under every
 * library group. Its head stays in place; the note says the count,
 * Searching…, or why it cannot search. `firstIndex` continues the page's
 * row numbering, so the arrow keys move on from the library rows.
 */
export function ProviderSearchSection({
  view,
  firstIndex,
  highlighted,
  rowId,
  onToggle,
  onRetry,
}: {
  view: ProviderSearchView
  firstIndex: number
  highlighted: number
  rowId: (index: number) => string
  onToggle: (open: boolean) => void
  onRetry: () => Promise<unknown>
}) {
  const { provider, short, response, busy, failed, expanded, rows } = view
  // List rows as Browse draws them: compact on phones.
  const phone = usePhoneWidth()
  const total = response?.status === 'ok' ? response.results.length : 0
  let body = null
  if (failed)
    body = (
      <State
        title={`Could not search ${provider.name}`}
        error
        size="sm"
        action={<RetryButton onClick={onRetry} />}
      />
    )
  else if (!short && !response)
    body = (
      <List compact={phone} aria-hidden="true">
        {Array.from({ length: 3 }, (_, index) => (
          <RowSkeleton key={index} />
        ))}
      </List>
    )
  else if (response && response.status !== 'ok')
    body = (
      <ProviderStatusNotice
        provider={provider}
        response={response}
        onRetry={onRetry}
      />
    )
  else if (rows.length)
    body = (
      <List compact={phone}>
        {rows.map((result, index) => {
          const position = firstIndex + index
          return (
            <ProviderResultRow
              key={`${result.kind}:${result.id}`}
              result={result}
              provider={provider}
              snapshotId={response?.snapshotId}
              id={rowId(position)}
              selected={position === highlighted}
            />
          )
        })}
      </List>
    )
  return (
    <Section
      flush
      title={provider.name}
      mark={<ProviderSearchMark provider={provider} />}
      note={sectionNote(view)}
      busy={busy}
      aside={
        !failed && total > providerSearchPreview ? (
          <Button
            type="button"
            variant="link"
            size="xs"
            aria-expanded={expanded}
            onClick={() => onToggle(!expanded)}
          >
            {expanded ? 'Show fewer' : `Show all ${formatCount(total)}`}
          </Button>
        ) : undefined
      }
    >
      {body}
    </Section>
  )
}
