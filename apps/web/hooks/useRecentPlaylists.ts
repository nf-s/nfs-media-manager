import { useQuery } from '@tanstack/react-query'
import {
  RecentPlaylistsSchema,
  type LibraryPlaylistLibrary,
} from '@repo/schemas/library-playlists'
import { useConfig } from '@/components/providers'
import { fetchApiData } from '@/utils/api'
import { libraryPlaylistsKey } from '@/utils/library-playlists'

export function useRecentPlaylists({
  library,
  scope,
  itemId,
  excludePlaylistId,
  enabled = true,
}: {
  library: LibraryPlaylistLibrary
  scope: 'library' | 'spotify' | 'both'
  itemId?: string
  excludePlaylistId?: string
  enabled?: boolean
}) {
  const { apiBaseUrl } = useConfig()
  const params = new URLSearchParams({ library, scope })
  if (itemId) params.set('itemId', itemId)
  if (excludePlaylistId) params.set('excludePlaylistId', excludePlaylistId)
  const recent = useQuery({
    queryKey: [...libraryPlaylistsKey, 'recent', params.toString()],
    enabled,
    // Re-read the shared order whenever a picker opens, including after a
    // background Spotify addition or an addition on a different device.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/library-playlists/recent?${params}`,
        RecentPlaylistsSchema,
        { signal },
      ),
  })
  return recent.data?.items ?? []
}
