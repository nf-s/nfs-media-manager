'use client'

import type { ReactNode } from 'react'
import { Check, Radio, Tv } from 'lucide-react'
import {
  type SubscriptionSourceDetail,
  subscriptionTypeLabels,
  type SubscriptionLibrary,
} from '@repo/schemas/subscriptions'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Section } from '@repo/ui/components/ds/facts'
import { Button } from '@repo/ui/components/ui/button'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import type { LibraryAddition } from '@/hooks/use-library-addition'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { useSubscriptionSource } from '@/hooks/useSubscriptionSource'
import {
  channelPlaceholder,
  showPlaceholder,
  type SubscriptionSourcePlaceholder,
} from '@/utils/detail-placeholders/subscription-source'
import { browseStateKeys, detailBrowseHref } from '@/utils/embedded-browse'
import {
  formatSubscriptionSourceSize,
  subscriptionLibraryPages,
  subscriptionSourceHref,
} from '@/utils/subscriptions'
import { CreatorDetailState } from './creator-detail-state'
import { DetailMore } from './detail-more'
import { libraryAddMenuItem } from './item-more'
import { DetailArt, DetailTabs, useDetailTab } from './detail-frame'
import { ProviderSources } from './provider-sources'
import { CatalogDiscoveries, useCatalogLibraryAddition } from './catalog-detail'
import { EmbeddedSubscriptionBrowser } from './subscription-browser'
import ServiceIconLinks from './service-icon-links'

type ChannelTab = 'overview' | 'sources'
const channelTabs: readonly [ChannelTab, ...ChannelTab[]] = [
  'overview',
  'sources',
]

/** A channel's or podcast's header; a sources row holds every field it shows. */
function ChannelHeader({
  source,
  actions,
}: {
  source: SubscriptionSourcePlaceholder
  actions?: ReactNode
}) {
  const isVideo = source.type === 'youtube'
  return (
    <DetailHeader
      art={
        <DetailArt
          src={source.thumbnailUrl}
          ratio="round"
          fallback={<Tv className="ds-i" aria-hidden="true" />}
        />
      }
      kind="Channel"
      title={source.title}
      facts={[
        source.inLibrary === false ? 'Outside library' : null,
        subscriptionTypeLabels[source.type],
        source.type === 'youtube' ? source.handle : null,
        formatSubscriptionSourceSize(source),
        source.historyComplete ? null : 'Reading history',
      ]}
      links={
        <ServiceIconLinks
          links={[
            {
              provider: isVideo ? 'youtube' : 'spotify',
              label: isVideo ? 'YouTube' : 'Spotify',
              url: source.url,
            },
          ]}
          itemTitle={source.title}
        />
      }
      actions={actions}
    />
  )
}

/** A station show's header; a sources row holds every field it shows. */
function ShowHeader({
  source,
  actions,
}: {
  source: SubscriptionSourcePlaceholder
  actions?: ReactNode
}) {
  const station = subscriptionTypeLabels[source.type]
  return (
    <DetailHeader
      art={
        <DetailArt
          src={source.thumbnailUrl}
          fallback={<Radio className="ds-i" aria-hidden="true" />}
        />
      }
      kind="Show"
      title={source.title}
      facts={[
        source.inLibrary === false ? 'Outside library' : null,
        station,
        formatSubscriptionSourceSize(source),
        source.historyComplete ? null : 'Reading history',
      ]}
      links={
        <ServiceIconLinks
          links={[{ provider: station, label: station, url: source.url }]}
          itemTitle={source.title}
        />
      }
      actions={actions}
    />
  )
}

/**
 * The detail before the API's record arrives: the header and About of the
 * channel's or show's row in the sources list, with the rest loading or
 * failed. Nothing here acts: Subscribed, the library action, More, the tabs
 * and the item list come with the record.
 */
function SourcePlaceholderView({
  source,
  library,
  failed,
  retry,
}: {
  source: SubscriptionSourcePlaceholder
  library: SubscriptionLibrary
  failed: boolean
  retry: () => Promise<unknown>
}) {
  const subject = subscriptionLibraryPages[library].sources.one
  usePlaceholderCrumb({ title: source.title })
  return (
    <article className="dtl-detail">
      {failed && <CreatorDetailState partial retry={retry} subject={subject} />}
      {library === 'mixes' ? (
        <ShowHeader source={source} />
      ) : (
        <ChannelHeader source={source} />
      )}
      {source.description && (
        <Section title="About" flush>
          <p className="dtl-text">{source.description}</p>
        </Section>
      )}
      {!failed && (
        <CreatorDetailState partial pending retry={retry} subject={subject} />
      )}
    </article>
  )
}

