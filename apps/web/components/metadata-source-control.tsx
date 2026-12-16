'use client'

import { ReadButton } from '@/components/read-button'
import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { Layers3 } from 'lucide-react'
import { artistTagFallbackThreshold } from '@repo/schemas/music-tags'
import {
  formatTagName,
  ItemTagProvenancePageSchema,
  TagProvenancePageSchema,
  type ItemTagProvenancePage,
  type SourceNavigationLink,
  type TagProvenancePage,
} from '@repo/schemas/tags'
import { fetchApiData } from '@/utils/api'
import { detailPageHref, tagDetailId } from '@/utils/detail-inspector'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import { useVirtualTable } from '@/hooks/useVirtualTable'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Pill, PillLabel } from '@repo/ui/components/ds/pill'
import { Button } from '@repo/ui/components/ui/button'
import { formatDate } from '@repo/ui/lib/format'
import { DetailLink } from './detail-link'
import { useDetailView } from './detail-inspector-context'
import { useConfig } from './providers'
import ServiceIconLinks from './service-icon-links'
import styles from './metadata-source-control.module.css'
import { VirtualTagSources } from './metadata-source-list'
import TagDetailModal from './tag-detail-modal'

type TagResource = { kind: 'artist' | 'track' | 'album' | 'film'; id: string }

function trackTagExplanation(page: ItemTagProvenancePage) {
  const state = page.trackTag
  if (!state) return 'A tag of this track.'
  if (state.owner === 'added')
    return `Added by you${state.ownerChangedAt ? ` on ${formatDate(state.ownerChangedAt)}` : ''}${state.sonovault ? '. Sonovault also reports it.' : '.'}`
  if (state.owner === 'removed')
    return `Removed by you${state.ownerChangedAt ? ` on ${formatDate(state.ownerChangedAt)}` : ''}. A Sonovault refresh does not bring it back.`
  return state.verified
    ? 'Reported by Sonovault for this track.'
    : 'Reported by Sonovault from a record that may be another version, so it is not used in Browse.'
}

function tagSourceExplanation(
  resource: TagResource,
  page: ItemTagProvenancePage,
) {
  switch (page.reason) {
    case 'linked-album':
      return page.linkedAlbum ? (
        <>
          Inherited from the linked album{' '}
          <DetailLink kind="album" id={page.linkedAlbum.id}>
            {page.linkedAlbum.title}
          </DetailLink>
          .
        </>
      ) : (
        'Inherited from this track’s linked album.'
      )
    case 'artist-fallback':
      return `This ${resource.kind} has fewer than ${artistTagFallbackThreshold} album tags, so tags from credited artists are also shown.`
    case 'track':
      return trackTagExplanation(page)
    case 'direct':
      return resource.kind === 'artist'
        ? 'From this artist’s saved metadata.'
        : `Saved on this ${resource.kind}.`
  }
}

function focusSourcesOnRetryRemoval(action: HTMLSpanElement | null) {
  if (!action) return
  return () => {
    if (!action.contains(document.activeElement)) return
    const panel = action.closest<HTMLElement>('[popover]')
    if (panel?.matches(':popover-open')) panel.focus({ preventScroll: true })
  }
}

