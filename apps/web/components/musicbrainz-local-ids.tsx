'use client'

import { useQuery } from '@tanstack/react-query'
import {
  MusicBrainzIdPassStepSchema,
  type MusicBrainzIdPassStep,
} from '@repo/schemas/musicbrainz-id-pass'
import {
  MusicBrainzLocalIdentitiesSchema,
  type MusicBrainzLocalIdentityValue,
} from '@repo/schemas/musicbrainz-local-identities'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { EmptyValue, Pill } from '@repo/ui/components/ds/pill'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui/components/ui/table'
import { fetchApiData } from '@/utils/api'
import { DetailLink } from './detail-link'
import { useConfig } from './providers'
import { useTableWidths } from './secondary-table'

/** What the local MusicBrainz ID pass stored for an album or track. */
export function useMusicBrainzLocalIds(id: string | undefined) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: ['history', id, 'musicbrainz-local-ids'],
    enabled: Boolean(id),
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `/api/v1/media/${encodeURIComponent(id ?? '')}/musicbrainz-local-ids`,
        MusicBrainzLocalIdentitiesSchema,
        { signal },
      ),
  })
}

/** The Sources row an ID belongs under: its service; barcodes under MusicBrainz. */
export function musicBrainzLocalIdRow(service: string) {
  return service === 'barcode' ? 'musicbrainz' : service
}

export function musicBrainzUrl(entityType: string, mbid: string) {
  return `https://musicbrainz.org/${entityType}/${mbid}`
}

const stepLabels: Record<MusicBrainzIdPassStep, string> = {
  only: 'Only value',
  library: 'Held by the library',
  release: 'Linked release',
  edition: 'Matching edition',
  official: 'Official release',
  'most-linked': 'Most linked',
  original: 'Earliest release',
}

export function musicBrainzIdPassStepLabel(rule: string) {
  const parsed = MusicBrainzIdPassStepSchema.safeParse(rule)
  return parsed.success ? stepLabels[parsed.data] : rule
}

const entityLabels: Record<string, string> = {
  'release-group': 'Release group',
  release: 'Release',
  recording: 'Recording',
  artist: 'Artist',
}

const columns = [
  { key: 'value', label: 'ID', width: 200, fill: true },
  { key: 'working', label: 'Working ID', width: 176 },
  { key: 'source', label: 'Supplied by', width: 168 },
  { key: 'linkType', label: 'Relationship', width: 144 },
  { key: 'ended', label: 'Ended', width: 72 },
  { key: 'kind', label: 'Type', width: 96 },
]

function WorkingId({ id }: { id: MusicBrainzLocalIdentityValue }) {
  const working = id.workingId
  if (!working && id.competingAlbumId)
    return (
      <DetailLink kind="album" id={id.competingAlbumId} tab="sources">
        Also on another album
      </DetailLink>
    )
  if (!working) return <EmptyValue />
  return (
    <Pill tone="outline">
      {working.origin === 'library'
        ? 'Library’s ID'
        : working.decidedBy
          ? `Selected · ${stepLabels[working.decidedBy]}`
          : 'Selected'}
    </Pill>
  )
}

/**
 * The IDs the local MusicBrainz database holds for one service, one row per
 * ID and supplying entity, with the working ID marked.
 */
export function MusicBrainzLocalIdTable({
  label,
  ids,
  identified,
}: {
  label: string
  ids: readonly MusicBrainzLocalIdentityValue[]
  identified: { entityType: string; mbid: string } | null
}) {
  const widths = useTableWidths('musicbrainz-local-ids', columns)
  const layout = widths.layout(columns.map((column) => column.key))
  const exports = [
    ...new Set(
      ids.flatMap((id) => id.sources.map((source) => source.exportName)),
    ),
  ]
  return (
    <div className="data-stack">
      <KeyValues
        items={[
          ...(identified
            ? [
                {
                  label: 'Identified as',
                  value: (
                    <a
                      href={musicBrainzUrl(
                        identified.entityType,
                        identified.mbid,
                      )}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {entityLabels[identified.entityType] ??
                        identified.entityType}{' '}
                      <span className="ds-mono">{identified.mbid}</span>
                    </a>
                  ),
                },
              ]
            : []),
          {
            label: exports.length === 1 ? 'Export' : 'Exports',
            value: <span className="ds-mono">{exports.join(', ')}</span>,
          },
        ]}
      />
      <Table aria-label={`${label} IDs from MusicBrainz`} {...layout.table}>
        {layout.colgroup}
        <TableHeader>
          <TableRow>
            <TableHead sticky={0} stickyEdge resizer={widths.resizer('value')}>
              ID
            </TableHead>
            <TableHead resizer={widths.resizer('working')}>
              Working ID
            </TableHead>
            <TableHead resizer={widths.resizer('source')}>
              Supplied by
            </TableHead>
            <TableHead resizer={widths.resizer('linkType')}>
              Relationship
            </TableHead>
            <TableHead resizer={widths.resizer('ended')}>Ended</TableHead>
            <TableHead>Type</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {ids.flatMap((id) =>
            id.sources.map((source) => (
              <TableRow key={`${id.kind}\u0000${id.value}\u0000${source.mbid}`}>
                <TableCell sticky={0} stickyEdge>
                  <span className="ds-cell-title ds-mono" title={id.value}>
                    {id.url ? (
                      <a
                        href={id.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`${id.value} on ${label} (opens in a new tab)`}
                      >
                        {id.value}
                      </a>
                    ) : (
                      id.value
                    )}
                  </span>
                </TableCell>
                <TableCell>
                  <WorkingId id={id} />
                </TableCell>
                <TableCell>
                  <a
                    href={musicBrainzUrl(source.entityType, source.mbid)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={source.mbid}
                    aria-label={`${entityLabels[source.entityType] ?? source.entityType} ${source.mbid} on MusicBrainz (opens in a new tab)`}
                  >
                    {entityLabels[source.entityType] ?? source.entityType}{' '}
                    <span className="ds-mono">{source.mbid.slice(0, 8)}</span>
                  </a>
                </TableCell>
                <TableCell>{source.linkType ?? <EmptyValue />}</TableCell>
                <TableCell>{source.ended ? 'Yes' : 'No'}</TableCell>
                <TableCell>{id.kind}</TableCell>
              </TableRow>
            )),
          )}
        </TableBody>
      </Table>
    </div>
  )
}