/** A channel or podcast in Subscriptions, or a station's show in Mixes. */
export function ChannelDetail({
  id,
  library = 'subscriptions',
}: {
  id: string
  library?: SubscriptionLibrary
}) {
  const { tab, setTab } = useDetailTab(channelTabs, {
    aliases: { videos: 'overview', episodes: 'overview' },
    // The list's search, filters, sort and view belong to the Overview tab.
    reset: browseStateKeys,
  })
  const query = useSubscriptionSource(id, library)
  const page = subscriptionLibraryPages[library]
  const placeholder = useDetailPlaceholder(
    library === 'mixes' ? showPlaceholder : channelPlaceholder,
    id,
    query.data === undefined,
  )
  const libraryAddition = useCatalogLibraryAddition({
    id: query.data?.source.id ?? id,
    kind: 'subscription-source',
    title: query.data?.source.title ?? '',
    inLibrary: query.data?.source.inLibrary !== false,
  })
  if (!query.data)
    return placeholder ? (
      <SourcePlaceholderView
        source={placeholder}
        library={library}
        failed={query.isError}
        retry={query.refetch}
      />
    ) : (
      <CreatorDetailState
        pending={query.isPending}
        retry={query.refetch}
        subject={page.sources.one}
      />
    )
  const { source } = query.data
  if (library === 'mixes')
    return (
      <ShowDetail
        id={id}
        source={source}
        tab={tab}
        setTab={setTab}
        libraryAddition={libraryAddition}
        stale={query.isRefetchError}
        retry={query.refetch}
      />
    )
  const isVideo = source.type === 'youtube'
  const sourceLink = {
    provider: source.type,
    label: isVideo ? 'YouTube channel' : 'Spotify show',
    url: source.url,
  }
  // Sync follows the account; the app has no way to unsubscribe one source.
  const subscribedNote = `channel-subscribed-${source.id}`
  const subscribedHelp = `Follows the connected ${isVideo ? 'YouTube' : 'Spotify'} account. Change it there.`
  return (
    <article className="dtl-detail">
      {query.isRefetchError && (
        <CreatorDetailState stale retry={query.refetch} subject="channel" />
      )}
      <ChannelHeader
        source={source}
        actions={
          <>
            {source.subscribed !== false && (
              <>
                <Button
                  type="button"
                  size="md"
                  aria-pressed="true"
                  aria-describedby={subscribedNote}
                  title={subscribedHelp}
                >
                  <Check className="ds-i" data-size="sm" aria-hidden="true" />
                  Subscribed
                </Button>
                <span id={subscribedNote} className="sr-only">
                  {subscribedHelp}
                </span>
              </>
            )}
            {libraryAddition.error}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: source.title }}
              feedback={libraryAddition.addition?.feedback}
              items={[
                ...(libraryAddition.addition
                  ? [libraryAddMenuItem(libraryAddition.addition)]
                  : []),
                {
                  label: 'Filter subscriptions',
                  href: detailBrowseHref(
                    subscriptionSourceHref(source.id),
                    source.inLibrary,
                  ),
                },
              ]}
            />
          </>
        }
      />
      <DetailTabs
        label="Channel details"
        value={tab}
        onChange={setTab}
        reset={browseStateKeys}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          {source.description && (
            <Section title="About" flush>
              <p className="dtl-text">{source.description}</p>
            </Section>
          )}
          <Section title={isVideo ? 'Videos' : 'Episodes'}>
            <EmbeddedSubscriptionBrowser
              library="subscriptions"
              outsideParent={source.inLibrary === false}
              sourceId={id}
              storage="channel-items"
              sort={{ key: 'publishedAt', direction: 'desc' }}
            />
          </Section>
        </TabsContent>
        <TabsContent value="sources">
          <CatalogDiscoveries kind="subscription-source" id={source.id} />
          <ProviderSources
            rows={[
              {
                id: source.type,
                label: isVideo ? 'YouTube' : 'Spotify',
                identifier: source.id,
                links: [sourceLink],
              },
            ]}
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}

/** A station show: no subscription to show, mixes listed square like albums. */
function ShowDetail({
  id,
  source,
  tab,
  setTab,
  libraryAddition,
  stale,
  retry,
}: {
  id: string
  source: SubscriptionSourceDetail['source']
  tab: ChannelTab
  setTab: (tab: string) => void
  libraryAddition: { addition?: LibraryAddition; error: ReactNode }
  stale: boolean
  retry: () => Promise<unknown>
}) {
  const station = subscriptionTypeLabels[source.type]
  return (
    <article className="dtl-detail">
      {stale && <CreatorDetailState stale retry={retry} subject="show" />}
      <ShowHeader
        source={source}
        actions={
          <>
            {libraryAddition.error}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: source.title }}
              feedback={libraryAddition.addition?.feedback}
              items={[
                ...(libraryAddition.addition
                  ? [libraryAddMenuItem(libraryAddition.addition)]
                  : []),
                {
                  label: 'Filter mixes',
                  href: detailBrowseHref(
                    subscriptionSourceHref(source.id, 'mixes'),
                    source.inLibrary,
                  ),
                },
              ]}
            />
          </>
        }
      />
      <DetailTabs
        label="Show details"
        value={tab}
        onChange={setTab}
        reset={browseStateKeys}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          {source.description && (
            <Section title="About" flush>
              <p className="dtl-text">{source.description}</p>
            </Section>
          )}
          <Section title="Mixes">
            <EmbeddedSubscriptionBrowser
              library="mixes"
              outsideParent={source.inLibrary === false}
              sourceId={id}
              storage="show-mixes"
              sort={{ key: 'publishedAt', direction: 'desc' }}
            />
          </Section>
        </TabsContent>
        <TabsContent value="sources">
          <CatalogDiscoveries kind="subscription-source" id={source.id} />
          <ProviderSources
            rows={[
              {
                id: source.type,
                label: station,
                identifier: source.id,
                links: [
                  { provider: source.type, label: station, url: source.url },
                ],
              },
            ]}
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}