function TagSources({
  mediaType,
  name,
  resource,
  level,
  tagId,
  onManage,
}: {
  mediaType?: 'album' | 'film'
  name: string
  resource?: TagResource
  /** `track`: the track's own tag rather than its album's or artists'. */
  level?: 'track'
  tagId?: string
  onManage: (id: string, mediaType: 'album' | 'film') => void
}) {
  const { apiBaseUrl } = useConfig()
  const query = useVirtualTable<TagProvenancePage | ItemTagProvenancePage>({
    queryKey: ['tag-provenance', mediaType, resource, level, name],
    pageSize: 25,
    loadPage: (page, size, signal) => {
      const params = new URLSearchParams({
        name,
        page: String(page),
        size: String(size),
      })
      if (resource) {
        params.set('resourceType', resource.kind)
        params.set('resourceId', resource.id)
        if (level) params.set('level', level)
        return fetchApiData(
          apiBaseUrl,
          `/api/v1/tags/item-provenance?${params}`,
          ItemTagProvenancePageSchema,
          { signal },
        )
      }
      if (mediaType) params.set('mediaType', mediaType)
      return fetchApiData(
        apiBaseUrl,
        `/api/v1/tags/provenance?${params}`,
        TagProvenancePageSchema,
        { signal },
      )
    },
  })
  const page = query.firstPage
  const itemPage = page && 'reason' in page ? page : undefined
  const canonicalId = tagId ?? page?.tagId
  const scope = page?.mediaType ?? mediaType
  return (
    <>
      {query.isError && (
        <Notice
          tone="danger"
          action={
            <span className="ds-actions" ref={focusSourcesOnRetryRemoval}>
              <ReadButton size="xs" read={query.retry}>
                Retry
              </ReadButton>
            </span>
          }
        >
          Could not load sources.
        </Notice>
      )}
      {resource && itemPage && (
        <p className="ds-help">{tagSourceExplanation(resource, itemPage)}</p>
      )}
      <VirtualTagSources
        query={query}
        label={resource ? 'Tag sources' : 'Source links'}
        linksOnly={!resource}
        showArtist={itemPage?.reason === 'artist-fallback'}
      />
      {canonicalId && scope && (
        <span>
          <Button
            {...workspaceTabLinkProps(
              detailPageHref({
                kind: 'tag',
                id: tagDetailId(scope, canonicalId),
              }),
              formatTagName(name),
            )}
            size="xs"
            variant="link"
            onClick={() => onManage(canonicalId, scope)}
          >
            Manage tag
          </Button>
        </span>
      )}
    </>
  )
}

export function SourcePopover({
  name,
  inPill = false,
  pillLabel,
  menuAnchor,
  workspaceHref,
  initiallyOpen,
  onClose,
  children,
}: {
  name: string
  /** The trigger is an action inside a pill, not a button beside a value. */
  inPill?: boolean
  /** The whole pill opens its sources, including the label. */
  pillLabel?: string
  /** When opened from More, use its button instead of drawing a trigger. */
  menuAnchor?: HTMLElement
  workspaceHref?: string
  initiallyOpen?: boolean
  onClose?: () => void
  children: ReactNode | ((close: () => void) => ReactNode)
}) {
  const id = useId()
  const titleId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (initiallyOpen && !panel.current?.matches(':popover-open'))
      panel.current?.showPopover()
  }, [initiallyOpen])
  useLayoutEffect(() => {
    if (!open) return
    panel.current?.focus({ preventScroll: true })
    function position() {
      const anchor = menuAnchor ?? trigger.current
      if (!anchor || !panel.current) return
      const rect = anchor.getBoundingClientRect()
      const box = panel.current.getBoundingClientRect()
      panel.current.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - box.width - 8))}px`
      panel.current.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - box.height - 8))}px`
    }
    position()
    const observer = new ResizeObserver(position)
    if (panel.current) observer.observe(panel.current)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open, menuAnchor])
  function close() {
    panel.current?.hidePopover()
    const anchor = menuAnchor ?? trigger.current
    anchor?.focus()
  }
  const triggerProps = {
    type: 'button',
    ...(workspaceHref
      ? workspaceTabLinkProps(workspaceHref, `Sources for ${name}`)
      : undefined),
    ref: trigger,
    popoverTarget: id,
    'aria-label': `Sources for ${name}`,
    title: `Sources for ${name}`,
    'aria-expanded': open,
    'aria-controls': id,
    onClick: (event) => event.stopPropagation(),
    onDoubleClick: (event) => event.stopPropagation(),
    onKeyDown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
      if (event.key === 'Escape' && open) {
        event.preventDefault()
        event.stopPropagation()
        panel.current?.hidePopover()
      }
    },
  } satisfies ComponentProps<'button'>
  return (
    <>
      {menuAnchor ? null : pillLabel ? (
        <Pill asChild hit="touch">
          <button {...triggerProps}>
            <PillLabel>{pillLabel}</PillLabel>
            <Layers3 className="ds-i" aria-hidden="true" />
          </button>
        </Pill>
      ) : inPill ? (
        <button {...triggerProps} className="browse-pill-action">
          <Layers3 className="ds-i" aria-hidden="true" />
        </button>
      ) : (
        <Button
          {...triggerProps}
          size="xs"
          hit="touch"
          variant="ghost"
          icon
          className={`${styles.control} shrink-0`}
        >
          <Layers3 className="ds-i" data-size="sm" aria-hidden="true" />
        </Button>
      )}
      <div
        ref={panel}
        id={id}
        popover="auto"
        role="region"
        tabIndex={-1}
        aria-labelledby={titleId}
        className={`ds-pop data-stack ${styles.panel}`}
        style={{ visibility: open ? undefined : 'hidden' }}
        onToggle={(event) => {
          // React bubbles toggle events from the source table’s row details.
          if (event.target !== event.currentTarget) return
          setOpen(event.newState === 'open')
          if (event.newState === 'closed' && initiallyOpen) onClose?.()
        }}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (
            event.key === 'Escape' &&
            !event.currentTarget.querySelector(':popover-open')
          ) {
            event.preventDefault()
            close()
          }
        }}
      >
        <div className="ds-section-head">
          <h3 id={titleId}>{name}</h3>
          <span className="ds-section-aside">
            <Button
              size="xs"
              variant="ghost"
              aria-label={`Close sources for ${name}`}
              onClick={close}
            >
              Close
            </Button>
          </span>
        </div>
        {open && (typeof children === 'function' ? children(close) : children)}
      </div>
    </>
  )
}

