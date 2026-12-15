'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  SimilarBranchResultSchema,
  type SimilarProvider,
} from '@repo/schemas/tidal'
import { useConfig } from '@/components/providers'
import { fetchApiData } from '@/utils/api'
import { similarHopsKey, similarPath } from '@/utils/tidal-similar'

/** A saved provider list can be followed without first creating a track. */
export function useExploreBranch(
  id: string,
  provider: SimilarProvider,
  key: string | undefined,
  from: string | undefined,
  fromTrack: string | undefined,
) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const params = new URLSearchParams({ key: key ?? '' })
  if (from) params.set('from', from)
  if (from && fromTrack) params.set('fromTrack', fromTrack)
  const path = `${similarPath('track', id)}/branch/${provider}?${params}`
  const queryKey = [
    ...similarHopsKey(id),
    'branch',
    provider,
    key,
    from,
    fromTrack,
  ]
  const list = useQuery({
    queryKey,
    enabled: Boolean(key),
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(apiBaseUrl, path, SimilarBranchResultSchema, { signal }),
  })
  const read = useMutation({
    mutationFn: () =>
      fetchApiData(apiBaseUrl, path, SimilarBranchResultSchema, {
        method: 'POST',
      }),
    retry: false,
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey, exact: true })
      client.setQueryData(queryKey, result)
      // A branch may also be one of the original seed's Two hops lists.
      await client.invalidateQueries({
        queryKey: similarHopsKey(id),
        exact: true,
      })
    },
  })
  return { key, provider, list, read }
}
