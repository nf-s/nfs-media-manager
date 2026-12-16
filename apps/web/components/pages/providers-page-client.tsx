'use client'

import { ReadButton } from '@/components/read-button'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import { providerListOptions } from '@/utils/provider-health'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import {
  PageHead,
  Select,
  Toolbar,
  ToolbarCount,
  ToolbarToggle,
} from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { replaceWorkspaceUrl } from '../detail-inspector-context'
import {
  parseProviderLibrary,
  providerAttentionSummary,
  providerLibraryOptions,
  providerNeedsAttention,
  providerOverviewQuery,
} from '@/utils/provider-overview'
import { useConfig } from '../providers'
import { detailLocation } from '@/utils/detail-inspector'
import { ProviderOverviewTable } from '../provider-overview-table'

export default function ProvidersPageClient() {
  const { apiBaseUrl } = useConfig()
  const search = useSearchParams()
  const library = parseProviderLibrary(search.get('mediaType'))
  const overview = useQuery(providerOverviewQuery(apiBaseUrl, library))
  const summaries = useQuery(providerListOptions(apiBaseUrl))
  const items = overview.data?.providers ?? []
  const problems = items.filter(providerNeedsAttention)
  const attention = problems.length
  const filtered = attention > 0 && search.get('attention') !== 'all'
  function filterAttention(pressed: boolean) {
    const params = new URLSearchParams(search)
    if (pressed) params.delete('attention')
    else params.set('attention', 'all')
    replaceWorkspaceUrl(detailLocation('/providers', params), true)
  }
  function libraryHref(value: string) {
    const params = new URLSearchParams(search)
    const next = parseProviderLibrary(value)
    if (next) params.set('mediaType', next)
    else params.delete('mediaType')
    return detailLocation('/providers', params)
  }
  return (
    <section className="providers-overview" aria-label="Providers">
      <PageHead
        title="Providers"
        note={
          attention > 0 &&
          formatItemCount(attention, {
            one: 'needs attention',
            other: 'need attention',
          })
        }
      />
      <Toolbar>
        <Select
          aria-label="Library"
          value={library ?? ''}
          onChange={(event) =>
            replaceWorkspaceUrl(libraryHref(event.target.value), true)
          }
        >
          {providerLibraryOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
        <ToolbarToggle
          icon={null}
          pressed={filtered}
          count={attention || undefined}
          disabled={!attention}
          onPressedChange={filterAttention}
        >
          Needs attention
        </ToolbarToggle>
        {overview.data && (
          <ToolbarCount>
            {filtered && `${formatCount(attention)} of `}
            {formatItemCount(items.length, {
              one: 'provider',
              other: 'providers',
            })}
          </ToolbarCount>
        )}
      </Toolbar>
      {filtered && (
        <div className="providers-notices">
          <Notice
            action={
              <Button size="xs" onClick={() => filterAttention(false)}>
                Show all {formatCount(items.length)}
              </Button>
            }
          >
            {providerAttentionSummary(problems)}. Held: jobs waiting on the
            problem.
          </Notice>
        </div>
      )}
      {overview.isError && !overview.data ? (
        <State
          error
          title="Could not load providers"
          action={
            <ReadButton read={() => overview.refetch()}>Retry</ReadButton>
          }
        />
      ) : overview.data && !items.length ? (
        library ? (
          <State
            title="No providers for this library"
            action={
              <Button asChild>
                <Link href={libraryHref('')} replace scroll={false}>
                  Show all libraries
                </Link>
              </Button>
            }
          />
        ) : (
          <State title="No providers configured" />
        )
      ) : (
        <ProviderOverviewTable
          items={items}
          filtered={filtered}
          summaries={summaries.data ?? []}
          loading={overview.isPending}
        />
      )}
    </section>
  )
}
