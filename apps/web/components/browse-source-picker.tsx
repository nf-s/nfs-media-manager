'use client'

import { useId, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Layers, RefreshCw } from 'lucide-react'
import {
  BrowseSourcePreviewInputSchema,
  BrowseSourcePreviewSchema,
  BrowseSourceQueueInputSchema,
  BrowseSourceQueueSchema,
  BrowseSourceTargetSchema,
  type BrowseSourceAction,
  type BrowseSourcePreview,
  type BrowseSourcePreviewInput,
  type BrowseSourceTarget,
} from '@repo/schemas/browse-sources'
import type { BrowseSelectionTable } from '@repo/schemas/browse-selection'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import { fetchApiData } from '@/utils/api'
import { submitBrowseSources } from '@/utils/browse-source-queue'
import { BrowseSelectionCheckbox } from './browse-selection-checkbox'
import {
  BrowseSelectionDialog,
  BrowseSelectionEvidence,
} from './browse-selection-dialog'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'

type SourcePicker = {
  action: BrowseSourceAction
  table: BrowseSourceTarget
  label: string
  title: string
  identityLabel: string
  evidenceTable: BrowseSelectionTable
  noun: { one: string; other: string }
}

const resources = {
  tracks: { one: 'track', other: 'tracks' },
  albums: { one: 'album', other: 'albums' },
  artists: { one: 'artist', other: 'artists' },
  films: { one: 'film', other: 'films' },
  mixes: { one: 'mix', other: 'mixes' },
  'albums/collections': { one: 'collection', other: 'collections' },
}

const playlistNoun = { one: 'playlist', other: 'playlists' }

function pickersFor(
  table: BrowseSelectionTable,
  identityLabel: string,
): SourcePicker[] {
  const target = BrowseSourceTargetSchema.safeParse(table).data
  if (!target) return []
  switch (target) {
    case 'tracks/playlists':
    case 'albums/playlists':
    case 'films/playlists':
    case 'mixes/playlists': {
      const evidenceTable =
        target === 'tracks/playlists'
          ? 'tracks'
          : target === 'albums/playlists'
            ? 'albums'
            : target === 'films/playlists'
              ? 'films'
              : 'mixes'
      const items: SourcePicker = {
        action: 'members',
        table: target,
        label: 'Scrape items…',
        title: 'Scrape playlist items',
        identityLabel: 'Title',
        evidenceTable,
        noun: resources[evidenceTable],
      }
      if (target === 'tracks/playlists' || target === 'albums/playlists')
        return [
          {
            action: 'sync',
            table: target,
            label: 'Sync…',
            title: 'Sync playlists',
            identityLabel,
            evidenceTable: target,
            noun: playlistNoun,
          },
          ...(target === 'albums/playlists'
            ? pickersFor('albums/collections', 'Collection').map((picker) => ({
                ...picker,
                label: 'Scrape collections…',
              }))
            : []),
          items,
        ]
      return [items]
    }
    default: {
      const refresh = target === 'mixes'
      const noun = resources[target]
      return [
        {
          action: 'scrape',
          table: target,
          label: refresh ? 'Refresh station metadata…' : 'Scrape…',
          title: refresh ? 'Refresh station metadata' : `Scrape ${noun.other}`,
          identityLabel,
          evidenceTable: target,
          noun,
        },
      ]
    }
  }
}

