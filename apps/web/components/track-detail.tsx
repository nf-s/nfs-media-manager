'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { useDetailPerformance } from '@/hooks/useDetailPerformance'
import { useDetailPlaceholder } from '@/hooks/useDetailPlaceholder'
import { usePlaceholderCrumb } from '@/hooks/usePlaceholderCrumb'
import { useQuery } from '@tanstack/react-query'
import { musicDisplayTags } from '@repo/schemas/music-tags'
import {
  formatBrowseFilterValue,
  formatBrowseValue,
  sameBrowseFilter,
  trackBrowseFields,
  type BrowseFilter,
} from '@repo/schemas/browse'
import {
  trackSourceLabels,
  trackSpotifyMatchLabels,
  type TrackDetail,
  type TrackFact,
  type TrackListItem,
} from '@repo/schemas/tracks'
import { formatMusicalKey, type KeyNotation } from '@repo/schemas/musical-keys'
import { formatTagName } from '@repo/schemas/tags'
import { DetailActionsSpacer } from '@repo/ui/components/ds/detail-header'
import { Facts, Section, type StatItem } from '@repo/ui/components/ds/facts'
import { Pill, PillLabel } from '@repo/ui/components/ds/pill'
import { Button } from '@repo/ui/components/ui/button'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import {
  EMPTY_VALUE,
  formatCount,
  formatDate,
  formatPartialDate,
  formatTrackLength,
} from '@repo/ui/lib/format'
import { useConfig } from './providers'
import { trackDetailOptions } from '@/utils/detail-queries'
import { playedSpotifyTrackId } from '@/utils/playback-catalog'
import {
  trackPlaceholder,
  type TrackPlaceholder,
} from '@/utils/detail-placeholders/track'
import {
  trackAlbumName,
  trackAlbumReference,
} from '@/utils/track-album-notices'
import { providerLabel } from '@/utils/field-provenance'
import { trackServiceLinks } from '@/utils/track-links'
import { useKeyNotation } from '@/utils/key-notation'
import {
  parseTrackFilters,
  trackFilter,
  tracksHref,
} from '@/utils/track-browse'
import { workspaceTabLinkProps } from '@/utils/workspace-tab-destination'
import type { BrowseFilterHref } from '@/utils/browse-items'
import { detailBrowseHref } from '@/utils/embedded-browse'
import { CreatorDetailState } from './creator-detail-state'
import { DetailLink } from './detail-link'
import { useDetailView } from './detail-inspector-context'

import { DetailTabs, FilterPill, useDetailTab } from './detail-frame'
import { TrackDetailHeader } from './track-detail-header'
import { ListeningTrend } from './listening-trend'
import { canMergeLastfmTrack, TrackMergePanel } from './track-merge'
import { TrackDuplicateNotice } from './track-duplicate-group'
import { DetailMore } from './detail-more'
import { useItemAddToPlaylist } from './item-playlists'
import type { TrackPlayback } from './playlist-addition-controls'
import { LibraryRecordChanges } from './library-changes'
import {
  TrackAlbumNotices,
  TrackAlbumReferenceLink,
  useTrackAlbumAddition,
} from './track-album-notices'
import { TrackLastfmSources } from './track-lastfm-sources'
import { useCatalogLibraryAddition } from './catalog-detail'
import { TrackRecordParts } from './track-record-parts'
import MetadataSourceControl from './metadata-source-control'
import { BrowseFilterPill } from './browse-controls'
import {
  TrackTagEditReceipt,
  TrackTagEditor,
  useTrackTagEdits,
} from './track-tag-editor'
import {
  playbackMatchId,
  spotifySourceParams,
  TrackSpotifySource,
} from './track-spotify-source'
import { useTrackSpotifyMatch } from './track-spotify-match-action'
import { TrackTidalSource } from './tidal-track-match'
import { TrackSonovaultSource } from './sonovault-track-lookup'
import TrackAlbums from './track-albums'
import TrackAppearanceSection from './track-playlist-additions'
import { ItemAppearances } from './item-appearances'
import { SimilarItems, useSimilarTrackOverviewMatch } from './similar-items'
import { SimilarTrackMatchReviewAction } from './similar-track-match-review'
import { ProviderSources } from './provider-sources'
import { useMusicBrainzSourceRows } from './musicbrainz-source-rows'

