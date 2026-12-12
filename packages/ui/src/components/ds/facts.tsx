import type { MouseEvent, ReactNode } from 'react'
import { cn } from '../../lib/utils'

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

export type StatItem = {
  label: string
  value: ReactNode
  tone?: 'attention' | 'danger'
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
  /**
   * In a detail header's facts line the label leads, as in "Last played
   * 2 Dec 2026"; otherwise the value does, as in "412 scrobbles".
   */
  labelFirst?: boolean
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
 * One figure as a link to the place in the app that explains it, a link to
 * the site it comes from, or plain text when it has neither. `name` is read
 * out before "Opens in a new tab." when the figure has no title.
 */
function Figure({
  item,
  className,
  plain: Plain,
  name,
  children,
}: {
  item: StatItem
  className: string
  plain: 'div' | 'span'
  name: string
  children: ReactNode
}) {
  const { open } = item
  if (open)
    return (
      <a
        className={className}
        data-workspace-href={open.href}
        data-workspace-label={open.label}
        aria-keyshortcuts="Alt+Enter"
        data-tone={item.tone}
        href={open.href}
        title={item.title ? `${item.title} ${open.label}` : open.label}
        onClick={(event) => {
          if (modifiedClick(event)) return
          event.preventDefault()
          open.onOpen()
        }}
      >
        {children}
      </a>
    )
  const workspace = item.workspaceHref
    ? {
        'data-workspace-href': item.workspaceHref,
        'data-workspace-label': item.label,
        'aria-keyshortcuts': 'Alt+Enter',
      }
    : {}
  return item.href ? (
    <a
      className={className}
      {...workspace}
      data-tone={item.tone}
      href={item.href}
      target="_blank"
      rel="noopener noreferrer"
      title={item.title}
      aria-label={`${item.title ?? name} Opens in a new tab.`}
    >
      {children}
    </a>
  ) : (
    <Plain
      className={className}
      {...workspace}
      tabIndex={item.workspaceHref ? 0 : undefined}
      data-tone={item.tone}
      title={item.title}
    >
      {children}
    </Plain>
  )
}

/**
 * Headline figures. Four at most. A figure taken from another site may link
 * to its page there, and a figure may open the place in the app that
 * explains it; both look like the others.
 */
export function Stats({ items }: { items: readonly StatItem[] }) {
  return (
    <div className="ds-stats">
      {items.map((item) => (
        <Figure
          key={item.label}
          item={item}
          className="ds-stat"
          plain="div"
          name={`${item.label}.`}
        >
          <span className="ds-stat-value">{item.value}</span>
          <span className="ds-stat-label">{item.label}</span>
        </Figure>
      ))}
    </div>
  )
}

/** A label at the start of a phrase: its first letter in capitals. */
function leading(label: string) {
  return label.charAt(0).toUpperCase() + label.slice(1)
}

/**
 * One headline figure as a phrase in a detail header's facts line, such as
 * "412 scrobbles" or "Last played 2 Dec 2026", with the same links as a
 * `Stats` figure. The trend is on the Listening tab.
 */
export function FactFigure({ item }: { item: StatItem }) {
  return (
    <Figure
      item={item}
      className="ds-fact-figure"
      plain="span"
      name={`${leading(item.label)}.`}
    >
      {item.labelFirst ? (
        <>
          {leading(item.label)} {item.value}
        </>
      ) : (
        <>
          {item.value} {item.label}
        </>
      )}
    </Figure>
  )
}

/** A titled block in an overview. `aside` sits at the end of the heading. */
export function Section({
  title,
  mark,
  note,
  aside,
  flush = false,
  group = false,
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
  /** Split a Browse list or grid before a new group of results. */
  group?: boolean
  /** Its contents are loading. */
  busy?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <section
      className={cn('ds-section', className)}
      data-group={group ? '' : undefined}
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
