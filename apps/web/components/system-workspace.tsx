'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import { Count } from '@repo/ui/components/ds/pill'
import { Select } from '@repo/ui/components/ds/toolbar'
import { formatCompactCount, formatCount } from '@repo/ui/lib/format'
import {
  systemPageLibrary,
  systemTabForPath,
  type SystemTab,
} from '@/utils/media-scope'
import { providerOverviewOptions } from '@/utils/provider-health'
import { providerNeedsAttention } from '@/utils/provider-overview'
import {
  providerCountScope,
  systemLibraryOptions,
  systemSectionItems,
} from '@/utils/system-section'
import { scopedProviders } from './jobs-health'
import { SectionSidebar, SectionWorkspace } from './section-sidebar'
import { useRailLibraryView } from './media-scope'
import { useConfig } from './providers'

/**
 * Providers that need a look, by the rule and library of the Jobs page's
 * Providers button on Jobs, and of the Providers page elsewhere.
 */
function ProviderAttentionCount({
  path,
  mediaType,
}: {
  path: string
  mediaType: string | null
}) {
  const { apiBaseUrl } = useConfig()
  const scope = providerCountScope(path, mediaType)
  const overview = useQuery(
    providerOverviewOptions(apiBaseUrl, scope.mediaType),
  )
  const count = scopedProviders(overview.data?.providers ?? [], scope).filter(
    providerNeedsAttention,
  ).length
  if (!count) return null
  return (
    <Count
      tone="attention"
      label={`${formatCount(count)} ${count === 1 ? 'provider needs' : 'providers need'} a look`}
    >
      {formatCompactCount(count)}
    </Count>
  )
}

/** System: Jobs, Providers, Metadata, Matches, History and Tags as one section. */
export default function SystemWorkspace({
  children,
}: {
  children: React.ReactNode
}) {
  const path = usePathname()
  const params = useSearchParams()
  const rail = useRailLibraryView()
  const tab = systemTabForPath(path)
  return (
    <SectionWorkspace
      sidebar={
        <SectionSidebar
          label="System"
          activeId={tab ?? ''}
          items={systemSectionItems(path, params.get('mediaType'), rail).map(
            (item) =>
              item.id === 'providers'
                ? {
                    ...item,
                    count: (
                      <ProviderAttentionCount
                        path={path}
                        mediaType={params.get('mediaType')}
                      />
                    ),
                  }
                : item,
          )}
        />
      }
    >
      {children}
    </SectionWorkspace>
  )
}

/** The library of a Matches, History or Tags page, chosen as Jobs and Providers choose theirs. */
export function SystemLibrarySelect({
  tab,
}: {
  tab: Extract<SystemTab, 'matches' | 'history' | 'tags'>
}) {
  const router = useRouter()
  const path = usePathname()
  const params = useSearchParams()
  const options = systemLibraryOptions(tab, path)
  const current = systemPageLibrary(path, params.get('mediaType'))
  return (
    <Select
      aria-label="Library"
      value={options.find((option) => option.value === current)?.value ?? ''}
      onChange={(event) => {
        const next = options.find(
          (option) => option.value === event.target.value,
        )
        if (next) router.push(next.href)
      }}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </Select>
  )
}
