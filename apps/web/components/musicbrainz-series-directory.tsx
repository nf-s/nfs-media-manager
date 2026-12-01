'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import {
  SeriesDirectoryPageSchema,
  SeriesDirectoryDetailSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { PageHead, Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import { formatCount } from '@repo/ui/lib/format'
import { useConfig } from './providers'
import { fetchApiData } from '@/utils/api'
import { SecondaryTableSearch, SecondaryTableToolbar } from './secondary-table'
import { MusicBrainzSeriesMembers } from './musicbrainz-series-members'

const directory = '/collections/musicbrainz-series'
const endpoint = '/api/v1/musicbrainz-core/series'
const collectionHref = (id: string) =>
  '/collections/' + encodeURIComponent(id) + '?mediaType=album&libraryScope=all'
export function MusicBrainzSeriesDirectory() {
  const { apiBaseUrl } = useConfig()
  const params = useSearchParams()
  const q = params.get('q') ?? '',
    type = params.get('type') ?? ''
  const number = Number(params.get('page') ?? 1)
  const page = Number.isSafeInteger(number) && number > 0 ? number : 1
  const size = 50
  const query = useQuery({
    queryKey: ['musicbrainz-series', q, type, page],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        endpoint +
          '?' +
          new URLSearchParams({
            q,
            type,
            page: String(page),
            size: String(size),
          }),
        SeriesDirectoryPageSchema,
        { signal },
      ),
  })
  function change(key: 'type' | 'q' | 'page', value: string) {
    const next = new URLSearchParams(window.location.search)
    if (key !== 'page') next.delete('page')
    if (value) next.set(key, value)
    else next.delete(key)
    window.history.replaceState(
      null,
      '',
      directory + (next.size ? '?' + next : ''),
    )
  }
  return (
    <section className="browse-workspace">
      <PageHead
        title="MusicBrainz series"
        actions={
          <Link href="/collections?mediaType=album">Album collections</Link>
        }
      />
      <SecondaryTableToolbar
        search={
          <SecondaryTableSearch
            label="Search series"
            maxLength={200}
            value={q}
            onChange={(value) => change('q', value)}
          />
        }
        filters={
          <Select
            aria-label="Series type"
            value={type}
            onChange={(e) => change('type', e.target.value)}
          >
            <option value="">All series types</option>
            {query.data?.types.map((t) => (
              <option key={t.name} value={t.name}>
                {t.name} ({formatCount(t.count)})
              </option>
            ))}
          </Select>
        }
        count={
          query.data ? formatCount(query.data.total) + ' series' : undefined
        }
      />
      {query.isError ? (
        <Notice tone="danger">Could not load the series directory.</Notice>
      ) : query.isPending ? (
        <Notice>Loading series…</Notice>
      ) : (
        <>
          <Table aria-label="MusicBrainz series">
            <TableHeader>
              <TableRow>
                <TableHead>Series</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Collection</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {query.data.items.map((s) => (
                <TableRow key={s.id}>
                  <TableCell>
                    <Link prefetch={false} href={directory + '/' + s.id}>
                      {s.name}
                    </Link>
                    {s.disambiguation && <div>{s.disambiguation}</div>}
                  </TableCell>
                  <TableCell>{s.type}</TableCell>
                  <TableCell>
                    {s.collectionId ? (
                      <Link
                        prefetch={false}
                        href={collectionHref(s.collectionId)}
                      >
                        Open collection
                      </Link>
                    ) : (
                      '—'
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {!query.data.items.length && <Notice>No matching series.</Notice>}
          <SecondaryTableToolbar
            filters={
              <>
                <Button
                  size="sm"
                  disabled={page <= 1}
                  onClick={() => change('page', String(page - 1))}
                >
                  Previous
                </Button>
                <Button
                  size="sm"
                  disabled={
                    page * size >= query.data.total || query.isPlaceholderData
                  }
                  onClick={() => change('page', String(page + 1))}
                >
                  Next
                </Button>
              </>
            }
            count={'Page ' + formatCount(page)}
          />
        </>
      )}
    </section>
  )
}

export function MusicBrainzSeriesDetail({ id }: { id: string }) {
  const { apiBaseUrl } = useConfig()
  const query = useQuery({
    queryKey: ['musicbrainz-series-detail', id],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        endpoint + '/' + encodeURIComponent(id),
        SeriesDirectoryDetailSchema,
        { signal },
      ),
  })
  if (!query.data)
    return (
      <Notice tone={query.isError ? 'danger' : undefined}>
        {query.isError ? 'Could not load this series.' : 'Loading series…'}
      </Notice>
    )
  const item = query.data
  return (
    <section className="browse-workspace">
      <PageHead
        title={item.name}
        note={item.disambiguation || undefined}
        actions={<Link href={directory}>MusicBrainz series</Link>}
      />
      <KeyValues
        items={[
          {
            label: 'Series type',
            value: (
              <Link
                href={
                  directory + '?' + new URLSearchParams({ type: item.type })
                }
              >
                {item.type}
              </Link>
            ),
          },
          { label: 'Ordering', value: item.ordering },
          ...(item.aliases.length
            ? [{ label: 'Aliases', value: item.aliases.join(' · ') }]
            : []),
          {
            label: 'Source',
            value: (
              <a href={'https://musicbrainz.org/series/' + item.id}>
                MusicBrainz Core · {item.snapshotDate}
              </a>
            ),
          },
          ...(item.collectionId
            ? [
                {
                  label: 'Collection',
                  value: (
                    <Link href={collectionHref(item.collectionId)}>
                      Open collection
                    </Link>
                  ),
                },
              ]
            : []),
        ]}
      />
      <MusicBrainzSeriesMembers key={item.id} id={item.id} />
      {item.relationships.length ? (
        <Table aria-label="Related series">
          <TableHeader>
            <TableRow>
              <TableHead>Relationship</TableHead>
              <TableHead>Series</TableHead>
              <TableHead>Type</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {item.relationships.map((edge) => (
              <TableRow key={edge.id}>
                <TableCell>
                  {edge.relativeRole === 'parent'
                    ? 'Parent · '
                    : edge.relativeRole === 'child'
                      ? 'Child · '
                      : ''}
                  <a
                    href={'https://musicbrainz.org/relationship/' + edge.typeId}
                  >
                    {edge.label}
                  </a>
                  {edge.number && ' · ' + edge.number}
                  {edge.ended && ' (ended)'}
                </TableCell>
                <TableCell>
                  <Link
                    prefetch={false}
                    href={directory + '/' + edge.relatedId}
                  >
                    {edge.relatedName}
                  </Link>
                </TableCell>
                <TableCell>{edge.relatedType}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <Notice>No series-to-series relationships in this snapshot.</Notice>
      )}
    </section>
  )
}
