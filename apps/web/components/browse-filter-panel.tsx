'use client'

import { useResultAction } from './result-feedback'
import { useBackgroundDialog } from '@/hooks/use-background-dialog'
import {
  createContext,
  useContext,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, SlidersHorizontal, X } from 'lucide-react'
import {
  Button,
  ButtonFeedbackLabel,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { Count } from '@repo/ui/components/ds/pill'
import { gridDensities, type GridDensity } from '@/utils/media-grid'
import { ActionMenu } from './action-menu'
import { ResultLineSlot } from './result-line'

const FilterPanelVisibility = createContext(true)
const FilterPanelClose = createContext<(() => void) | undefined>(undefined)

export function useCloseFilterPanel() {
  return useContext(FilterPanelClose)
}

export function useFilterPanelVisible() {
  return useContext(FilterPanelVisibility)
}

export function FilterPanelSection({
  title,
  icon,
  count,
  defaultOpen = false,
  onToggle,
  feedback,
  children,
}: {
  title: string
  icon: ReactNode
  count?: number
  defaultOpen?: boolean
  /** Told when the section opens or closes, to load its content on demand. */
  onToggle?: (open: boolean) => void
  feedback?: ButtonFeedback
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <details
      className="browse-disclosure"
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open)
        onToggle?.(event.currentTarget.open)
      }}
    >
      <summary
        data-feedback={feedback?.phase}
        aria-label={
          feedback
            ? `${feedback.label} · ${title}${count ? ` · ${count}` : ''}`
            : undefined
        }
        aria-busy={feedback?.phase === 'pending' || undefined}
        aria-live={feedback ? 'polite' : undefined}
        title={feedback?.label}
      >
        {icon}
        {feedback ? (
          <ButtonFeedbackLabel feedback={feedback}>
            <span>{title}</span>
          </ButtonFeedbackLabel>
        ) : (
          <span>{title}</span>
        )}
        {Boolean(count) && <Count>{count}</Count>}
        <ChevronDown
          className="ds-i browse-disclosure-chevron"
          data-size="sm"
          aria-hidden
        />
      </summary>
      <div className="browse-disclosure-body">{children}</div>
    </details>
  )
}

/**
 * The shared drawer, a bottom sheet on phones. `wide` is the wide Filters
 * drawer; `inspector` is the shared drawer at the inspector's width, with
 * `bodyClassName` in place of the padded body. `label` names the dialog in
 * place of its title.
 */
export function FilterDialog({
  id,
  open,
  title = 'Filters and view',
  closeLabel = 'Close filters',
  wide = false,
  inspector = false,
  label,
  bodyClassName = 'ds-inspector-body browse-drawer-body',
  children,
  onClose,
  pending = false,
  pendingLabel = 'Saving match…',
}: {
  id?: string
  open: boolean
  title?: string
  closeLabel?: string
  wide?: boolean
  inspector?: boolean
  label?: string
  bodyClassName?: string
  children: ReactNode
  onClose: () => void
  pending?: boolean
  pendingLabel?: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useBackgroundDialog(dialog, pending, pendingLabel, undefined, open)

  return createPortal(
    <dialog
      id={id}
      ref={dialog}
      className={inspector ? 'sec-drawer' : 'sec-drawer browse-drawer'}
      data-wide={wide || undefined}
      aria-label={label}
      aria-labelledby={label ? undefined : titleId}
      onCancel={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
      onClick={(event) => {
        event.stopPropagation()
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="ds-inspector">
        <div className="ds-inspector-bar">
          <h2 id={titleId} className="browse-drawer-title">
            {title}
          </h2>
          <Button
            type="button"
            variant="ghost"
            icon
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X className="ds-i" aria-hidden />
          </Button>
        </div>
        <div className={bodyClassName}>
          <FilterPanelVisibility.Provider value={open}>
            <FilterPanelClose.Provider value={onClose}>
              {children}
            </FilterPanelClose.Provider>
          </FilterPanelVisibility.Provider>
        </div>
        {open && <ResultLineSlot place="panel" />}
      </div>
    </dialog>,
    document.body,
  )
}

/** A grid with no other view settings needs only the size choices. */
export function GridSizePicker({
  value,
  onChange,
}: {
  value: GridDensity
  onChange: (density: GridDensity) => void
}) {
  return (
    <ActionMenu
      label="Grid size"
      className="dtl-more-pop"
      items={[
        {
          group: 'Grid size',
          choices: gridDensities.map((density) => ({
            label: density.charAt(0).toUpperCase() + density.slice(1),
            checked: density === value,
            onSelect: () => onChange(density),
          })),
        },
      ]}
      trigger={(trigger) => (
        <Button type="button" size="xs" {...trigger}>
          Grid size
          <ChevronDown className="ds-i" data-size="sm" aria-hidden />
        </Button>
      )}
    />
  )
}

/**
 * The one button for everything a list keeps off its toolbar: filters,
 * columns and grid size. It is named Filters on a Browse page. With `short`,
 * as inside a detail, and on every phone it is the icon with the number of
 * filters that are on.
 */
export default function BrowseFilterPanel({
  count,
  short = false,
  children,
}: {
  count: number
  short?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const id = useId()
  const name =
    count > 0
      ? `Filters, columns and grid size, ${count} ${count === 1 ? 'filter' : 'filters'} on`
      : 'Filters, columns and grid size'
  const filters = useResultAction('filters')
  return (
    <>
      <Button
        type="button"
        data-filters={short ? 'short' : 'full'}
        feedback={filters.feedback}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={name}
        title={name}
        onClick={() => {
          setMounted(true)
          setOpen(true)
        }}
      >
        <SlidersHorizontal className="ds-i" data-size="sm" aria-hidden />
        <span>{count > 0 ? `Filters · ${count}` : 'Filters'}</span>
        {count > 0 && <Count>{count}</Count>}
      </Button>
      {mounted && (
        <FilterDialog id={id} open={open} onClose={() => setOpen(false)}>
          {children}
        </FilterDialog>
      )}
    </>
  )
}