function SourcePickerBody({
  picker,
  preview,
  request,
  selection,
  onClose,
  onPending,
}: {
  picker: SourcePicker
  preview: BrowseSourcePreview
  request: BrowseSourcePreviewInput
  selection: BrowseSelection
  onClose: () => void
  onPending: (pending: boolean) => void
}) {
  const { apiBaseUrl } = useConfig()
  const sourcePrefix = useId()
  const [evidenceId, setEvidenceId] = useState<string>()
  const eligible = preview.sources.filter((source) => source.ids.length > 0)
  const [checked, setChecked] = useState(
    () => new Set(eligible.map(({ id }) => id)),
  )
  const chosen = eligible.filter(({ id }) => checked.has(id))
  const uniqueCount = new Set(chosen.flatMap(({ ids }) => ids)).size
  const totalRequests = chosen.reduce((total, { ids }) => total + ids.length, 0)
  const { noun } = picker
  const source = preview.sources.find(({ id }) => id === evidenceId)
  const count = formatItemCount(preview.ids.length, noun)
  const members = picker.action === 'members'
  const queue = useMutation({
    mutationFn: () =>
      submitBrowseSources(
        request,
        chosen.map(({ id, ids }) => ({ id, ids })),
        (input) =>
          fetchApiData(
            apiBaseUrl,
            '/api/v1/browse-sources/queue',
            BrowseSourceQueueSchema,
            {
              method: 'POST',
              body: JSON.stringify(BrowseSourceQueueInputSchema.parse(input)),
            },
          ),
      ),
    onMutate: () => onPending(true),
    onSettled: () => onPending(false),
    onSuccess: (receipt) => {
      const touched = new Set(receipt.sources.flatMap(({ ids }) => ids))
      const queuedRequests = receipt.sources.reduce(
        (total, { ids }) => total + ids.length,
        0,
      )
      selection.complete({
        batchId: receipt.sources.some((source) => source.jobIds.length)
          ? receipt.batchId
          : undefined,
        message: `${formatItemCount(queuedRequests, { one: 'source request', other: 'source requests' })} for ${formatItemCount(touched.size, noun)}`,
        ids: preview.ids.filter((id) => touched.has(id)),
        titles: preview.titles,
        table: picker.evidenceTable,
        identityLabel: picker.identityLabel,
        sources: receipt.sources.map(({ id, ids }) => ({
          label: preview.sources.find((entry) => entry.id === id)?.label ?? id,
          ids,
        })),
        warnings: receipt.warnings,
      })
      onClose()
    },
  })
  const all = eligible.length > 0 && chosen.length === eligible.length
  const disabled = queue.isPending
  return (
    <>
      <p>
        {members
          ? `${count} across ${formatItemCount(request.ids.length, playlistNoun)} · shared items counted once`
          : `${count} selected`}
      </p>
      {members && (
        <BrowseSelectionEvidence
          label="Selected playlists"
          ids={request.ids}
          table={picker.table}
          identityLabel="Playlist"
        />
      )}
      <label className="ds-checkrow">
        <BrowseSelectionCheckbox
          checked={all}
          mixed={!all && chosen.length > 0}
          disabled={disabled || eligible.length === 0}
          onChange={(event) =>
            setChecked(
              new Set(
                event.currentTarget.checked ? eligible.map(({ id }) => id) : [],
              ),
            )
          }
        />
        All eligible sources
      </label>
      <div className="ds-selection-source-list">
        {preview.sources.map((entry, index) => {
          const inputId = `${sourcePrefix}-${index}`
          return (
            <div className="ds-selection-source" key={entry.id}>
              <BrowseSelectionCheckbox
                id={inputId}
                checked={checked.has(entry.id)}
                disabled={disabled || !entry.ids.length}
                onChange={(event) => {
                  const next = new Set(checked)
                  if (event.currentTarget.checked) next.add(entry.id)
                  else next.delete(entry.id)
                  setChecked(next)
                }}
              />
              <label htmlFor={inputId}>
                <b>{entry.label}</b>
                <small>{entry.description}</small>
              </label>
              <Button
                type="button"
                variant="link"
                size="xs"
                aria-label={`Inspect eligible IDs for ${entry.label}`}
                onClick={() => setEvidenceId(entry.id)}
              >
                {formatCount(entry.ids.length)} eligible
              </Button>
            </div>
          )
        })}
      </div>
      <p role="status">
        {formatItemCount(totalRequests, {
          one: 'source request',
          other: 'source requests',
        })}{' '}
        across {formatItemCount(uniqueCount, noun)}
        {uniqueCount < preview.ids.length
          ? ` · ${formatCount(preview.ids.length - uniqueCount)} skipped`
          : null}
      </p>
      <BrowseSelectionEvidence
        key={source?.id ?? 'all'}
        label={
          source
            ? `Eligible IDs · ${source.label}`
            : members
              ? 'Playlist item IDs'
              : 'Selected IDs'
        }
        ids={source?.ids ?? preview.ids}
        titles={preview.titles}
        table={picker.evidenceTable}
        identityLabel={picker.identityLabel}
        initiallyOpen={source !== undefined}
      />
      {source && (
        <Button
          type="button"
          variant="link"
          size="xs"
          onClick={() => setEvidenceId(undefined)}
        >
          Show all selected IDs
        </Button>
      )}
      {queue.isError && (
        <Notice tone="danger">
          {errorMessage(queue.error, 'Could not queue the requests.')}
        </Notice>
      )}
      <div className="ds-selection-form-actions">
        <Button type="button" disabled={disabled} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="primary"
          disabled={disabled || totalRequests === 0}
          feedback={mutationFeedback(queue, {
            pending: 'Queuing…',
            success: 'Queued',
          })}
          onClick={() => queue.mutate()}
        >
          Queue{' '}
          {formatItemCount(totalRequests, {
            one: 'request',
            other: 'requests',
          })}
        </Button>
      </div>
    </>
  )
}