type OnFilter = (filter: BrowseFilter, keepOpen?: boolean) => void
type TrackTab = 'overview' | 'appearances' | 'similar' | 'sources'
const trackTabs: readonly [TrackTab, ...TrackTab[]] = [
  'overview',
  'appearances',
  'similar',
  'sources',
]
/**
 * Listening was a tab before it joined the Overview; Playlists is now
 * Appears in.
 */
const trackTabAliases = {
  playlists: 'appearances',
  listening: 'overview',
  history: 'sources',
} satisfies Record<string, TrackTab>

function albumShortcut(name: string, filterHref: BrowseFilterHref) {
  return {
    ...workspaceTabLinkProps(filterHref({ field: 'album', value: name }), name),
    tabIndex: 0,
  }
}

/** Values that filter Tracks: in place inside a browser, otherwise as a link. */
function FilterValues({
  field,
  values,
  onFilter,
  filterHref,
  sourcesFor,
}: {
  field: string
  values: readonly string[]
  onFilter?: OnFilter
  filterHref: BrowseFilterHref
  /** The track whose tag sources are shown. */
  sourcesFor?: string
}) {
  const params = useSearchParams()
  const active = parseTrackFilters(params.get('filters'))
  return (
    <span className="ds-pills" data-wrap="">
      {values.map((value) => {
        const filter = trackFilter({ field, value })
        const current = active.find((item) => sameBrowseFilter(item, filter))
        const mode = current ? (current.mode ?? 'any') : undefined
        const label = formatBrowseFilterValue(field, value)
        const action = sourcesFor && (
          <MetadataSourceControl
            field={field}
            name={value}
            resource={{ kind: 'track', id: sourcesFor }}
          />
        )
        return onFilter ? (
          <FilterPill
            key={value}
            label={label}
            mode={mode}
            title={`Filter ${field}: ${label}. Shift-click to keep details open.`}
            onClick={(event) => onFilter(filter, event.shiftKey)}
            workspaceHref={filterHref(filter)}
            action={action}
          />
        ) : (
          <FilterPill
            key={value}
            label={label}
            mode={mode}
            href={filterHref(filter)}
            action={action}
          />
        )
      })}
    </span>
  )
}

/**
 * The track's album warnings, its Spotify and TIDAL matches, its Sonovault
 * references and the Last.fm names that count towards it.
 */
function TrackSources({
  item,
  albumAddition,
  onResolved,
}: {
  item: TrackDetail
  albumAddition: ReturnType<typeof useTrackAlbumAddition>
  onResolved?: (targetId: string) => void
}) {
  const musicBrainz = useMusicBrainzSourceRows({ kind: 'track', id: item.id })
  return (
    <>
      <TrackAlbumNotices item={item} addition={albumAddition} />
      <TrackSpotifySource key={item.id} item={item} onResolved={onResolved} />
      <TrackTidalSource key={`tidal-${item.id}`} item={item} />
      <TrackSonovaultSource key={`sonovault-${item.id}`} item={item} />
      <TrackLastfmSources item={item} onResolved={onResolved} />
      <ProviderSources
        scope={{ kind: 'track', id: item.id }}
        rows={musicBrainz.rows}
        pending={musicBrainz.query.isPending}
        unavailable={
          musicBrainz.query.isError
            ? 'Could not load MusicBrainz matches.'
            : undefined
        }
        onRetry={() => musicBrainz.query.refetch()}
      />
    </>
  )
}

const tempoField = trackBrowseFields.find((field) => field.key === 'bpm')

function factTempo(fact: TrackFact) {
  if (fact.bpm === null) return null
  return tempoField ? formatBrowseValue(tempoField, fact.bpm) : `${fact.bpm}`
}

function factKey(fact: TrackFact, notation: KeyNotation) {
  if (!fact.keyCamelot) return null
  const stored =
    notation === 'musical'
      ? fact.keyMusical
      : notation === 'open'
        ? fact.keyOpen
        : fact.keyCamelot
  return stored ?? formatMusicalKey(fact.keyCamelot, notation)
}

function factCount(count: number | null) {
  return count === null ? null : formatCount(count)
}

/**
 * Each provider's value with its source; an unverified record is marked.
 * `showFetched` adds the date the record was fetched to the source.
 */
