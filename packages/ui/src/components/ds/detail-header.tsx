import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'
import { FactFigure, type StatItem } from './facts'

/**
 * The one header for every item: small artwork beside the kind, title,
 * creator, one line of facts and headline figures, and the item's service
 * logos on a line of their own; then one action row across the whole header.
 * The row starts with the play pair (`play`), then the item's own actions
 * (`actions`), such as Add to playlist or Watched, with More last. The
 * artwork is 72px in the drawer, 96px on a standalone page (inside
 * `.ds-page`) and 56px on a phone; the title is 18px, or 22px on the page.
 */
export function DetailHeader({
  art,
  kind,
  title,
  by,
  facts = [],
  scrollFactsLabel,
  figures = [],
  play,
  links,
  actions,
  headingLevel = 2,
  className,
}: {
  art?: ReactNode
  kind: string
  title: ReactNode
  by?: ReactNode
  facts?: readonly ReactNode[]
  /** Keep all facts and figures on one keyboard-scrollable line with this group name. */
  scrollFactsLabel?: string
  /** Headline figures, after the facts on the same line. */
  figures?: readonly StatItem[]
  play?: ReactNode
  links?: ReactNode
  actions?: ReactNode
  headingLevel?: 1 | 2
  className?: string
}) {
  const Heading = headingLevel === 1 ? 'h1' : 'h2'
  const shown = facts.filter(
    (fact) => fact != null && fact !== false && fact !== '',
  )
  const hasArt = art != null && art !== false
  const hasPlay = play != null && play !== false
  const hasActions = actions != null && actions !== false
  return (
    <header
      className={cn('ds-detail-head', className)}
      data-art={hasArt ? undefined : 'none'}
    >
      {hasArt && <div className="ds-detail-art">{art}</div>}
      <div className="ds-detail-text">
        <div className="ds-kicker">{kind}</div>
        <Heading className="ds-detail-title">{title}</Heading>
        {by != null && by !== false && <div className="ds-detail-by">{by}</div>}
        {shown.length + figures.length > 0 && (
          <div
            className="ds-detail-facts"
            role={scrollFactsLabel ? 'group' : undefined}
            aria-label={scrollFactsLabel}
            tabIndex={scrollFactsLabel ? 0 : undefined}
          >
            {shown.map((fact, index) => (
              <span key={index}>{fact}</span>
            ))}
            {figures.map((figure) => (
              <FactFigure key={figure.label} item={figure} />
            ))}
          </div>
        )}
        {links != null && links !== false && (
          <div className="ds-detail-links">{links}</div>
        )}
      </div>
      {(hasPlay || hasActions) && (
        <div className="ds-detail-actions">
          {play}
          {actions}
        </div>
      )}
    </header>
  )
}

/** Pushes the actions after it to the end of the header's action row. */
export function DetailActionsSpacer() {
  return <span className="ds-spacer" />
}
