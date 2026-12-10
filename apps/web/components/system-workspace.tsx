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
  systemLibraryOptions,
  systemSectionItems,
} from '@/utils/system-section'
import { SectionSidebar, SectionWorkspace } from './section-sidebar'
import { useRailLibraryView } from './media-scope'
import { useConfig } from './providers'

/** Providers that need a look, by the rule the Providers page and the Jobs Providers button use. */
function ProviderAttentionCount() {
  const { apiBaseUrl } = useConfig()
  const overview = useQuery(providerOverviewOptions(apiBaseUrl))
  const count =
    overview.data?.providers.filter(providerNeedsAttention).length ?? 0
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
                ? { ...item, count: <ProviderAttentionCount /> }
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
