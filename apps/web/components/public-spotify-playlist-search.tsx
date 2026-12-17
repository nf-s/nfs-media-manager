'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useId, useState, useDeferredValue } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { PlaylistSummary } from '@repo/schemas/tracks'
import { ArrowDown, ArrowUp } from 'lucide-react'
import {
  OpenPublicSpotifyPlaylistInputSchema,
  OpenPublicSpotifyPlaylistUrlInputSchema,
  parsePublicSpotifyPlaylistInput,
  PublicSpotifyPlaylistAddressSchema,
  PublicSpotifyPlaylistSearchInputSchema,
  PublicSpotifyPlaylistSearchProviderSchema,
  PublicSpotifyPlaylistSearchSchema,
} from '@repo/schemas/public-spotify-playlists'
import {
  DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER,
  SpotifyListingProviderSchema,
} from '@repo/schemas/soundcharts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { SortPicker, type SortOption } from '@repo/ui/components/ds/sort-picker'
import {
  PageHead,
  Select,
  Toolbar,
  ToolbarCount,
  ToolbarEnd,
} from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import { scopedHref } from '@/utils/media-scope'
import { DetailLink } from './detail-link'
import { errorMessage } from './lastfm-sync'
import { MediaThumb } from './media-artwork'
import { useLibraryView } from './media-scope'
import { useConfig } from './providers'
import { Section } from '@repo/ui/components/ds/facts'
import { useImportedPlaylistMatches } from './playlist-addition-controls'
import { PlaylistHierarchy } from './playlist-folders'
import { ImportedPlaylistLocation } from './playlist-folder-actions'
import { ReadButton } from './read-button'

type SearchInput = ReturnType<
  typeof PublicSpotifyPlaylistSearchInputSchema.parse
>
type SearchPage = ReturnType<typeof PublicSpotifyPlaylistSearchSchema.parse>
type SearchHit = SearchPage['playlists'][number] & { jobId: string }
type SearchResults = {
  provider: SearchInput['provider']
  query: string
  jobId: string
  nextOffset: number | null
  playlists: Map<string, SearchHit>
}
type OpenInput =
  | ReturnType<typeof OpenPublicSpotifyPlaylistInputSchema.parse>
  | ReturnType<typeof OpenPublicSpotifyPlaylistUrlInputSchema.parse>
type SortField = 'subscriberCount' | 'relevance'

const providers: readonly SearchInput['provider'][] = [
  ...SpotifyListingProviderSchema.options,
  'soundcharts',
]
const sortOptions: SortOption<SortField>[] = [
  { key: 'subscriberCount', label: 'Subscribers' },
  { key: 'relevance', label: 'Relevance' },
]

function compareSubscribers(a: SearchHit, b: SearchHit, ascending: boolean) {
  if (a.subscriberCount == null) return b.subscriberCount == null ? 0 : 1
  if (b.subscriberCount == null) return -1
  return ascending
    ? a.subscriberCount - b.subscriberCount
    : b.subscriberCount - a.subscriberCount
}