export default function MetadataSourceControl({
  field,
  name,
  mediaType,
  collectionSources = [],
  resource,
  tagId,
  onManage,
}: {
  field: string
  name: string
  mediaType?: 'album' | 'film'
  collectionSources?: SourceNavigationLink[]
  resource?: TagResource
  tagId?: string
  onManage?: (id: string) => void
}) {
  const view = useDetailView()
  const [managed, setManaged] = useState<{
    id: string
    mediaType: 'album' | 'film'
  } | null>(null)
  if (field === 'collection') {
    const links = collectionSources.filter((source) => source.name === name)
    const single = links.length === 1 ? links[0] : undefined
    if (single)
      return (
        <ServiceIconLinks
          links={[
            {
              provider: single.provider,
              label: single.providerLabel,
              url: single.url,
            },
          ]}
        />
      )
    return (
      <SourcePopover name={name}>
        {links.length ? (
          <ul className="data-picker">
            {links.map((link) => (
              <li key={link.url}>
                <span className="ds-cell-id">
                  {link.providerLabel}
                  <ServiceIconLinks
                    links={[
                      {
                        provider: link.provider,
                        label: link.providerLabel,
                        url: link.url,
                      },
                    ]}
                  />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ds-muted">No source link was saved.</p>
        )}
      </SourcePopover>
    )
  }
  if (!resource && ((field !== 'genre' && field !== 'keyword') || !mediaType))
    return null
  const source = `${field}:${name}`
  const params = new URLSearchParams(view.params)
  params.delete('tab')
  params.set('tagSources', source)
  const workspaceHref = resource
    ? detailPageHref(resource, params)
    : tagId && mediaType
      ? detailPageHref(
          { kind: 'tag', id: tagDetailId(mediaType, tagId) },
          new URLSearchParams({ tab: 'sources' }),
        )
      : undefined
  return (
    <>
      <SourcePopover
        name={formatTagName(name)}
        inPill={Boolean(resource)}
        workspaceHref={workspaceHref}
        initiallyOpen={
          Boolean(resource) && view.params.get('tagSources') === source
        }
        onClose={() => {
          view.params.delete('tagSources')
          view.replace(view.params)
        }}
      >
        {(close) => (
          <TagSources
            mediaType={mediaType}
            name={name}
            resource={resource}
            level={
              field === 'trackTag' && resource?.kind === 'track'
                ? 'track'
                : undefined
            }
            tagId={tagId}
            onManage={(id, scope) => {
              close()
              if (onManage) onManage(id)
              else setManaged({ id, mediaType: scope })
            }}
          />
        )}
      </SourcePopover>
      {managed && (
        <TagDetailModal
          id={managed.id}
          mediaType={managed.mediaType}
          onClose={() => setManaged(null)}
        />
      )}
    </>
  )
}