function TrackFactValues({
  facts,
  value,
  showFetched = false,
}: {
  facts: TrackFact[]
  value: (fact: TrackFact) => string | null
  showFetched?: boolean
}) {
  const shown = facts.flatMap((fact) => {
    const text = value(fact)
    return text === null ? [] : [{ fact, text }]
  })
  if (!shown.length) return EMPTY_VALUE
  return shown.map(({ fact, text }) => {
    const source = [
      providerLabel(fact.provider),
      ...(fact.verified ? [] : ['may be another version']),
      ...(showFetched ? [`fetched ${formatDate(fact.fetchedAt)}`] : []),
    ].join(' · ')
    return (
      <div
        key={fact.provider}
        className="ds-truncate"
        title={`${text} ${source}, fetched ${formatDate(fact.fetchedAt)}`}
      >
        <span className="ds-num">{text}</span>{' '}
        <span className="ds-muted">{source}</span>
      </div>
    )
  })
}

/**
 * TTAG-11: the track's own tags first, with Sonovault's unverified tags and
 * the ones the owner removed listed apart. Edit tags adds and removes them.
 */
function TrackTags({
  item,
  onFilter,
  filterHref,
}: {
  item: TrackDetail
  onFilter?: OnFilter
  filterHref: BrowseFilterHref
}) {
  const [editing, setEditing] = useState(false)
  const edits = useTrackTagEdits(item.id)
  const editedTag =
    edits.variables && 'name' in edits.variables
      ? formatTagName(edits.variables.name)
      : undefined
  const { own, unverified, removed } = item.tags
  const sources = (name: string) => (
    <MetadataSourceControl
      field="trackTag"
      name={name}
      resource={{ kind: 'track', id: item.id }}
    />
  )
  const others = [
    ...(unverified.length
      ? [
          {
            label: 'Sonovault, may be another version',
            value: (
              <span className="ds-pills" data-wrap="">
                {unverified.map((tag) => (
                  <Pill asChild size="md" key={tag.id}>
                    <span className="browse-filter-pill">
                      <PillLabel>{formatTagName(tag.name)}</PillLabel>
                      {sources(tag.name)}
                    </span>
                  </Pill>
                ))}
              </span>
            ),
          },
        ]
      : []),
    ...(removed.length
      ? [
          {
            label: 'Removed by you',
            value: removed.map((tag) => (
              <div key={tag.id}>
                <span>{formatTagName(tag.name)}</span>{' '}
                <Button
                  variant="link"
                  size="xs"
                  disabled={edits.isPending}
                  aria-label={`Restore ${formatTagName(tag.name)}`}
                  onClick={() =>
                    edits.mutate({
                      kind: 'restore',
                      tagId: tag.id,
                      name: tag.name,
                    })
                  }
                  feedback={
                    !edits.isSuccess &&
                    edits.variables?.kind === 'restore' &&
                    edits.variables.tagId === tag.id
                      ? edits.feedback
                      : undefined
                  }
                >
                  Restore
                </Button>
              </div>
            )),
          },
        ]
      : []),
  ]
  return (
    <Section
      title="Track tags"
      aside={
        <Button
          variant="link"
          size="xs"
          aria-label={editing ? 'Done editing tags' : 'Edit tags'}
          feedback={edits.isSuccess ? edits.feedback : undefined}
          title={
            edits.isSuccess && editedTag && edits.feedback
              ? `${edits.feedback.label} · ${editedTag}`
              : undefined
          }
          onClick={() => {
            if (edits.isSuccess) edits.reset()
            setEditing(!editing)
          }}
        >
          {editing ? 'Done' : 'Edit tags'}
        </Button>
      }
    >
      {editing ? (
        own.length > 0 && (
          <span className="ds-pills" data-wrap="">
            {own.map((tag) => (
              <BrowseFilterPill
                key={tag.id}
                removeLabel={`Remove ${formatTagName(tag.name)}`}
                removeDisabled={edits.isPending}
                removeFeedback={
                  !edits.isSuccess &&
                  edits.variables?.kind === 'remove' &&
                  edits.variables.tagId === tag.id
                    ? edits.feedback
                    : undefined
                }
                onRemove={() =>
                  edits.mutate({
                    kind: 'remove',
                    tagId: tag.id,
                    name: tag.name,
                  })
                }
              >
                {formatTagName(tag.name)}
              </BrowseFilterPill>
            ))}
          </span>
        )
      ) : own.length ? (
        <FilterValues
          field="trackTag"
          values={own.map((tag) => tag.name)}
          onFilter={onFilter}
          filterHref={filterHref}
          sourcesFor={item.id}
        />
      ) : (
        <span className="ds-muted">{EMPTY_VALUE}</span>
      )}
      {others.map((group) => (
        <div className="dtl-stack" key={group.label}>
          <span className="ds-label">{group.label}</span>
          <div>{group.value}</div>
        </div>
      ))}
      {editing && <TrackTagEditor tags={item.tags} edits={edits} />}
      <TrackTagEditReceipt edits={edits} />
    </Section>
  )
}