function SourcePickerDialog({
  picker,
  selection,
  onClose,
}: {
  picker: SourcePicker
  selection: BrowseSelection
  onClose: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const instanceId = useId()
  const [pending, setPending] = useState(false)
  const source = useQuery({
    queryKey: ['browse-source-preview', instanceId],
    queryFn: async ({ signal }) => {
      const ids = await selection.resolve()
      const request = BrowseSourcePreviewInputSchema.parse({
        target: picker.table,
        action: picker.action,
        ids,
        libraryScope: selection.catalogScope?.libraryScope,
        catalogScope: selection.catalogScope,
      })
      const preview = await fetchApiData(
        apiBaseUrl,
        '/api/v1/browse-sources/preview',
        BrowseSourcePreviewSchema,
        {
          method: 'POST',
          body: JSON.stringify(request),
          signal,
        },
      )
      return { preview, request }
    },
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })
  return (
    <BrowseSelectionDialog
      title={picker.title}
      onClose={onClose}
      pending={pending}
    >
      {source.data ? (
        <SourcePickerBody
          picker={picker}
          {...source.data}
          selection={selection}
          onClose={onClose}
          onPending={setPending}
        />
      ) : source.isError ? (
        <>
          <Notice tone="danger">
            {errorMessage(source.error, 'Could not read available sources.')}
          </Notice>
          <div className="ds-selection-form-actions">
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => void source.refetch()}
            >
              Retry
            </Button>
          </div>
        </>
      ) : (
        <p role="status">Checking sources…</p>
      )}
    </BrowseSelectionDialog>
  )
}

export function BrowseSourceActions({
  selection,
  identityLabel,
  records,
}: {
  selection: BrowseSelection
  identityLabel: string
  /** How many selected rows are records in the app, when some are not. */
  records?: number
}) {
  const [current, setCurrent] = useState<SourcePicker>()
  const none = records === 0
  return (
    <>
      {pickersFor(selection.table, identityLabel).map((picker) => {
        const Icon = picker.action === 'members' ? Layers : RefreshCw
        return (
          <Button
            key={picker.action}
            type="button"
            disabled={none}
            onClick={() => setCurrent(picker)}
            title={
              none
                ? 'Rows not in the app cannot be scraped.'
                : picker.action === 'members'
                  ? 'Scrape the items in the selected playlists'
                  : undefined
            }
          >
            <Icon className="ds-i" aria-hidden="true" />
            {picker.label}
          </Button>
        )
      })}
      {current && (
        <SourcePickerDialog
          picker={current}
          onClose={() => setCurrent(undefined)}
          selection={selection}
        />
      )}
    </>
  )
}
