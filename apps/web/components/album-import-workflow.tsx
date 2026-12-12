'use client'

import { ReadButton } from '@/components/read-button'
import Link from 'next/link'
import { useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import {
  AlbumCsvPreviewInputSchema,
  AlbumImportPreviewSchema,
  ConfirmAlbumImportSchema,
} from '@repo/schemas/album-imports'
import { FileImportFormatSchema, ImportRunSchema } from '@repo/schemas/imports'
import { mutationFeedback } from '@repo/ui/components/ui/button'
import { Label } from '@repo/ui/components/ui/label'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { Status } from '@repo/ui/components/ds/status'
import { Select } from '@repo/ui/components/ds/toolbar'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatItemCount,
} from '@repo/ui/lib/format'
import { SubmittedBatchIndicator } from './job-bulk-actions'
import { useConfig } from './providers'
import { useImportsWorkspace } from './imports-workspace'
import {
  FilmProviderSelection,
  useMediaProviders,
} from './film-provider-selection'
import ImportPreviewTable from './import-preview-table'
import { SecondaryCell } from './secondary-table'
import { ConfirmAction } from './confirm-action'
import { DetailLink } from './detail-link'
import { fetchApiData } from '@/utils/api'
import { scopedHref } from '@/utils/media-scope'
import { importRunFeedback } from '@/utils/import-cache'

const ALBUMS = { one: 'album', other: 'albums' }

