'use client'

import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { providerListOptions } from '@/utils/provider-health'
import { providerLogoUrl } from '@/utils/provider-logos'
import { useConfig } from './providers'

const ProviderIconsContext = createContext<ReadonlyMap<string, string>>(
  new Map(),
)

/** Supplies the logos plugins declare to every provider logo under it. */
export function ProviderIconsProvider({ children }: { children: ReactNode }) {
  const { apiBaseUrl } = useConfig()
  const providers = useQuery(providerListOptions(apiBaseUrl))
  const icons = useMemo(() => {
    const map = new Map<string, string>()
    for (const provider of providers.data ?? [])
      if (provider.iconUrl) map.set(provider.id, provider.iconUrl)
    return map
  }, [providers.data])
  return (
    <ProviderIconsContext.Provider value={icons}>
      {children}
    </ProviderIconsContext.Provider>
  )
}

/**
 * A provider's logo: the app's own, else one passed in, else the one its
 * plugin declares.
 */
export function useProviderLogoUrl() {
  const icons = useContext(ProviderIconsContext)
  return (provider: string, iconUrl?: string) =>
    providerLogoUrl(provider, iconUrl ?? icons.get(provider))
}
