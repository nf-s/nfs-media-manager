'use client'

import {
  Fragment,
  useEffect,
  useState,
  type ReactNode,
  type UIEvent,
} from 'react'
import { Card, CardTitle } from '@repo/ui/components/ds/card'
import { List, ListRow, RowTitle } from '@repo/ui/components/ds/list-row'
import { Skeleton, State } from '@repo/ui/components/ds/feedback'
import {
  cardGrid,
  nestedViewKey,
  readNestedView,
  type BrowseView,
  type GridDensity,
} from '@/utils/media-grid'
import type { DetailTarget } from '@/utils/detail-inspector'
import { BrowseCardGrid } from './browse-items'
import { DetailLink } from './detail-link'
import {
  MediaArt,
  MediaThumb,
  artworkRatio,
  type ArtworkKind,
} from './media-artwork'

type CardView = Exclude<BrowseView, 'table'>
type ArtworkType = 'album' | 'film' | 'subscription'

/**
 * The view chosen for a nested list, kept in browser storage per `scope`.
 * `fallback` is the list's default (see `defaultBrowseView`); a view stored
 * under the earlier defaults is discarded once (`readNestedView`).
 */
export function useNestedMediaView(
  scope: string,
  fallback: BrowseView = 'table',
) {
  const key = nestedViewKey(scope)
  const [saved, setSaved] = useState<{ key: string; view: BrowseView } | null>(
    null,
  )
  useEffect(() => {
    try {
      setSaved({
        key,
        view: readNestedView(window.localStorage, scope, fallback),
      })
    } catch {
      // The view can still change when browser storage is unavailable.
    }
  }, [key, scope, fallback])
  const view = saved?.key === key ? saved.view : fallback
  function changeView(view: BrowseView) {
    setSaved({ key, view })
    try {
      window.localStorage.setItem(key, view)
    } catch {
      // Keep the choice for this mount.
    }
  }
  return [view, changeView] satisfies [BrowseView, (view: BrowseView) => void]
}

export type NestedMediaWindow<Item> = {
  slots: readonly { index: number; item: Item | null | undefined }[]
  total: number
  hasTotal?: boolean
  padTop: number
  height: number
  rowHeight: number
  columns: number
  density: GridDensity
  gap: number
  /** Whether a Browse List here has compact rows (`useVirtualTable`). */
  compactList?: boolean
  scroller: (element: HTMLDivElement | null) => void
  onScroll: (event: UIEvent<HTMLDivElement>) => void
}

export type MediaGroup = { start: number; heading: ReactNode }

/** Split the loaded slots without changing their global selection and playback indices. */
export function groupedWindows<Item>(
  window: NestedMediaWindow<Item>,
  groups: MediaGroup[],
) {
  const starts =
    groups[0]?.start === 0 ? groups : [{ start: 0, heading: null }, ...groups]
  return starts.map(({ start, heading }, i) => {
    const end = starts[i + 1]?.start ?? window.total
    const slots = window.slots.filter(
      ({ index }) => index >= start && index < end,
    )
    const first = slots[0]?.index ?? end
    const columns = window.columns
    const offset = first - start
    const height = Math.ceil((end - start) / columns) * window.rowHeight
    const padTop = Math.floor(offset / columns) * window.rowHeight
    const padBottom =
      height -
      padTop -
      Math.ceil(((offset % columns) + slots.length) / columns) *
        window.rowHeight
    return {
      start,
      heading,
      offset: offset % columns,
      slice: { ...window, slots, height, padTop, padBottom },
    }
  })
}

/** The artwork shape and placeholder for an item kind in a nested list. */
function artworkKind(
  kind: DetailTarget['kind'],
  mediaType: ArtworkType,
): ArtworkKind {
  if (kind === 'collection' || kind === 'library-playlist') return 'playlist'
  if (mediaType === 'subscription' || kind === 'subscription') return 'video'
  if (mediaType === 'film' || kind === 'film') return 'film'
  switch (kind) {
    case 'track':
    case 'playlist':
    case 'artist':
    case 'person':
      return kind
    default:
      return 'album'
  }
}

/**
 * A virtual window of nested items as cards or list rows. The window's
 * geometry comes from `useVirtualTable` with a `presentation`.
 */