export default function AlbumImportWorkflow() {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const { running, status } = useImportsWorkspace()
  const providers = useMediaProviders('album')
  const [format, setFormat] = useState('album-csv')
  const [rows, setRows] = useState<number[]>([])
  const [dragging, setDragging] = useState(false)
  const formatId = useId()
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const formats = useQuery({
    queryKey: ['album-import-formats'],
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/album-imports/formats',
        z.array(FileImportFormatSchema),
        { signal },
      ),
  })
  const preview = useMutation({
    mutationFn: (file: { fileName: string; content: string }) => {
      const input = AlbumCsvPreviewInputSchema.parse({ ...file, format })
      return fetchApiData(
        apiBaseUrl,
        '/api/v1/album-imports/preview',
        AlbumImportPreviewSchema,
        { method: 'POST', body: JSON.stringify(input) },
      )
    },
    onSuccess: () => setRows([]),
  })
  const commit = useMutation({
    mutationFn: (confirmBroadRun: boolean) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/album-imports/commit',
        ImportRunSchema,
        {
          method: 'POST',
          body: JSON.stringify(
            ConfirmAlbumImportSchema.parse({
              previewId: preview.data?.id,
              rows,
              providers: providers.selected,
              confirmBroadRun,
            }),
          ),
        },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['imports'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
      void client.invalidateQueries({ queryKey: ['albums'] })
    },
  })
  const currentRun =
    status.data?.runs.find((run) => run.id === commit.data?.id) ?? commit.data
  const busy =
    reading ||
    preview.isPending ||
    commit.isPending ||
    running ||
    status.isPending ||
    status.isError
  function reset() {
    preview.reset()
    commit.reset()
    setRows([])
    setError('')
  }
  async function chooseFile(file: File | undefined) {
    if (!file || busy) return
    reset()
    if (!/\.csv$/i.test(file.name) || file.size > 20 * 1024 * 1024) {
      setError('Choose a CSV file smaller than 20 MB.')
      return
    }
    setReading(true)
    try {
      await preview.mutateAsync({
        fileName: file.name,
        content: await file.text(),
      })
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'Could not read CSV file.',
      )
    } finally {
      setReading(false)
    }
  }
  const jobs = rows.length * providers.selected.length
  const summary = preview.data
    ? [
        formatItemCount(preview.data.items.length, ALBUMS),
        `${formatCount(preview.data.existing)} unchanged`,
        `${formatCount(preview.data.skipped)} skipped`,
      ].join(' · ')
    : ''
  return (
    <div className="sec-fill">
      <div className="ds-panelpad sec-form">
        <div className="ds-field">
          <Label htmlFor={formatId}>CSV format</Label>
          <Select
            id={formatId}
            controlSize="md"
            value={format}
            disabled={busy || formats.isPending}
            onChange={(event) => {
              setFormat(event.target.value)
              reset()
            }}
          >
            {formats.data?.map((item) => (
              <option value={item.id} key={item.id}>
                {item.label}
              </option>
            ))}
          </Select>
        </div>
        {formats.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={() => formats.refetch()}>
                Retry
              </ReadButton>
            }
          >
            Could not load album CSV formats.
          </Notice>
        )}
        <label
          className="sec-drop"
          data-dragging={dragging || undefined}
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            if (formats.data?.some((item) => item.id === format))
              void chooseFile(event.dataTransfer.files[0])
          }}
        >
          <span role="status">
            {reading
              ? 'Reading CSV…'
              : preview.isPending
                ? 'Checking CSV…'
                : preview.isSuccess
                  ? 'Preview ready · choose another file'
                  : 'Drop an album CSV here or choose a file'}
          </span>
          <input
            type="file"
            accept=".csv,text/csv"
            aria-label="Choose album CSV file"
            disabled={busy || !formats.data?.some((item) => item.id === format)}
            onChange={(event) => {
              void chooseFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <span className="ds-help">
            Preview only reads the file. Existing albums stay unchanged.
          </span>
        </label>
        {(error || preview.error || commit.error) && (
          <Notice tone="danger">
            {error || preview.error?.message || commit.error?.message}
          </Notice>
        )}
      </div>
      {preview.data && (
        <div className="sec-fill sec-review">
          <p className="ds-help sec-pad" role="status">
            {summary}
          </p>
          <ImportPreviewTable
            key={preview.data.id}
            items={preview.data.items}
            selected={rows}
            onChange={setRows}
            disabled={busy || commit.isSuccess}
            actionable={(item) => item.action === 'new'}
            storageKey="album-import-preview"
            searchValue={(item) =>
              [item.title, ...item.artists, ...item.identifiers].join(' ')
            }
            filterColumn="changes"
            footer={
              <>
                <FilmProviderSelection
                  providers={providers.providers}
                  selected={providers.selected}
                  onChange={providers.setSelected}
                  disabled={busy || commit.isSuccess}
                />
                {providers.isError && (
                  <span role="alert">
                    Could not load metadata providers. Reload before importing.
                  </span>
                )}
                <span className="ds-muted">
                  {jobs
                    ? `Up to ${formatCount(jobs)} metadata jobs for selected new albums only.`
                    : 'Import only. No metadata provider requests.'}{' '}
                  Existing albums are never updated or queued by imports.
                </span>
                <span className="ds-actions ds-toolbar-end">
                  <ConfirmAction
                    variant="primary"
                    confirm={jobs > 5}
                    question={`Import ${formatItemCount(rows.length, ALBUMS)}?`}
                    details={`Queues up to ${formatCount(jobs)} album/provider metadata jobs.`}
                    confirmLabel="Import"
                    disabled={
                      busy ||
                      commit.isSuccess ||
                      !rows.length ||
                      providers.isPending ||
                      providers.isError
                    }
                    onConfirm={() => commit.mutate(jobs > 5)}
                    feedback={
                      currentRun
                        ? importRunFeedback(currentRun)
                        : mutationFeedback(commit, {
                            pending: 'Starting…',
                            success: 'Import started',
                            error: 'Import not confirmed',
                          })
                    }
                  >
                    Import {rows.length} albums
                  </ConfirmAction>
                </span>
              </>
            }
            filters={[
              {
                key: 'new',
                label: 'New',
                matches: (item) => item.action === 'new',
              },
              {
                key: 'imported',
                label: 'Already imported',
                matches: (item) => item.action === 'unchanged',
              },
            ]}
            columns={[
              {
                key: 'title',
                label: 'Album',
                width: 280,
                value: (item) => item.title,
                render: (item) =>
                  item.catalogMediaItemId ? (
                    <SecondaryCell text={item.title}>
                      <DetailLink
                        kind="album"
                        id={item.catalogMediaItemId}
                        className="ds-cell-title"
                      >
                        {item.title}
                      </DetailLink>
                    </SecondaryCell>
                  ) : (
                    <SecondaryCell text={item.title}>
                      {item.title}
                    </SecondaryCell>
                  ),
              },
              {
                key: 'artists',
                label: 'Artists',
                width: 200,
                value: (item) => item.artists.join(', '),
              },
              {
                key: 'added',
                label: 'Added',
                width: 110,
                value: (item) =>
                  item.dateAdded ? Date.parse(item.dateAdded) : null,
                render: (item) => (
                  <SecondaryCell text={item.dateAdded ?? undefined}>
                    {item.dateAdded ? (
                      <time dateTime={item.dateAdded}>
                        {formatDate(item.dateAdded)}
                      </time>
                    ) : (
                      EMPTY_VALUE
                    )}
                  </SecondaryCell>
                ),
              },
              {
                key: 'identifiers',
                label: 'Identifiers',
                width: 160,
                value: (item) =>
                  item.needsIdentification
                    ? 'Needs ID'
                    : item.identifiers.join(', '),
                render: (item) =>
                  item.needsIdentification ? (
                    <Status state="attention">Needs ID</Status>
                  ) : (
                    <SecondaryCell>{item.identifiers.join(', ')}</SecondaryCell>
                  ),
              },
              {
                key: 'changes',
                label: 'Changes',
                width: 140,
                value: (item) =>
                  item.action === 'new' ? 'New album' : 'Unchanged',
              },
              {
                key: 'row',
                label: 'Row',
                width: 70,
                defaultVisible: false,
                align: 'end',
                value: (item) => item.row,
                render: (item) => (
                  <SecondaryCell>{formatCount(item.row + 1)}</SecondaryCell>
                ),
              },
            ]}
          />
          {!preview.data.items.length && (
            <State size="sm" title="No albums to import" />
          )}
          {!!preview.data.warnings.length && (
            <details className="sec-pad">
              <summary>{preview.data.warnings.length} import warnings</summary>
              {preview.data.warnings.map((warning, index) => (
                <p key={index}>{warning}</p>
              ))}
            </details>
          )}
          {currentRun && (
            <div className="sec-notices">
              <Notice>
                <Link
                  href={scopedHref(
                    `/imports?runId=${encodeURIComponent(currentRun.id)}`,
                    'album',
                  )}
                >
                  View import progress
                </Link>
                {jobs > 0 && (
                  <>
                    {' · '}
                    {currentRun.result?.jobBatchId &&
                    currentRun.result.queuedJobs ? (
                      <SubmittedBatchIndicator
                        mediaType="album"
                        batchId={currentRun.result.jobBatchId}
                        name="Album metadata jobs"
                      />
                    ) : (
                      <Link
                        href={scopedHref(
                          `/jobs?batchId=${preview.data.id}`,
                          'album',
                        )}
                      >
                        Metadata jobs
                      </Link>
                    )}
                  </>
                )}
              </Notice>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
