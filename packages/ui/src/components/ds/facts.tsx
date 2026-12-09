import type { MouseEvent, ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { Sparkline } from './trend-chart'

type Item = { label: string; value: ReactNode }

/** A grid of labelled facts: label above, value below. At most six per group. */
export function Facts({ items }: { items: readonly Item[] }) {
  return (
    <dl className="ds-facts">
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** A two-column list of every field: label left, value right. */
export function KeyValues({ items }: { items: readonly Item[] }) {
  return (
    <dl className="ds-kv">
      {items.map((item) => (
        <div key={item.label} className="contents">
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Counts per period, oldest first, and what they show in words. */
export type StatTrend = { values: readonly number[]; label: string }

export type StatItem = {
  label: string
  value: ReactNode
  tone?: 'attention' | 'danger'
  /** A sparkline beside the value. */
  trend?: StatTrend
  /** The figure in full, shown on hover. */
  title?: string
  /** The page the figure comes from. The whole stat opens it in a new tab. */
  href?: string
  /** Internal destination for the workspace-tab gesture. */
  workspaceHref?: string
  /**
   * A place in the app the figure explains, such as the Listening tab of the
   * same detail. A plain click calls `onOpen`; a modified click follows
   * `href`. `label` names the destination.
   */
  open?: { href: string; label: string; onOpen: () => void }
}

/** A click that the browser should handle: a new tab, window or download. */
function modifiedClick(event: MouseEvent<HTMLAnchorElement>) {
  return (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.altKey ||
    event.ctrlKey ||
    event.shiftKey
  )
}

/**
 * Headline figures. Four at most; one may carry a sparkline. A figure taken
 * from another site may link to its page there, and a figure may open the
 * place in the app that explains it; both look like the others.
 */
export function Stats({ items }: { items: readonly StatItem[] }) {
  return (
    <div className="ds-stats">
      {items.map((item) => {
        const content = (
          <>
            <span className="ds-stat-value">
              {item.value}
              {item.trend && (
                <Sparkline
                  values={item.trend.values}
                  label={item.trend.label}
                />
              )}
            </span>
            <span className="ds-stat-label">{item.label}</span>
          </>
        )
        const { open } = item
        if (open)
          return (
            <a
              key={item.label}
              data-workspace-href={open.href}
              data-workspace-label={open.label}
              aria-keyshortcuts="Alt+Enter"
              className="ds-stat"
              data-tone={item.tone}
              href={open.href}
              title={item.title ? `${item.title} ${open.label}` : open.label}
              onClick={(event) => {
                if (modifiedClick(event)) return
                event.preventDefault()
                open.onOpen()
              }}
            >
              {content}
            </a>
          )
        return item.href ? (
          <a
            key={item.label}
            data-workspace-href={item.workspaceHref}
            data-workspace-label={item.workspaceHref ? item.label : undefined}
            aria-keyshortcuts={item.workspaceHref ? 'Alt+Enter' : undefined}
            className="ds-stat"
            data-tone={item.tone}
            href={item.href}
            target="_blank"
            rel="noopener noreferrer"
            title={item.title}
            aria-label={`${item.title ?? `${item.label}.`} Opens in a new tab.`}
          >
            {content}
          </a>
        ) : (
          <div
            key={item.label}
            data-workspace-href={item.workspaceHref}
            data-workspace-label={item.workspaceHref ? item.label : undefined}
            aria-keyshortcuts={item.workspaceHref ? 'Alt+Enter' : undefined}
            tabIndex={item.workspaceHref ? 0 : undefined}
            className="ds-stat"
            data-tone={item.tone}
            title={item.title}
          >
            {content}
          </div>
        )
      })}
    </div>
  )
}

/** A titled block in an overview. `aside` sits at the end of the heading. */
export function Section({
  title,
  mark,
  note,
  aside,
  flush = false,
  busy = false,
  className,
  children,
}: {
  title?: string
  /** A provider's mark before the title. */
  mark?: ReactNode
  note?: ReactNode
  aside?: ReactNode
  flush?: boolean
  /** Its contents are loading. */
  busy?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <section
      className={cn('ds-section', className)}
      data-flush={flush ? '' : undefined}
      aria-busy={busy || undefined}
    >
      {title && (
        <div className="ds-section-head">
          {mark}
          <h3>{title}</h3>
          {note != null && note !== false && (
            <span className="ds-muted">{note}</span>
          )}
          {aside != null && aside !== false && (
            <span className="ds-section-aside">{aside}</span>
          )}
        </div>
      )}
      {children}
    </section>
  )
}
