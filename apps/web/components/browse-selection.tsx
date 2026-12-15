'use client'

import { useState, type MouseEvent, type ReactNode } from 'react'
import { Check, X } from 'lucide-react'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import {
  TableSelectionBar,
  TableSelectionResult,
} from '@repo/ui/components/ui/table'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import type {
  BrowseSelection,
  BrowseSelectionReceipt,
} from '@/hooks/useBrowseSelection'
import { BrowseSelectionCheckbox } from './browse-selection-checkbox'
import {
  BrowseSelectionDialog,
  BrowseSelectionEvidence,
} from './browse-selection-dialog'
import { SubmittedBatchIndicator } from './job-bulk-actions'
import { BrowseSourceActions } from './browse-source-picker'
import { errorMessage } from './lastfm-sync'
import { useDetailInspector } from './detail-inspector-context'
import { ResultLineBar } from './result-line'
import { undoneResultText } from '@/utils/library-playlists'

export { BrowseSelectionDialog, BrowseSelectionEvidence }

export function BrowseSelectAllMatching({
  selection,
  noun,
}: {
  selection: BrowseSelection
  noun?: { one: string; other: string }
}) {
  if (selection.total === undefined) return null
  return (
    <Button
      type="button"
      variant="link"
      disabled={!selection.canSelectMatching}
      onClick={selection.selectMatching}
      title={
        noun
          ? `Select all ${formatItemCount(selection.total, noun)} that match, including rows not loaded yet`
          : undefined
      }
    >
      Select all matching
    </Button>
  )
}

export function BrowseSelectVisible({
  selection,
}: {
  selection: BrowseSelection
}) {
  return (
    <BrowseSelectionCheckbox
      aria-label="Select visible rows"
      checked={selection.all}
      mixed={selection.some}
      disabled={!selection.visible}
      onChange={(event) => selection.setAll(event.target.checked)}
    />
  )
}

export function BrowseSelectRow({
  selection,
  index,
  id,
  title,
}: {
  selection: BrowseSelection
  index: number
  id: string
  title: string
}) {
  return (
    <BrowseSelectionCheckbox
      aria-label={`Select row ${formatCount(index + 1)}, ${title}`}
      checked={selection.has(index, id)}
      onClick={(event) => event.stopPropagation()}
      onChange={(event) =>
        selection.toggle(
          index,
          id,
          'shiftKey' in event.nativeEvent &&
            event.nativeEvent.shiftKey === true,
        )
      }
    />
  )
}

export function BrowseSelectChild({
  selection,
  id,
  title,
}: {
  selection: BrowseSelection
  id: string
  title: string
}) {
  return (
    <BrowseSelectionCheckbox
      aria-label={`Select ${title}`}
      checked={selection.hasChild(id)}
      disabled={selection.matching}
      onClick={(event) => event.stopPropagation()}
      onChange={() => selection.toggleChild(id)}
    />
  )
}

/** Row content remains interactive. Shift or touch range mode claims the tap. */
export function browseSelectableRow(
  selection: BrowseSelection,
  index: number,
  id: string,
) {
  return {
    onClickCapture(event: MouseEvent<HTMLTableRowElement>) {
      const target = event.target
      if (!(target instanceof Element) || target.closest('input.ds-check'))
        return
      if (
        !selection.rangeMode &&
        !event.shiftKey &&
        target.closest('a,button,input,label,select,summary,textarea')
      )
        return
      event.preventDefault()
      event.stopPropagation()
      selection.toggle(index, id, event.shiftKey)
    },
  }
}

function SelectionReceipt({
  receipt,
  identityLabel,
  selection,
  onClose,
}: {
  receipt: BrowseSelectionReceipt
  selection: BrowseSelection
  identityLabel: string
  onClose: () => void
}) {
  const [sourceIndex, setSourceIndex] = useState(-1)
  const source = receipt.sources?.[sourceIndex]
  return (
    <BrowseSelectionDialog title="Selection result" onClose={onClose}>
      <p>{receipt.message}</p>
      {receipt.warnings?.map((warning) => (
        <Notice tone="attention" key={warning}>
          {warning}
        </Notice>
      ))}
      {!!receipt.sources?.length && (
        <label className="ds-selection-form-row">
          Source
          <select
            className="ds-select"
            value={sourceIndex}
            onChange={(event) => setSourceIndex(Number(event.target.value))}
          >
            <option value={-1}>All sources</option>
            {receipt.sources.map(({ label, ids }, index) => (
              <option value={index} key={label}>
                {label} · {formatCount(ids.length)}
              </option>
            ))}
          </select>
        </label>
      )}
      <BrowseSelectionEvidence
        key={sourceIndex}
        label="Affected IDs"
        ids={source?.ids ?? receipt.ids}
        titles={receipt.titles}
        table={receipt.table ?? selection.table}
        identityLabel={receipt.identityLabel ?? identityLabel}
        initiallyOpen
      />
    </BrowseSelectionDialog>
  )
}

type SelectionFooterProps = {
  selection: BrowseSelection
  identityLabel: string
  actions?: ReactNode
  status?: ReactNode
  /** How many selected rows are records in the app, when some are not. */
  records?: number
}

export function BrowseSelectionFooter(props: SelectionFooterProps) {
  const { selection } = props
  if (selection.count === 0 && !selection.receipt) return null
  return <SelectionFooter key={selection.identity} {...props} />
}