export default function PublicSpotifyPlaylistSearch() {
  const { apiBaseUrl } = useConfig()
  const router = useRouter()
  const view = useLibraryView()
  const nameId = useId()
  const providerId = useId()
  const inputErrorId = useId()
  const [query, setQuery] = useState('')
  const [provider, setProvider] = useState<SearchInput['provider']>(
    DEFAULT_PUBLIC_SPOTIFY_PLAYLIST_PROVIDER,
  )
  const [results, setResults] = useState<SearchResults | null>(null)
  const [sortField, setSortField] = useState<SortField>('subscriberCount')
  const [ascending, setAscending] = useState(false)

  const search = useMutation({
    retry: false,
    mutationFn: (input: SearchInput) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/public-playlists/search',
        PublicSpotifyPlaylistSearchSchema,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
    onSuccess: (page, input) => {
      setResults((previous) => {
        const playlists = new Map(
          input.offset ? previous?.playlists : undefined,
        )
        for (const playlist of page.playlists) {
          const prior = playlists.get(playlist.spotifyPlaylistId)
          if (
            !prior ||
            (prior.subscriberCount == null && playlist.subscriberCount != null)
          ) {
            playlists.set(playlist.spotifyPlaylistId, {
              ...playlist,
              jobId: page.jobId,
            })
          }
        }
        return {
          provider: page.provider,
          query: input.query,
          jobId: page.jobId,
          nextOffset:
            page.nextOffset != null && page.nextOffset > (input.offset ?? 0)
              ? page.nextOffset
              : null,
          playlists,
        }
      })
    },
  })
  const open = useMutation({
    mutationFn: (input: OpenInput) =>
      fetchApiData(
        apiBaseUrl,
        'url' in input
          ? '/api/v1/spotify/public-playlists/open-url'
          : '/api/v1/spotify/public-playlists/open',
        PublicSpotifyPlaylistAddressSchema,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
    onSuccess: ({ playlistId }) => {
      router.push(
        scopedHref(`/playlists/public/${encodeURIComponent(playlistId)}`, view),
      )
    },
  })
  const parsed = parsePublicSpotifyPlaylistInput(query)
  const input =
    parsed.kind === 'query'
      ? PublicSpotifyPlaylistSearchInputSchema.safeParse({
          provider,
          query: parsed.query,
        }).data
      : undefined
  const urlInput =
    parsed.kind === 'url'
      ? OpenPublicSpotifyPlaylistUrlInputSchema.safeParse({
          provider,
          url: query,
        }).data
      : undefined
  const inputError =
    (query.trim() && parsed.kind === 'invalid') ||
    (parsed.kind === 'url' && !urlInput)
      ? 'Enter a valid Spotify playlist link.'
      : parsed.kind === 'query' && parsed.query.length > 200
        ? 'Enter a playlist name of up to 200 characters.'
        : null
  const playlists = results ? [...results.playlists.values()] : []
  if (sortField === 'subscriberCount') {
    playlists.sort((a, b) => compareSubscribers(a, b, ascending))
  }
  const busy = search.isPending || open.isPending
  const retrying =
    search.isError &&
    !search.variables?.offset &&
    search.variables?.provider === input?.provider &&
    search.variables?.query === input?.query
  const directionLabel = ascending ? 'Sort descending' : 'Sort ascending'
  const DirectionIcon = ascending ? ArrowUp : ArrowDown
  const moreInput = results?.nextOffset != null && {
    provider: results.provider,
    query: results.query,
    offset: results.nextOffset,
  }

  return (
    <section className="sec-page">
      <PageHead
        title="Find public Spotify playlists"
        note="Each search page uses one provider credit."
        actions={
          <Button asChild>
            <Link href={scopedHref('/playlists', view)}>Playlists</Link>
          </Button>
        }
      />
      <div className="sec-scroll sec-pad sec-stack">
        <form
          className="sec-form-row"
          onSubmit={(event) => {
            event.preventDefault()
            if (busy) return
            if (urlInput) {
              search.reset()
              open.mutate(urlInput)
              return
            }
            if (!input) return
            open.reset()
            setResults(null)
            search.mutate(input)
          }}
        >
          <div className="ds-field">
            <Label htmlFor={nameId}>Playlist name or Spotify URL</Label>
            <Input
              id={nameId}
              type="search"
              controlSize="md"
              value={query}
              aria-invalid={Boolean(inputError) || undefined}
              aria-describedby={inputError ? inputErrorId : undefined}
              disabled={busy}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="ds-field">
            <Label htmlFor={providerId}>Search provider</Label>
            <Select
              id={providerId}
              controlSize="md"
              value={provider}
              disabled={busy}
              onChange={(event) => {
                const selected =
                  PublicSpotifyPlaylistSearchProviderSchema.safeParse(
                    event.target.value,
                  ).data
                if (selected && selected !== provider) {
                  setProvider(selected)
                  setResults(null)
                  search.reset()
                  open.reset()
                }
              }}
            >
              {providers.map((option) => (
                <option key={option} value={option}>
                  {providerLabel(option)}
                </option>
              ))}
            </Select>
          </div>
          <Button
            type="submit"
            size="md"
            variant="primary"
            disabled={busy || (!input && !urlInput)}
          >
            {parsed.kind === 'url'
              ? 'Open playlist'
              : retrying
                ? 'Retry search'
                : 'Search'}
          </Button>
        </form>
        {inputError && (
          <p className="ds-help" id={inputErrorId}>
            {inputError}
          </p>
        )}
        {search.isPending && (
          <Notice>
            Searching with {providerLabel(search.variables.provider)}…
          </Notice>
        )}
        {search.isError && search.variables && (
          <Notice tone="danger">
            {errorMessage(
              search.error,
              `Could not search with ${providerLabel(search.variables.provider)}.`,
            )}
          </Notice>
        )}
        {open.isError && (
          <Notice tone="danger">
            {errorMessage(open.error, 'Could not open the playlist.')}
          </Notice>
        )}
        {open.isPending && <Notice>Opening playlist…</Notice>}
        {results && (
          <div>
            <Toolbar>
              {playlists.length > 0 && (
                <>
                  <SortPicker
                    value={sortField}
                    options={sortOptions}
                    onChange={setSortField}
                  />
                  {sortField === 'subscriberCount' && (
                    <Button
                      type="button"
                      icon
                      aria-label={directionLabel}
                      title={directionLabel}
                      onClick={() => setAscending((current) => !current)}
                    >
                      <DirectionIcon
                        className="ds-i"
                        data-size="sm"
                        aria-hidden
                      />
                    </Button>
                  )}
                </>
              )}
              <ToolbarCount>
                {formatItemCount(playlists.length, {
                  one: 'playlist',
                  other: 'playlists',
                })}{' '}
                via {providerLabel(results.provider)}
              </ToolbarCount>
              <ToolbarEnd>
                <DetailLink kind="job" id={results.jobId}>
                  Search evidence
                </DetailLink>
              </ToolbarEnd>
            </Toolbar>
            {moreInput && (
              <p className="ds-help">
                {sortField === 'subscriberCount' && playlists.length > 0
                  ? 'Subscriber sorting covers loaded results. More playlists may be available.'
                  : 'More playlists may be available.'}
              </p>
            )}
            {playlists.length ? (
              <List compact>
                {playlists.map((playlist) => (
                  <ListRow
                    key={playlist.spotifyPlaylistId}
                    thumb={
                      <MediaThumb kind="playlist" src={playlist.artworkUrl} />
                    }
                    title={
                      <RowTitle>
                        <span title={playlist.name}>{playlist.name}</span>
                      </RowTitle>
                    }
                    by={
                      playlist.subscriberCount != null && (
                        <DetailLink kind="job" id={playlist.jobId}>
                          {formatItemCount(playlist.subscriberCount, {
                            one: 'subscriber',
                            other: 'subscribers',
                          })}
                        </DetailLink>
                      )
                    }
                    action={
                      <Button
                        type="button"
                        variant="ghost"
                        aria-label={`Open ${playlist.name}`}
                        disabled={busy}
                        onClick={() =>
                          open.mutate({
                            jobId: playlist.jobId,
                            spotifyPlaylistId: playlist.spotifyPlaylistId,
                          })
                        }
                      >
                        Open
                      </Button>
                    }
                  />
                ))}
              </List>
            ) : (
              <State
                title={
                  results.nextOffset === null
                    ? 'No playlists found'
                    : 'No Spotify playlists loaded'
                }
                size="sm"
              />
            )}
            {moreInput && (
              <Button
                type="button"
                variant="link"
                disabled={busy}
                onClick={() => {
                  open.reset()
                  search.mutate(moreInput)
                }}
              >
                {search.isError ? 'Retry load more' : 'Load more'}
              </Button>
            )}
          </div>
        )}
        {parsed.kind === 'query' && <AlreadyImported query={parsed.query} />}
      </div>
    </section>
  )
}

function AlreadyImported({ query }: { query: string }) {
  const library = useLibraryView() === 'album' ? 'albums' : 'tracks'
  const name = useDeferredValue(query.trim().slice(0, 200))
  const read = useImportedPlaylistMatches({ library, name })
  const entries: {
    playlist: PlaylistSummary
    origin: 'imported'
    playlistId: string
  }[] =
    read.data?.pages.flatMap((page) =>
      page.items.map((playlist) => ({
        playlist,
        origin: 'imported',
        playlistId: playlist.id,
      })),
    ) ?? []
  if (!entries.length && !read.isError) return null
  return (
    <Section title="Already imported" flush>
      {read.isError && (
        <Notice
          tone="danger"
          action={<ReadButton read={() => read.refetch()}>Retry</ReadButton>}
        >
          Could not load imported playlists.
        </Notice>
      )}
      <List compact>
        <PlaylistHierarchy
          library={library}
          entries={entries}
          search={name}
          renderItem={({ playlist }) => (
            <ListRow
              thumb={<MediaThumb kind="playlist" src={playlist.artworkUrl} />}
              title={
                <RowTitle>
                  <DetailLink kind="playlist" id={playlist.id}>
                    {playlist.name}
                  </DetailLink>
                </RowTitle>
              }
              action={<ImportedPlaylistLocation playlist={playlist} />}
            />
          )}
        />
      </List>
      {read.hasNextPage && (
        <ReadButton read={() => read.fetchNextPage()}>
          Show more imported playlists
        </ReadButton>
      )}
    </Section>
  )
}
