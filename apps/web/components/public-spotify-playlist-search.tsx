'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useId, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import {
  OpenPublicSpotifyPlaylistInputSchema,
  PublicSpotifyPlaylistAddressSchema,
  PublicSpotifyPlaylistSearchInputSchema,
  PublicSpotifyPlaylistSearchSchema,
} from '@repo/schemas/public-spotify-playlists'
import { SpotifyListingProviderSchema } from '@repo/schemas/soundcharts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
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

type SearchInput = ReturnType<
  typeof PublicSpotifyPlaylistSearchInputSchema.parse
>
type OpenInput = ReturnType<typeof OpenPublicSpotifyPlaylistInputSchema.parse>

export default function PublicSpotifyPlaylistSearch() {
  const { apiBaseUrl } = useConfig()
  const router = useRouter()
  const view = useLibraryView()
  const nameId = useId()
  const providerId = useId()
  const [query, setQuery] = useState('')
  const [provider, setProvider] =
    useState<SearchInput['provider']>('social-fetch')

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
  })
  const open = useMutation({
    mutationFn: (input: OpenInput) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/spotify/public-playlists/open',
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
  const input = PublicSpotifyPlaylistSearchInputSchema.safeParse({
    provider,
    query,
  }).data
  const results = search.data
  const busy = search.isPending || open.isPending
  const retrying =
    search.isError &&
    search.variables?.provider === input?.provider &&
    search.variables?.query === input?.query

  return (
    <section className="sec-page">
      <PageHead
        title="Find public Spotify playlists"
        note="Each search uses one provider credit."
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
            if (busy || !input) return
            open.reset()
            search.mutate(input)
          }}
        >
          <div className="ds-field">
            <Label htmlFor={nameId}>Playlist name</Label>
            <Input
              id={nameId}
              type="search"
              controlSize="md"
              value={query}
              maxLength={200}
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
                const selected = SpotifyListingProviderSchema.safeParse(
                  event.target.value,
                ).data
                if (selected) setProvider(selected)
              }}
            >
              {SpotifyListingProviderSchema.options.map((option) => (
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
            disabled={busy || !input}
          >
            {retrying ? 'Retry search' : 'Search'}
          </Button>
        </form>
        {search.isPending && (
          <Notice>Searching with {providerLabel(provider)}…</Notice>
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
              <ToolbarCount>
                {formatItemCount(results.playlists.length, {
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
            {results.playlists.length ? (
              <List compact>
                {results.playlists.map((playlist) => (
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
                    action={
                      <Button
                        type="button"
                        variant="ghost"
                        aria-label={`Open ${playlist.name}`}
                        disabled={busy}
                        onClick={() =>
                          open.mutate({
                            jobId: results.jobId,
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
              <State title="No playlists found" size="sm" />
            )}
          </div>
        )}
      </div>
    </section>
  )
}