export function NestedMediaCards<Item>({
  window,
  view,
  mediaType,
  label,
  empty,
  busy,
  renderItem,
  groups,
  browseList = false,
  head,
  className = '',
  inline = false,
}: {
  window: NestedMediaWindow<Item>
  view: CardView
  mediaType: ArtworkType
  label: string
  empty?: ReactNode
  busy?: boolean
  renderItem: (item: Item, index: number) => ReactNode
  groups?: MediaGroup[]
  /**
   * List rows as Browse draws them: compact on phones and in narrow
   * containers (BROWSE-13), with `head` above them otherwise. Give the
   * window's `useVirtualTable` presentation `listHead` with a head.
   */
  browseList?: boolean
  /** The List's column labels, as Browse lists show them above the rows. */
  head?: ReactNode
  className?: string
  /** A grouped directory supplies its own shared scroller. */
  inline?: boolean
}) {
  const grid = view === 'grid'
  // Narrow Browse lists show artwork, title and the play pair only, as Browse
  // does at 700px and below, in a page or a drawer (BROWSE-13).
  const compact = browseList && window.compactList === true
  const placeholder = (index: number) =>
    grid ? (
      <div key={index} className="ds-card" aria-hidden="true">
        <span
          className="ds-art"
          data-ratio={artworkRatio(artworkKind('album', mediaType))}
        >
          <Skeleton width="100%" height="100%" />
        </span>
        <Skeleton height={12} width="80%" />
        <Skeleton height={10} width="55%" />
      </div>
    ) : (
      <div key={index} className="ds-row" aria-hidden="true">
        <Skeleton width={40} height={40} />
        <div className="ds-row-main">
          <Skeleton height={12} width="60%" />
          <Skeleton height={10} width="40%" />
        </div>
      </div>
    )
  function renderWindow(window: NestedMediaWindow<Item>, offset: number) {
    const slots = window.slots.map(({ index, item }) =>
      item == null ? (
        placeholder(index)
      ) : (
        <div
          key={index}
          className="browse-nested-item"
          role="listitem"
          aria-posinset={index + 1}
          aria-setsize={window.hasTotal === false ? undefined : window.total}
        >
          {renderItem(item, index)}
        </div>
      ),
    )
    return (
      <div
        className="browse-extent"
        role="list"
        style={{
          height: grid
            ? window.height -
              window.gap +
              cardGrid.paddingTop +
              cardGrid.paddingBottom
            : window.height,
        }}
      >
        {grid ? (
          <BrowseCardGrid
            density={window.density}
            className="browse-slots"
            role="presentation"
            style={{
              top: window.padTop,
              gridTemplateColumns: `repeat(${window.columns}, minmax(0, 1fr))`,
              gridAutoRows: window.rowHeight - window.gap,
              rowGap: window.gap,
            }}
          >
            {offset > 0 && (
              <div aria-hidden style={{ gridColumn: `span ${offset}` }} />
            )}
            {slots}
          </BrowseCardGrid>
        ) : (
          <List
            className="browse-slots"
            role="presentation"
            compact={compact}
            style={{ top: window.padTop }}
          >
            {slots}
          </List>
        )}
      </div>
    )
  }
  const content = (
    <>
      {browseList && !grid && head && !compact && window.height > 0 && (
        <div className="bi-listhead">{head}</div>
      )}
      {window.height
        ? groups?.length
          ? groupedWindows(window, groups).map(
              ({ start, heading, offset, slice }) => (
                <Fragment key={start}>
                  {heading}
                  {renderWindow(slice, offset)}
                </Fragment>
              ),
            )
          : renderWindow(window, 0)
        : empty &&
          (typeof empty === 'string' ? (
            <State title={empty} size="sm" />
          ) : (
            <div className="ds-state" data-size="sm" role="status">
              {empty}
            </div>
          ))}
    </>
  )
  if (inline) return content
  return (
    <div
      ref={window.scroller}
      onScroll={window.onScroll}
      className={`browse-scroller ${className}`.trim()}
      role="region"
      aria-label={label}
      aria-busy={busy}
      tabIndex={0}
      data-inspector-scroll=""
    >
      {content}
    </div>
  )
}

/**
 * One nested item: a card in Grid, a 48px row in List. The artwork and
 * title open the item; `actions` holds its play pair.
 */
export function NestedMediaCard({
  view,
  kind,
  id,
  href,
  title,
  artworkUrl,
  detailView,
  mediaType = kind === 'film' || kind === 'subscription' ? kind : 'album',
  subtitle,
  metadata,
  actions,
}: ({ id: string; href?: never } | { href: string; id?: never }) & {
  kind: DetailTarget['kind']
  view: CardView
  title: string
  artworkUrl?: string | null
  detailView?: Record<string, string>
  mediaType?: ArtworkType
  subtitle?: ReactNode
  metadata?: ReactNode
  actions?: ReactNode
}) {
  const artwork = artworkKind(kind, mediaType)
  function link(children: ReactNode, artworkClass?: string) {
    const props = artworkClass
      ? { className: artworkClass, tabIndex: -1, 'aria-hidden': true }
      : { title }
    return href !== undefined ? (
      <a {...props} href={href}>
        {children}
      </a>
    ) : (
      <DetailLink
        {...props}
        kind={kind}
        mediaType={
          kind === 'collection' && mediaType === 'album' ? 'album' : undefined
        }
        id={id}
        view={detailView}
        workspaceLabel={title}
      >
        {children}
      </DetailLink>
    )
  }
  const titleLink = link(title)
  const heading =
    view === 'list' ? (
      <RowTitle>{titleLink}</RowTitle>
    ) : (
      <CardTitle>{titleLink}</CardTitle>
    )
  if (view === 'list')
    return (
      <ListRow
        thumb={link(
          <MediaThumb kind={artwork} src={artworkUrl} size={40} />,
          'browse-thumb-link',
        )}
        title={heading}
        by={subtitle}
        play={
          actions ? (
            <span className="browse-row-actions">{actions}</span>
          ) : undefined
        }
        meta={metadata}
      />
    )
  return (
    <Card
      art={
        <MediaArt kind={artwork} src={artworkUrl}>
          {(image) => link(image, 'browse-art-link')}
        </MediaArt>
      }
      title={heading}
      by={subtitle ?? ''}
      meta={metadata ?? ''}
      tags={
        actions ? (
          <span className="browse-card-actions">{actions}</span>
        ) : undefined
      }
    />
  )
}