/** A detail may open with only the first row above the sticky actions. */
function revealDetailRows(footer: HTMLDivElement | null) {
  const frame = footer?.closest('.inspector-scroll, .app-main')
  const list = footer?.previousElementSibling
  if (
    !footer ||
    !frame ||
    !list?.matches('table') ||
    !footer.closest('.dtl-detail')
  )
    return
  const checked = list.querySelector('tbody input.ds-check:checked')
  if (
    checked &&
    checked.getBoundingClientRect().bottom > footer.getBoundingClientRect().top
  ) {
    const tabs = footer.closest('.dtl-tabs')?.querySelector('[role="tablist"]')
    frame.scrollBy({
      top: Math.max(
        0,
        list.getBoundingClientRect().top -
          frame.getBoundingClientRect().top -
          (tabs?.clientHeight ?? 0),
      ),
    })
  }
}

function SelectionFooter({
  selection,
  identityLabel,
  actions,
  status,
  records,
}: SelectionFooterProps) {
  const { total, count, receipt } = selection
  const inspector = useDetailInspector()
  const playlist = receipt?.playlist
  const [dialog, setDialog] = useState<'receipt' | 'ids'>()
  const [evidence, setEvidence] = useState<
    { ids: string[] } | { error: string }
  >()
  const close = () => setDialog(undefined)
  async function inspect() {
    setEvidence(undefined)
    setDialog('ids')
    try {
      setEvidence({ ids: await selection.resolve() })
    } catch (failure) {
      setEvidence({
        error: errorMessage(failure, 'Could not resolve the selected IDs.'),
      })
    }
  }
  const recordCount = records ?? count
  const recommendationCount = count - recordCount
  const label =
    recommendationCount > 0
      ? `${formatItemCount(recordCount, { one: 'track', other: 'tracks' })} selected`
      : `${formatCount(count)} selected`
  const recommendationLabel =
    recommendationCount > 0
      ? `${formatItemCount(recommendationCount, { one: 'recommendation', other: 'recommendations' })} selected`
      : undefined
  const announcement =
    recommendationLabel && recordCount > 0
      ? `${label} · ${recommendationLabel}`
      : (recommendationLabel ?? label)
  return (
    <div className="ds-selection-footer" ref={revealDetailRows}>
      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
      {count > 0 ? (
        <TableSelectionBar>
          {recordCount > 0 && (
            <Button
              type="button"
              title="Inspect selected rows and IDs"
              onClick={() => void inspect()}
            >
              {label}
            </Button>
          )}
          {recommendationLabel && <span>{recommendationLabel}</span>}
          {selection.canRange && (
            <Button
              type="button"
              aria-pressed={selection.rangeMode}
              title="Choose the other end of the range"
              onClick={selection.toggleRangeMode}
            >
              {selection.rangeMode ? 'Cancel range' : 'Select range'}
            </Button>
          )}
          {selection.offerMatching && total !== undefined && (
            <Button
              type="button"
              className="ds-selectbar-offer"
              onClick={selection.selectMatching}
            >
              Select all {formatCount(total)} matching
            </Button>
          )}
          {status}
          <span className="ds-actions ds-selection-actions">
            <BrowseSourceActions
              selection={selection}
              identityLabel={identityLabel}
              records={records}
            />
            {actions}
            <Button
              type="button"
              icon
              aria-label="Clear selection"
              title="Clear selection"
              onClick={selection.clear}
            >
              <X className="ds-i" aria-hidden="true" />
            </Button>
          </span>
        </TableSelectionBar>
      ) : receipt && playlist ? (
        <ResultLineBar
          key={receipt.message}
          text={receipt.message}
          undone={false}
          follow={
            inspector
              ? {
                  label: 'Open playlist',
                  onSelect: () =>
                    inspector.open({
                      kind: 'library-playlist',
                      id: playlist.id,
                    }),
                }
              : undefined
          }
          onDetails={() => setDialog('receipt')}
          undo={async () => {
            const message = await playlist.undo()
            selection.complete({
              ids: receipt.ids,
              message: message ?? undoneResultText(receipt.message),
            })
          }}
          onDismiss={selection.dismissReceipt}
        />
      ) : (
        receipt && (
          <TableSelectionBar>
            <TableSelectionResult
              icon={<Check className="ds-i" aria-hidden="true" />}
            >
              {receipt.message}
            </TableSelectionResult>
            <span className="ds-actions ds-selection-actions">
              {receipt.batchId && (
                <SubmittedBatchIndicator
                  batchId={receipt.batchId}
                  name="Source requests"
                />
              )}
              <Button type="button" onClick={() => setDialog('receipt')}>
                View details
              </Button>
              <Button
                type="button"
                icon
                aria-label="Dismiss"
                onClick={selection.dismissReceipt}
              >
                <X className="ds-i" aria-hidden="true" />
              </Button>
            </span>
          </TableSelectionBar>
        )
      )}
      {selection.rangeMode && (
        <p className="ds-selection-hint" role="status">
          Tap the last row of the range.
        </p>
      )}
      {dialog === 'ids' && (
        <BrowseSelectionDialog title={label} onClose={close}>
          {evidence ? (
            'ids' in evidence ? (
              <BrowseSelectionEvidence
                label="Selected IDs"
                ids={evidence.ids}
                table={selection.table}
                identityLabel={identityLabel}
                initiallyOpen
              />
            ) : (
              <>
                <Notice tone="danger">{evidence.error}</Notice>
                <div className="ds-selection-form-actions">
                  <Button type="button" onClick={() => void inspect()}>
                    Retry
                  </Button>
                </div>
              </>
            )
          ) : (
            <p role="status">Reading selected IDs…</p>
          )}
        </BrowseSelectionDialog>
      )}
      {dialog === 'receipt' && receipt && (
        <SelectionReceipt
          receipt={receipt}
          selection={selection}
          identityLabel={identityLabel}
          onClose={close}
        />
      )}
    </div>
  )
}
