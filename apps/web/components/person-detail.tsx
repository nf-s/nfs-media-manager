'use client'

import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { UserRound } from 'lucide-react'
import type { PersonDetail as Person } from '@repo/schemas/creators'
import {
  DetailActionsSpacer,
  DetailHeader,
} from '@repo/ui/components/ds/detail-header'
import { Section, Stats } from '@repo/ui/components/ds/facts'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { formatCount } from '@repo/ui/lib/format'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { personFilmsHref, personRoleLabels } from '@/utils/creator-browse'
import { detailBrowseHref } from '@/utils/embedded-browse'
import { personDetailOptions } from '@/utils/detail-queries'
import {
  personPlaceholder,
  type PersonPlaceholder,
} from '@/utils/detail-placeholders/person'
import { CreatorDetailState } from './creator-detail-state'
import { DetailMore } from './detail-more'
import { libraryAddMenuItem } from './item-more'
import { DetailArt, DetailTabs, useDetailTab } from './detail-frame'
import { EmbeddedMediaBrowser } from './media-browser'
import { usePersonRoleFilter } from './person-role-filter'
import { ProviderSources } from './provider-sources'
import { CatalogDiscoveries, useCatalogLibraryAddition } from './catalog-detail'
import { useConfig } from './providers'

type PersonTab = 'overview' | 'sources'
const personTabs: readonly [PersonTab, ...PersonTab[]] = ['overview', 'sources']

export function PersonDetail({ id }: { id: string }) {
  const { apiBaseUrl } = useConfig()
  const { tab, setTab } = useDetailTab(personTabs, {
    aliases: { films: 'overview' },
  })
  const query = useQuery(personDetailOptions(apiBaseUrl, id))
  const placeholder = useDetailPlaceholder(
    personPlaceholder,
    id,
    query.data === undefined,
  )
  const library = useCatalogLibraryAddition({
    id,
    kind: 'person',
    title: query.data?.name ?? '',
    inLibrary: query.data?.inLibrary !== false,
  })
  if (!query.data)
    return placeholder ? (
      <PersonPlaceholderView
        person={placeholder}
        failed={query.isError}
        retry={query.refetch}
      />
    ) : (
      <CreatorDetailState
        pending={query.isPending}
        retry={query.refetch}
        subject="person"
      />
    )
  const person = query.data
  return (
    <article className="dtl-detail">
      {query.isRefetchError && (
        <CreatorDetailState stale retry={query.refetch} subject="person" />
      )}
      <PersonHeader
        person={person}
        counts={person}
        actions={
          <>
            {library.error}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: person.name }}
              feedback={library.addition?.feedback}
              items={[
                ...(library.addition
                  ? [libraryAddMenuItem(library.addition)]
                  : []),
                ...person.roles.map((role) => ({
                  label: `Filter films as ${personRoleLabels[role].toLowerCase()}`,
                  href: detailBrowseHref(
                    personFilmsHref(person.id, role),
                    person.inLibrary,
                  ),
                })),
              ]}
            />
          </>
        }
      />
      <DetailTabs
        label="Person details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          <Section flush>
            <Stats
              items={[
                { label: 'films', value: formatCount(person.filmCount) },
                {
                  label: 'as director',
                  value: formatCount(person.directorCount),
                },
                { label: 'as actor', value: formatCount(person.actorCount) },
              ]}
            />
          </Section>
          <Section title="Films" note={formatCount(person.filmCount)}>
            <PersonFilms person={person} />
          </Section>
        </TabsContent>
        <TabsContent value="sources">
          <CatalogDiscoveries kind="person" id={person.id} />
          <ProviderSources
            rows={[]}
            unavailable="No provider sources are stored for this person."
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}

/** The header; the roles and film count come with the API's record. */
function PersonHeader({
  person,
  counts,
  actions,
}: {
  person: PersonPlaceholder
  counts?: Pick<Person, 'roles' | 'filmCount'>
  actions?: ReactNode
}) {
  return (
    <DetailHeader
      art={
        <DetailArt
          src={null}
          ratio="round"
          fallback={<UserRound className="ds-i" aria-hidden="true" />}
        />
      }
      kind="Person"
      title={person.name}
      facts={[
        person.inLibrary === false ? 'Outside library' : null,
        counts?.roles.map((role) => personRoleLabels[role]).join(', '),
        counts &&
          `${formatCount(counts.filmCount)} ${counts.filmCount === 1 ? 'film' : 'films'}`,
      ]}
      actions={actions}
    />
  )
}

/**
 * The detail before the API's record arrives: the header from the person's
 * People row, with the rest loading or failed. Nothing here acts: the
 * library action, More and the tabs come with the record.
 */
function PersonPlaceholderView({
  person,
  failed,
  retry,
}: {
  person: PersonPlaceholder
  failed: boolean
  retry: () => Promise<unknown>
}) {
  usePlaceholderCrumb({ title: person.name })
  return (
    <article className="dtl-detail">
      {failed && <CreatorDetailState partial retry={retry} subject="person" />}
      <PersonHeader person={person} />
      {!failed && (
        <CreatorDetailState partial pending retry={retry} subject="person" />
      )}
    </article>
  )
}

/** The person's films; the role control holds them to one credit role. */
function PersonFilms({ person }: { person: Person }) {
  const roles = usePersonRoleFilter()
  return (
    <EmbeddedMediaBrowser
      mediaType="film"
      outsideParent={person.inLibrary === false}
      creator={{
        creatorId: person.id,
        ...(roles.filters ? { creatorRole: roles.filters.role } : {}),
      }}
      storage="person-films"
      sort={{ key: 'title', direction: 'asc' }}
      filterPanel={roles.filterPanel}
    />
  )
}
