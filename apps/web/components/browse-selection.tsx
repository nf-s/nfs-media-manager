'use client'

import { useState, type MouseEvent, type ReactNode } from 'react'
import { Check, X } from 'lucide-react'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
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
import { BrowseSourceActions } from './browse-source-picker'
import { errorMessage } from './lastfm-sync'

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
      focus={selection.shouldFocusRow(index)}
      onFocus={selection.clearRowFocus}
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

export type BrowseSelectionNavigation = {
  onGoToRow: (index: number) => void
  identityLabel: string
}

function GoToRow({
  first,
  total,
  onGoToRow,
  onClose,
}: {
  first: number
  total: number
  onGoToRow: (index: number) => void
  onClose: () => void
}) {
  const [row, setRow] = useState(String(first + 1))
  return (
    <BrowseSelectionDialog title="Go to row" onClose={onClose}>
      <form
        className="ds-selection-jump"
        onSubmit={(event) => {
          event.preventDefault()
          const position = Number(row)
          if (!Number.isInteger(position) || position < 1 || position > total)
            return
          onGoToRow(position - 1)
          onClose()
        }}
      >
        <label className="ds-selection-form-row">
          Row
          <Input
            aria-label="Row number"
            type="number"
            inputMode="numeric"
            min={1}
            max={total}
            required
            autoFocus
            value={row}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setRow(event.target.value)}
          />
          <span>of {formatCount(total)}</span>
        </label>
        <div className="ds-selection-form-actions">
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary">
            Go to row
          </Button>
        </div>
      </form>
    </BrowseSelectionDialog>
  )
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

export function BrowseSelectionFooter({
  selection,
  onGoToRow,
  identityLabel,
  actions,
  status,
  hasResult = false,
}: BrowseSelectionNavigation & {
  selection: BrowseSelection
  actions?: ReactNode
  status?: ReactNode
  /** A caller renders its own result below this footer when the selection clears. */
  hasResult?: boolean
}) {
  return (
    <SelectionFooter
      key={selection.identity}
      {...{ selection, onGoToRow, identityLabel, actions, status, hasResult }}
    />
  )
}

function SelectionFooter({
  selection,
  onGoToRow,
  identityLabel,
  actions,
  status,
  hasResult,
}: BrowseSelectionNavigation & {
  selection: BrowseSelection
  actions?: ReactNode
  status?: ReactNode
  hasResult: boolean
}) {
  const { visible, total, count, receipt } = selection
  const [dialog, setDialog] = useState<'jump' | 'receipt' | 'ids'>()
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
  const label = `${formatCount(count)} selected`
  return (
    <div className="ds-selection-footer">
      <span className="sr-only" aria-live="polite">
        {label}
      </span>
      <div className="ds-selection-position">
        <span>
          {visible
            ? `Rows ${formatCount(visible[0] + 1)}–${formatCount(visible[1] + 1)}${total === undefined ? '' : ` of ${formatCount(total)}`}`
            : '0 rows'}
        </span>
        <Button
          type="button"
          variant="link"
          size="xs"
          disabled={!total}
          onClick={() => setDialog('jump')}
        >
          Go to row
        </Button>
      </div>
      {count > 0 ? (
        <TableSelectionBar>
          <Button
            type="button"
            title="Inspect selected rows and IDs"
            onClick={() => void inspect()}
          >
            {label}
          </Button>
          <Button
            type="button"
            aria-pressed={selection.rangeMode}
            disabled={!selection.canRange}
            title="Choose the other end of the range"
            onClick={selection.toggleRangeMode}
          >
            {selection.rangeMode ? 'Cancel range' : 'Select range'}
          </Button>
          {selection.offerMatching && total !== undefined && (
            <Button
              type="button"
              className="ds-selection-offer"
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
      ) : receipt ? (
        <TableSelectionBar>
          <TableSelectionResult
            icon={<Check className="ds-i" aria-hidden="true" />}
          >
            {receipt.message}
          </TableSelectionResult>
          <span className="ds-actions ds-selection-actions">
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
      ) : (
        !hasResult && (
          <p className="ds-selection-hint">
            Tick a row, then Shift-click another or use Select range.
          </p>
        )
      )}
      {selection.rangeMode && (
        <p className="ds-selection-hint" role="status">
          Tap the last row of the range, or use Go to row to reach it.
        </p>
      )}
      {dialog === 'jump' && total !== undefined && (
        <GoToRow
          first={visible?.[0] ?? 0}
          total={total}
          onGoToRow={(index) => {
            selection.focusRow(index)
            onGoToRow(index)
          }}
          onClose={close}
        />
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