/** The header's figures; a list row holds them all. */
function trackStats(
  item: Pick<TrackListItem, 'scrobbles' | 'lastListenedAt' | 'dateAdded'>,
): StatItem[] {
  return [
    { label: 'scrobbles', value: formatCount(item.scrobbles) },
    {
      label: 'last played',
      value: formatDate(item.lastListenedAt),
      labelFirst: true,
    },
    { label: 'added', value: formatDate(item.dateAdded), labelFirst: true },
  ]
}

/** The album's and artists' tags shown beside the track's own; a list row holds them. */
function trackTagGroups(item: Pick<TrackListItem, 'albumTags' | 'artistTags'>) {
  const artistTags = musicDisplayTags(item.albumTags, item.artistTags)
    .filter((tag) => tag.source === 'artist')
    .map((tag) => tag.name)
  return [
    {
      label: 'Album tags',
      field: 'albumTag',
      values: item.albumTags,
    },
    {
      label: 'Artist tags',
      field: 'artistTag',
      values: artistTags,
    },
  ].filter((group) => group.values.length > 0)
}

/**
 * The Details facts. A list row holds every field but the providers' tempo,
 * key and Last.fm counts with their fetch dates (`facts`) and every recorded
 * ISRC (`isrcs`), which only the API's record has.
 */
function TrackDetailFacts({
  item,
  facts = [],
  isrcs = [],
  onFilter,
  filterHref,
}: {
  item: Pick<
    TrackListItem,
    | 'durationSec'
    | 'releaseDate'
    | 'dateAdded'
    | 'isrc'
    | 'sources'
    | 'spotifyMatch'
    | 'spotifyTrackId'
    | 'playbackSpotifyTrackId'
  >
  facts?: TrackDetail['facts']
  isrcs?: TrackDetail['isrcs']
  onFilter?: OnFilter
  filterHref: BrowseFilterHref
}) {
  const notation = useKeyNotation()
  const view = useDetailView()
  const playbackSource = playbackMatchId(item)
    ? spotifySourceParams(view.params)
    : null
  const factItems = facts.some(
    (fact) => fact.bpm !== null || fact.keyCamelot !== null,
  )
    ? [
        {
          label: 'Tempo',
          value: <TrackFactValues facts={facts} value={factTempo} />,
        },
        {
          label: 'Key',
          value: (
            <TrackFactValues
              facts={facts}
              value={(fact) => factKey(fact, notation)}
            />
          ),
        },
      ]
    : []
  const countItems = facts.some(
    (fact) => fact.listeners !== null || fact.playcount !== null,
  )
    ? [
        {
          label: 'Last.fm listeners',
          value: (
            <TrackFactValues
              facts={facts}
              value={(fact) => factCount(fact.listeners)}
              showFetched
            />
          ),
        },
        {
          label: 'Last.fm scrobbles',
          value: (
            <TrackFactValues
              facts={facts}
              value={(fact) => factCount(fact.playcount)}
              showFetched
            />
          ),
        },
      ]
    : []
  return (
    <Facts
      items={[
        {
          label: 'Length',
          value: formatTrackLength(
            item.durationSec === null ? null : item.durationSec * 1000,
          ),
        },
        ...factItems,
        ...countItems,
        {
          label: 'Released',
          value: formatPartialDate(item.releaseDate),
        },
        { label: 'Added', value: formatDate(item.dateAdded) },
        {
          label: 'ISRC',
          value: isrcs.length ? (
            isrcs.map((code) => {
              const providers = code.providers
                .map((provider) => providerLabel(provider))
                .join(', ')
              return (
                <div
                  key={code.isrc}
                  className="ds-truncate"
                  title={`${code.isrc} ${providers}`}
                >
                  <span className="ds-mono">{code.isrc}</span>{' '}
                  <span className="ds-muted">{providers}</span>
                </div>
              )
            })
          ) : item.isrc ? (
            <span className="ds-mono">{item.isrc}</span>
          ) : (
            EMPTY_VALUE
          ),
        },
        {
          label: 'Source',
          value: item.sources.length ? (
            <FilterValues
              field="source"
              values={item.sources.map((source) => trackSourceLabels[source])}
              onFilter={onFilter}
              filterHref={filterHref}
            />
          ) : (
            EMPTY_VALUE
          ),
        },
        {
          label: 'Spotify match',
          value: playbackSource ? (
            <FilterPill
              label="Playback match"
              title="View Spotify playback evidence"
              workspaceHref={view.workspaceHref(playbackSource)}
              onClick={() => view.replace(playbackSource)}
            />
          ) : (
            <FilterValues
              field="spotifyMatch"
              values={[trackSpotifyMatchLabels[item.spotifyMatch]]}
              onFilter={onFilter}
              filterHref={filterHref}
            />
          ),
        },
      ]}
    />
  )
}

