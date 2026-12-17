'use client'

import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Folder } from 'lucide-react'
import {
  FolderStatus,
  PlaylistFolderDisclosure,
  playlistHierarchyGroups,
  usePlaylistFolders,
} from './playlist-folders'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import {
  BrowseSelectionIdentitiesResultSchema,
  type BrowseSelectionTable,
} from '@repo/schemas/browse-selection'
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
import { fetchApiData } from '@/utils/api'
import { useConfig } from './providers'
import { useTableWidths } from './secondary-table'

export function BrowseSelectionDialog({
  title,
  onClose,
  pending = false,
  children,
}: {
  title: string
  onClose: () => void
  pending?: boolean
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => {
    const element = dialog.current
    const previous = document.activeElement
    if (!element?.open) element?.showModal()
    return () => {
      element?.close()
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      className="dtl-dialog ds-selection-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!pending) onClose()
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (!pending && event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="dtl-dialog-inner">
        <div className="ds-inspector-bar">
          <div className="ds-crumbs">
            <b id={titleId}>{title}</b>
          </div>
          <Button
            variant="ghost"
            icon
            aria-label="Close"
            disabled={pending}
            onClick={onClose}
          >
            <X className="ds-i" aria-hidden="true" />
          </Button>
        </div>
        <div className="dtl-dialog-body">{children}</div>
      </div>
    </dialog>
  )
}

const evidencePageSize = 12

export function useBrowseSelectionIdentities(
  table: BrowseSelectionTable | undefined,
  ids: readonly string[],
  enabled: boolean,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: ['browse-selection-identities', table, ids],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/browse-selection/identities',
        BrowseSelectionIdentitiesResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({ table, ids }),
          signal,
        },
      ),
    enabled: enabled && table !== undefined && ids.length > 0,
    staleTime: 0,
    retry: false,
  })
}

export function BrowseSelectionEvidence({
  label,
  ids,
  titles,
  table,
  identityLabel,
  initiallyOpen = false,
}: {
  label: string
  ids: readonly string[]
  titles?: Readonly<Record<string, string>>
  /** Read names for this kind only for the page of IDs currently open. */
  table?: BrowseSelectionTable
  identityLabel: string
  initiallyOpen?: boolean
}) {
  const [page, setPage] = useState(0)
  const [open, setOpen] = useState(initiallyOpen)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const library =
    table === 'tracks/playlists'
      ? 'tracks'
      : table === 'albums/playlists'
        ? 'albums'
        : table === 'films/playlists'
          ? 'films'
          : table === 'mixes/playlists'
            ? 'mixes'
            : table === 'subscriptions/playlists'
              ? 'subscriptions'
              : null
  const folders = usePlaylistFolders(library, open && !!library)
  const start = page * evidencePageSize
  const items = ids.slice(start, start + evidencePageSize)
  const unnamed = items.filter((id) => titles?.[id] === undefined)
  const identities = useBrowseSelectionIdentities(table, unnamed, open)
  const found = new Map(
    identities.data?.items.map(({ id, title }) => [id, title]),
  )
  const columns = [
    { key: 'name', label: identityLabel, width: 260, fill: true },
    { key: 'id', label: 'Record ID', width: 220 },
  ]
  const widths = useTableWidths('browse-selection-evidence', columns)
  const layout = widths.layout(columns.map((column) => column.key))
  const placements = new Map(
    folders.data?.members.map((m) => [m.playlistId, m.origin]),
  )
  const { groups, totals } = playlistHierarchyGroups(
    folders.data,
    items.map((id) => ({
      playlistId: id,
      origin: placements.get(id) ?? 'library',
    })),
  )
  function renderEvidence(parent: string | null, depth: number): ReactNode {
    return (
      <>
        {folders.data?.folders
          .filter((f) => f.parentId === parent && totals.has(f.id))
          .map((f) => {
            const expanded = !collapsed.has(f.id)
            return (
              <Fragment key={f.id}>
                <TableRow group depth={depth}>
                  <TableCell colSpan={2}>
                    <span className="ds-cell-id">
                      <PlaylistFolderDisclosure
                        name={f.name}
                        expanded={expanded}
                        onToggle={() =>
                          setCollapsed((old) => {
                            const next = new Set(old)
                            if (expanded) next.add(f.id)
                            else next.delete(f.id)
                            return next
                          })
                        }
                      />
                      <Folder className="ds-i" aria-hidden />
                      {f.name}
                    </span>
                  </TableCell>
                </TableRow>
                {expanded && renderEvidence(f.id, depth + 1)}
              </Fragment>
            )
          })}
        {groups.get(parent)?.map(({ playlistId: id }) => {
          const title = titles?.[id] ?? found.get(id)
          return (
            <TableRow key={id} depth={depth}>
              <TableCell title={title}>
                {title ?? (identities.isFetching ? '…' : '–')}
              </TableCell>
              <TableCell>
                <span className="ds-mono ds-selection-record-id">{id}</span>
              </TableCell>
            </TableRow>
          )
        })}
      </>
    )
  }
  return (
    <details
      className="ds-selection-evidence"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {label} ({formatCount(ids.length)})
      </summary>
      {open && (
        <>
          {library && <FolderStatus read={folders} />}
          <Table
            aria-label={label}
            containerClassName="ds-selection-evidence-table"
            {...layout.table}
          >
            {layout.colgroup}
            <TableHeader>
              <TableRow>
                {columns.map((column) => (
                  <TableHead
                    key={column.key}
                    resizer={widths.resizer(column.key)}
                  >
                    {column.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>{renderEvidence(null, 0)}</TableBody>
          </Table>
          {identities.isError && (
            <Button
              type="button"
              variant="link"
              size="xs"
              onClick={() => void identities.refetch()}
            >
              Retry names
            </Button>
          )}
          <div className="ds-selection-evidence-nav">
            <Button
              type="button"
              size="xs"
              disabled={page === 0}
              onClick={() => setPage(page - 1)}
            >
              Previous
            </Button>
            <span>
              {ids.length
                ? `${formatCount(start + 1)}–${formatCount(start + items.length)} of ${formatCount(ids.length)}`
                : '0 records'}
            </span>
            <Button
              type="button"
              size="xs"
              disabled={start + items.length >= ids.length}
              onClick={() => setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </details>
  )
}
