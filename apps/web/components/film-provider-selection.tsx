'use client'

import { useState } from 'react'
import { queryOptions, useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import {
  ProviderSummarySchema,
  type ProviderSummary,
} from '@repo/schemas/provider'
import { useConfig } from './providers'
import { fetchApiData } from '@/utils/api'
import type { MediaScope } from '@/utils/media-scope'

export function mediaProvidersOptions(apiBaseUrl: string) {
  return queryOptions({
    queryKey: ['providers'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/providers',
        z.array(ProviderSummarySchema),
        { signal },
      ),
  })
}

export function useMediaProviders(
  mediaType: MediaScope = 'film',
  {
    autoSelect = true,
    firstTaskProviderId,
  }: { autoSelect?: boolean; firstTaskProviderId?: string } = {},
) {
  const { apiBaseUrl } = useConfig()
  const [selection, setSelected] = useState<string[] | null>(
    autoSelect ? null : [],
  )
  const query = useQuery(mediaProvidersOptions(apiBaseUrl))
  const taskProvider = query.data?.find(
    (provider) =>
      provider.id === firstTaskProviderId &&
      provider.mediaTypes.includes(mediaType),
  )
  const scrapers =
    query.data?.filter(
      (provider) =>
        provider !== taskProvider &&
        provider.supportsScrape &&
        provider.mediaTypes.includes(mediaType),
    ) ?? []
  const selected =
    selection ??
    scrapers
      .filter(
        (provider) =>
          !provider.safety?.halted &&
          provider.secrets.every(
            (field) => !field.required || field.configured,
          ),
      )
      .map((provider) => provider.id)
  return {
    providers: taskProvider ? [taskProvider, ...scrapers] : scrapers,
    selected,
    setSelected,
    isPending: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
  }
}

export const useFilmProviders = useMediaProviders

export function FilmProviderSelection({
  providers,
  selected,
  onChange,
  disabled,
}: {
  providers: ProviderSummary[]
  selected: string[]
  onChange: (providers: string[]) => void
  disabled?: boolean
}) {
  return (
    <fieldset className="ops-providers" disabled={disabled}>
      <legend className="ds-label">Fetch metadata from</legend>
      {providers.map((provider) => {
        const missing = provider.secrets.some(
          (field) => field.required && !field.configured,
        )
        return (
          <label className="ds-checkrow" key={provider.id}>
            <input
              type="checkbox"
              className="ds-check"
              checked={selected.includes(provider.id)}
              disabled={missing || provider.safety?.halted}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...selected, provider.id]
                    : selected.filter((id) => id !== provider.id),
                )
              }
            />
            {provider.displayName}
            {missing
              ? ' (needs credentials)'
              : provider.safety?.halted
                ? ' (halted)'
                : provider.safety?.cooldownUntil
                  ? ' (waits for cooldown)'
                  : ''}
          </label>
        )
      })}
      {!providers.length && (
        <span className="ds-muted">
          No scrapers configured for this library.
        </span>
      )}
    </fieldset>
  )
}