function TrackOverview({
  item,
  match,
  albumAddition,
  onFilter,
  filterHref,
  showSources,
  sourcesHref,
  showAppearances,
  appearancesHref,
}: {
  item: TrackDetail
  match: ReturnType<typeof useSimilarTrackOverviewMatch>
  albumAddition: ReturnType<typeof useTrackAlbumAddition>
  onFilter?: OnFilter
  filterHref: BrowseFilterHref
  showSources: () => void
  sourcesHref: string
  showAppearances: () => void
  appearancesHref: string
}) {
  const sourcesLabel =
    item.spotifyMatch === 'unmatched' &&
    !item.spotifyAlternate &&
    !playbackMatchId(item)
      ? 'Match to Spotify'
      : 'View source details'
  const tags = trackTagGroups(item)
  return (
    <div className="dtl-overview">
      <div className="dtl-main">
        <ListeningTrend kind="track" id={item.id} />
        <TrackAlbums
          item={item}
          albumAddition={albumAddition}
          more={
            <Button
              {...workspaceTabLinkProps(
                appearancesHref,
                'View all appearances',
              )}
              variant="link"
              size="xs"
              onClick={showAppearances}
            >
              View all appearances
            </Button>
          }
        />
      </div>
      <div className="dtl-side">
        <TrackTags item={item} onFilter={onFilter} filterHref={filterHref} />
        {tags.map((group) => (
          <Section key={group.field} title={group.label}>
            <FilterValues
              field={group.field}
              values={group.values}
              onFilter={onFilter}
              filterHref={filterHref}
              sourcesFor={item.id}
            />
          </Section>
        ))}
        <Section
          title="Details"
          aside={
            <Button
              {...workspaceTabLinkProps(sourcesHref, sourcesLabel)}
              variant="link"
              size="xs"
              onClick={showSources}
            >
              {sourcesLabel}
            </Button>
          }
        >
          <TrackDetailFacts
            item={item}
            facts={item.facts}
            isrcs={item.isrcs}
            onFilter={onFilter}
            filterHref={filterHref}
          />
          {match && (
            <div className="ds-actions">
              <SimilarTrackMatchReviewAction
                seedId={match.seedId}
                item={match.item}
              />
            </div>
          )}
        </Section>
      </div>
    </div>
  )
}

export default function TrackDetailView({
  id,
  onFilter,
  filterHref: workspaceFilterHref,
  onMerged,
}: {
  id: string
  /** Applies a filter in the surrounding browser; without it values link to /tracks. */
  onFilter?: OnFilter
  filterHref?: BrowseFilterHref
  /** Opens the retained track after a merge or a source correction. */
  onMerged?: (targetId: string, tab?: 'sources') => void
}) {
  const { apiBaseUrl } = useConfig()
  const detail = useQuery(trackDetailOptions(apiBaseUrl, id))
  const placeholder = useDetailPlaceholder(
    trackPlaceholder,
    id,
    detail.data === undefined,
  )
  useDetailPerformance('tracks', id, detail)
  const filterHref: BrowseFilterHref =
    workspaceFilterHref ??
    ((filter) =>
      detailBrowseHref(
        tracksHref([filter]),
        (detail.data ?? placeholder)?.inLibrary,
      ))
  if (!detail.data)
    return placeholder ? (
      <TrackPlaceholderView
        track={placeholder}
        failed={detail.isError}
        retry={() => detail.refetch()}
        onFilter={onFilter}
        filterHref={filterHref}
      />
    ) : (
      <CreatorDetailState
        pending={detail.isPending}
        retry={() => detail.refetch()}
        subject="track"
      />
    )
  return (
    <TrackDetailContent
      key={detail.data.id}
      item={detail.data}
      onFilter={onFilter}
      filterHref={filterHref}
      onMerged={onMerged}
      stale={detail.isRefetchError}
      retry={() => detail.refetch()}
    />
  )
}

/**
 * The detail before the API's record arrives: the header and the Overview
 * fields of the track's list row, in the Overview's order, with the rest
 * loading or failed. Nothing here writes or plays: those controls, the tabs
 * and More come with the record.
 */
function TrackPlaceholderView({
  track,
  failed,
  retry,
  onFilter,
  filterHref,
}: {
  track: TrackPlaceholder
  failed: boolean
  retry: () => Promise<unknown>
  onFilter?: OnFilter
  filterHref: BrowseFilterHref
}) {
  usePlaceholderCrumb({ title: track.title })
  const reference = trackAlbumReference(track)
  const albumName = trackAlbumName(track, reference)
  const album =
    albumName &&
    (reference.openBySpotify ? (
      albumName
    ) : reference.album ? (
      <DetailLink kind="album" id={reference.album.id}>
        {albumName}
      </DetailLink>
    ) : track.albumName ? (
      <span {...albumShortcut(track.albumName, filterHref)}>
        {track.albumName}
      </span>
    ) : null)
  return (
    <article className="dtl-detail">
      {failed && <CreatorDetailState partial retry={retry} subject="track" />}
      <TrackDetailHeader
        track={track}
        withPlay={false}
        artistHref={(value) => filterHref({ field: 'artist', value })}
        album={album}
        links={trackServiceLinks(track)}
        figures={trackStats(track)}
        actions={null}
      />
      <div className="dtl-overview">
        <div className="dtl-main">
          {!failed && (
            <CreatorDetailState partial pending retry={retry} subject="track" />
          )}
        </div>
        <div className="dtl-side">
          <Section title="Track tags">
            {track.trackTags.length ? (
              <FilterValues
                field="trackTag"
                values={track.trackTags}
                onFilter={onFilter}
                filterHref={filterHref}
              />
            ) : (
              <span className="ds-muted">{EMPTY_VALUE}</span>
            )}
          </Section>
          {trackTagGroups(track).map((group) => (
            <Section key={group.field} title={group.label}>
              <FilterValues
                field={group.field}
                values={group.values}
                onFilter={onFilter}
                filterHref={filterHref}
              />
            </Section>
          ))}
          <Section title="Details">
            <TrackDetailFacts
              item={track}
              onFilter={onFilter}
              filterHref={filterHref}
            />
          </Section>
        </div>
      </div>
    </article>
  )
}

/**
 * What the track's Add to playlist sends with a Spotify playlist addition:
 * the recording its Play uses, its own or the stored one it plays through.
 */
export function trackPlaylistPlayback(item: TrackDetail): TrackPlayback {
  const spotifyTrackId = playedSpotifyTrackId(item)
  return spotifyTrackId ? { spotifyTrackId } : {}
}

function TrackDetailContent({
  item,
  onFilter,
  filterHref,
  onMerged,
  stale,
  retry,
}: {
  item: TrackDetail
  onFilter?: OnFilter
  filterHref: BrowseFilterHref
  onMerged?: (targetId: string, tab?: 'sources') => void
  stale: boolean
  retry: () => Promise<unknown>
}) {
  const { tab, setTab, tabHref } = useDetailTab(trackTabs, {
    aliases: trackTabAliases,
  })
  const router = useRouter()
  const [merging, setMerging] = useState(false)
  const albumAddition = useTrackAlbumAddition(item)
  const library = useCatalogLibraryAddition({
    id: item.id,
    kind: 'track',
    title: item.title,
    inLibrary: item.inLibrary ?? true,
  })
  const addToPlaylist = useItemAddToPlaylist(
    'tracks',
    { id: library.savedId, title: item.title },
    library.addition,
    trackPlaylistPlayback(item),
  )
  const match = useSimilarTrackOverviewMatch(item.id)
  function openResolvedTrack(targetId: string, tab?: 'sources') {
    if (onMerged) onMerged(targetId, tab)
    else
      router.push(
        `/tracks/${encodeURIComponent(targetId)}${tab ? `?tab=${tab}` : ''}`,
      )
  }
  const spotifyMatch = useTrackSpotifyMatch({
    track: item,
    allowShadow: true,
    hasAlternate: Boolean(item.spotifyAlternate),
    onMatched: (targetId, automatic) => {
      if (targetId !== item.id)
        openResolvedTrack(targetId, automatic ? 'sources' : undefined)
    },
  })
  return (
    <article className="dtl-detail">
      {stale && <CreatorDetailState stale retry={retry} subject="track" />}
      <TrackDetailHeader
        track={item}
        titleAction={spotifyMatch?.icon}
        artistHref={(value) => filterHref({ field: 'artist', value })}
        album={
          albumAddition.name &&
          (albumAddition.catalogId || albumAddition.openBySpotify ? (
            <TrackAlbumReferenceLink item={item} addition={albumAddition}>
              {albumAddition.name}
            </TrackAlbumReferenceLink>
          ) : item.albumName ? (
            <span {...albumShortcut(item.albumName, filterHref)}>
              {item.albumName}
            </span>
          ) : null)
        }
        links={trackServiceLinks(item)}
        figures={trackStats({
          ...item,
          scrobbles: match?.scrobbles ?? item.scrobbles,
        })}
        actions={
          <>
            {(item.listedInLibrary || library.addition || addToPlaylist.open) &&
              addToPlaylist.action}
            {addToPlaylist.menuPicker}
            {library.error}
            <DetailActionsSpacer />
            <DetailMore
              crumb={{ title: item.title }}
              feedback={library.addition?.feedback}
              items={[
                ...(item.listedInLibrary || library.addition
                  ? addToPlaylist.menuItems
                  : []),
                ...(spotifyMatch ? [spotifyMatch.menuItem] : []),
                ...(canMergeLastfmTrack(item)
                  ? [
                      {
                        label: 'Merge with Spotify track',
                        onSelect: () => setMerging(true),
                      },
                    ]
                  : []),
              ]}
            />
          </>
        }
      />
      {spotifyMatch?.dialog}
      {merging && canMergeLastfmTrack(item) && (
        <TrackMergePanel
          key={item.id}
          track={item}
          onClose={() => setMerging(false)}
          onMerged={(targetId) => openResolvedTrack(targetId)}
        />
      )}
      <TrackDuplicateNotice
        key={`duplicates-${item.id}`}
        trackId={item.id}
        onResolved={(targetId) => openResolvedTrack(targetId)}
      />
      <DetailTabs
        label="Track details"
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'overview', label: 'Overview' },
          { value: 'appearances', label: 'Appears in' },
          { value: 'similar', label: 'Similar' },
          { value: 'sources', label: 'Sources' },
        ]}
      >
        <TabsContent value="overview">
          <TrackOverview
            item={item}
            match={match}
            albumAddition={albumAddition}
            onFilter={onFilter}
            filterHref={filterHref}
            showSources={() => setTab('sources')}
            sourcesHref={tabHref('sources')}
            showAppearances={() => setTab('appearances')}
            appearancesHref={tabHref('appearances')}
          />
        </TabsContent>
        <TabsContent value="appearances">
          <TrackAppearanceSection track={item} onResolved={openResolvedTrack}>
            <ItemAppearances subject="track" id={item.id} />
          </TrackAppearanceSection>
        </TabsContent>
        <TabsContent value="similar">
          <SimilarItems
            key={item.id}
            kind="track"
            id={item.id}
            artists={item.artists}
          />
        </TabsContent>
        <TabsContent value="sources">
          <TrackRecordParts
            key={`parts-${item.id}`}
            item={item}
            onResolved={(targetId) => openResolvedTrack(targetId, 'sources')}
          />
          <TrackSources
            key={item.id}
            item={item}
            albumAddition={albumAddition}
            onResolved={(targetId) => openResolvedTrack(targetId, 'sources')}
          />
          <LibraryRecordChanges
            key={`changes-${item.id}`}
            kind="track"
            recordId={item.id}
            onResolved={(targetId) => openResolvedTrack(targetId, 'sources')}
          />
        </TabsContent>
      </DetailTabs>
    </article>
  )
}
