'use client'

import {
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react'
import type { z } from 'zod'
import Link from 'next/link'
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import {
  AlbumCollectionActivitySchema,
  AlbumCollectionMetadataPreviewSchema,
  type AlbumCollectionActivity,
  type AlbumCollectionMetadataInput,
  type AlbumCollectionMetadataPreview,
} from '@repo/schemas/album-collections'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import { Section } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { Status } from '@repo/ui/components/ds/status'
import { Meter } from '@repo/ui/components/ds/meter'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { Select } from '@repo/ui/components/ds/toolbar'
import { Button } from '@repo/ui/components/ui/button'
import { formatCount, formatItemCount } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { AlbumAutomaticLookups } from './album-automatic-lookups'
import { ConfirmAlbumRym } from './album-rym-confirmation'
import { BrowseSelectionCheckbox } from './browse-selection-checkbox'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { DetailLink } from './detail-link'
import { JobBatchReceipt } from './job-bulk-actions'
import { useJobBatch } from './job-button-feedback'
import {
  batchJobsHref,
  SubmittedJobIndicator,
  useSubmittedJob,
} from './job-indicator'
import { errorMessage } from './lastfm-sync'
import { useProviderLogoUrl } from './provider-icons'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

const albumNoun = { one: 'album', other: 'albums' }
const jobNoun = { one: 'job', other: 'jobs' }
const paidNoun = { one: 'paid search', other: 'paid searches' }
const firstAlbumPage = 12
const maximumJobs = 30_000
const activityKey = (path: string) => ['collection-activity', path]
const previewKey = (path: string) => ['collection-metadata-preview', path]

export function refreshCollectionMetadataCoverage(
  client: QueryClient,
  path: string,
) {
  return client.invalidateQueries({ queryKey: previewKey(path) })
}

export type CollectionMetadataStatus = 'have' | 'missing' | 'review' | 'failed'
export type CollectionMetadataReceipt = z.infer<typeof EnrichmentResultSchema>
export type CollectionMetadataRequest = Pick<
  AlbumCollectionMetadataInput,
  'query' | 'selection'
> & {
  explicitSelection: boolean
  provider?: string
  draft?: {
    providers: string[]
    limit: AlbumCollectionMetadataInput['limit']
    evidence?: Evidence
  }
}

export function collectionPosition(position: number) {
  return position > 0 ? `#${formatCount(position)}` : undefined
}

export function useCollectionActivity(path: string, enabled: boolean) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const activity = useQuery({
    queryKey: activityKey(path),
    enabled,
    retry: false,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}/activity`,
        AlbumCollectionActivitySchema,
        {
          signal,
        },
      ),
  })
  const batch = useJobBatch(apiBaseUrl, activity.data?.batchId ?? undefined)
  const entry = batch?.entry
  const published =
    entry?.kind === 'batch'
      ? entry.succeeded
      : Number(entry?.job.status === 'succeeded')
  const wasActive = useRef(false)
  const { refetch } = activity
  const paused = activity.data?.paused
  const exists = Boolean(entry)
  useEffect(() => {
    if (exists && !batch?.active) {
      if (wasActive.current)
        void refreshCollectionMetadataCoverage(client, path)
      if (wasActive.current || paused) void refetch()
    }
    wasActive.current = Boolean(batch?.active)
  }, [batch?.active, client, exists, path, paused, refetch])
  const pause = useMutation({
    mutationFn: ({ batchId, paused }: { batchId: string; paused: boolean }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}/metadata-pause`,
        AlbumCollectionActivitySchema,
        { method: 'POST', body: JSON.stringify({ batchId, paused }) },
      ),
    onSuccess: (data) => {
      client.setQueryData(activityKey(path), data)
      void client.invalidateQueries({ queryKey: ['jobs'] })
    },
  })
  function remember(patch: Partial<AlbumCollectionActivity>) {
    client.setQueryData<AlbumCollectionActivity>(
      activityKey(path),
      (previous) => ({
        scanJobId: null,
        batchId: null,
        paused: false,
        ...previous,
        ...patch,
      }),
    )
  }
  return { activity, batch, published, pause, remember }
}

function useCollectionMetadataPreview(
  path: string,
  input: AlbumCollectionMetadataInput,
) {
  const { apiBaseUrl } = useConfig()
  return useQuery({
    queryKey: [...previewKey(path), input],
    retry: false,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}/metadata-preview`,
        AlbumCollectionMetadataPreviewSchema,
        { method: 'POST', body: JSON.stringify(input), signal },
      ),
  })
}

export function CollectionBatchStatus({
  batch,
}: {
  batch: ReturnType<typeof useCollectionActivity>['batch']
}) {
  return (
    <JobBatchReceipt batch={batch} mediaType="album" name="Album metadata" />
  )
}

export function CollectionMetadataCoverage({
  path,
  scan,
  state,
  onReview,
  onShow,
}: {
  path: string
  scan: ReactNode
  state: ReturnType<typeof useCollectionActivity>
  onReview: (provider?: string, explain?: boolean) => void
  onShow: (
    scope: 'all' | 'outside' | 'library',
    status?: CollectionMetadataStatus,
    provider?: string,
  ) => void
}) {
  const logo = useProviderLogoUrl()
  const coverage = useCollectionMetadataPreview(path, {
    query: { libraryScope: 'outside', sortBy: 'position', direction: 'asc' },
    selection: { kind: 'matching', excludedIds: [] },
    providers: ['spotify'],
    limit: '25',
  })
  const { activity, batch, pause, published } = state
  const batchId = activity.data?.batchId
  const paused = activity.data?.paused === true
  const data = coverage.data
  const reviewCount =
    data?.items.filter((item) => item.review.length).length ?? 0
  const failedCount =
    data?.items.filter((item) => item.failed.length).length ?? 0
  const outside = data?.outsideCount ?? 0
  return (
    <>
      <Section title="Latest activity" flush>
        <div className="data-stack">
          <div className="ds-actions">
            <span>Collection</span>
            {scan}
          </div>
          <div className="ds-actions">
            <span>Album metadata</span>
            <CollectionBatchStatus batch={batch} />
            {batchId && batch?.entry && (
              <Link href={batchJobsHref(batchId, 'album')}>
                {formatItemCount(published, jobNoun)} succeeded
              </Link>
            )}
            {batchId && batch?.active && (
              <Button
                size="xs"
                disabled={pause.isPending}
                onClick={() => pause.mutate({ batchId, paused: !paused })}
              >
                {paused ? 'Resume batch' : 'Pause batch'}
              </Button>
            )}
            {paused && <Status state="paused" />}
            {batchId && !batch?.entry && !batch?.feedback && (
              <Link href={batchJobsHref(batchId, 'album')}>Open batch</Link>
            )}
            {activity.isSuccess && !batchId && <span>No metadata jobs</span>}
          </div>
          {activity.isError && (
            <Notice
              action={
                <ReadButton size="xs" read={activity.refetch}>
                  Retry
                </ReadButton>
              }
            >
              Could not load collection activity.
            </Notice>
          )}
          {pause.isError && (
            <Notice
              tone="danger"
              action={
                <ReadButton size="xs" read={activity.refetch}>
                  Check status
                </ReadButton>
              }
            >
              {errorMessage(pause.error, 'Could not update the batch.')}
            </Notice>
          )}
        </div>
      </Section>
      <Section
        title="Outside library"
        aside={
          <Button
            size="sm"
            disabled={batch?.active || paused}
            onClick={() => onReview()}
          >
            Scrape albums…
          </Button>
        }
      >
        {!data ? (
          <State
            title={
              coverage.isError ? 'Could not load coverage' : 'Loading coverage…'
            }
            error={coverage.isError}
            size="sm"
            action={
              coverage.isError ? (
                <ReadButton size="xs" read={coverage.refetch}>
                  Retry
                </ReadButton>
              ) : undefined
            }
          />
        ) : (
          <div className="data-stack">
            <div className="ds-actions">
              <Button variant="link" onClick={() => onShow('outside')}>
                {formatItemCount(outside, albumNoun)}
              </Button>
              {reviewCount > 0 && (
                <Button
                  variant="link"
                  onClick={() => onShow('outside', 'review')}
                >
                  {formatCount(reviewCount)} to review
                </Button>
              )}
              {failedCount > 0 && (
                <Button
                  variant="link"
                  onClick={() => onShow('outside', 'failed')}
                >
                  {formatCount(failedCount)} failed
                </Button>
              )}
            </div>
            {data.providers.map((provider) => (
              <div className="ds-coverage" key={provider.id}>
                <span className="ds-cell-id">
                  <ProviderMark
                    name={provider.label}
                    src={logo(provider.id)}
                    hidden
                  />
                  <span className="ds-truncate">{provider.label}</span>
                </span>
                <Meter value={outside ? (provider.have / outside) * 100 : 0} />
                <Button
                  variant="link"
                  size="xs"
                  aria-label={`${provider.label}: ${formatCount(provider.have)} of ${formatCount(outside)} albums`}
                  onClick={() => onShow('outside', 'have', provider.id)}
                >
                  {formatCount(provider.have)} / {formatCount(outside)}
                </Button>
                <span className="ds-actions">
                  <Button
                    variant="link"
                    size="xs"
                    onClick={() => onShow('outside', 'missing', provider.id)}
                  >
                    {formatCount(provider.missing)} missing
                  </Button>
                  <Button
                    size="xs"
                    aria-label={`Scrape ${provider.label}`}
                    disabled={!provider.eligible || batch?.active || paused}
                    onClick={() => onReview(provider.id)}
                  >
                    Scrape…
                  </Button>
                  {!provider.eligible &&
                    provider.missing > 0 &&
                    !batch?.active &&
                    !paused && (
                      <Button
                        size="xs"
                        variant="link"
                        aria-label={`Why ${provider.label} is unavailable`}
                        onClick={() => onReview(provider.id, true)}
                      >
                        Why unavailable
                      </Button>
                    )}
                </span>
              </div>
            ))}
          </div>
        )}
      </Section>
      {batchId && batch?.active && (
        <Notice
          action={
            <Link href={batchJobsHref(batchId, 'album')}>Open batch</Link>
          }
        >
          {paused
            ? 'The album batch is paused.'
            : 'An album batch is in progress.'}
        </Notice>
      )}
      <Section title="Library additions">
        <div className="data-stack">
          <div className="ds-actions">
            <Button variant="link" onClick={() => onShow('library')}>
              {activity.data?.counts
                ? `${formatCount(activity.data.counts.library)} in library`
                : 'Show albums in library'}
            </Button>
            <AlbumAutomaticLookups />
          </div>
          {activity.data?.additions?.map((addition) => (
            <CollectionAddition key={addition.id} {...addition} />
          ))}
        </div>
      </Section>
    </>
  )
}

function CollectionAddition({
  id,
  title,
  jobId,
}: {
  id: string
  title: string
  jobId: string
}) {
  const receipt = useSubmittedJob(jobId)
  return (
    <div className="ds-actions">
      <DetailLink kind="album" id={id}>
        {title}
      </DetailLink>
      <SubmittedJobIndicator receipt={receipt} name="Album metadata" />
    </div>
  )
}

type Evidence =
  | 'affected'
  | 'selection'
  | { provider: string; eligibleOnly: boolean }
type MetadataItem = AlbumCollectionMetadataPreview['items'][number]

export function collectionMetadataEvidence(
  items: MetadataItem[],
  evidence: Evidence,
) {
  if (evidence === 'affected')
    return items.filter(
      (item) => item.blocked.length || item.failed.length || item.review.length,
    )
  if (evidence === 'selection') return items
  const { provider, eligibleOnly } = evidence
  if (eligibleOnly)
    return items.filter((item) => item.eligible.includes(provider))
  return items.filter(
    (item) =>
      item.have.includes(provider) ||
      item.eligible.includes(provider) ||
      item.review.includes(provider) ||
      item.failed.includes(provider) ||
      item.blocked.some((entry) => entry.provider === provider),
  )
}

export function CollectionMetadataReview({
  path,
  request,
  onClose,
  onQueued,
  onNavigate,
  onShowOutside,
}: {
  path: string
  request: CollectionMetadataRequest
  onClose: () => void
  onQueued: (receipt: CollectionMetadataReceipt) => void
  onNavigate: (request: CollectionMetadataRequest) => void
  onShowOutside: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const logo = useProviderLogoUrl()
  const [providers, setProviders] = useState(
    request.draft?.providers ?? [request.provider ?? 'spotify'],
  )
  const [limit, setLimit] = useState<AlbumCollectionMetadataInput['limit']>(
    request.draft?.limit ?? (request.explicitSelection ? 'all' : '25'),
  )
  const [evidence, setEvidence] = useState(request.draft?.evidence)
  const [visible, setVisible] = useState(firstAlbumPage)
  const sizeId = useId()
  const previous = useRef<{ token: string; batchId: string } | null>(null)
  const input = {
    query: request.query,
    selection: request.selection,
    providers,
    limit,
  }
  const preview = useCollectionMetadataPreview(path, input)
  const queue = useMutation({
    mutationFn: (plan: AlbumCollectionMetadataPreview) => {
      if (previous.current?.token !== plan.token)
        previous.current = { token: plan.token, batchId: crypto.randomUUID() }
      return fetchApiData(
        apiBaseUrl,
        `${path}/metadata-jobs`,
        EnrichmentResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({
            ...input,
            token: plan.token,
            batchId: previous.current.batchId,
            confirmBroadRun: plan.jobCount > 5,
          }),
        },
      )
    },
    onSuccess: (receipt) => {
      void client.invalidateQueries({ queryKey: activityKey(path) })
      void client.invalidateQueries({ queryKey: previewKey(path) })
      void client.invalidateQueries({ queryKey: ['jobs'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
      if (receipt.queued) onQueued(receipt)
    },
  })
  const data = preview.data
  const snapshot = preview.isPlaceholderData ? undefined : data
  const overLimit = (snapshot?.jobCount ?? 0) > maximumJobs
  const stale =
    typeof queue.error === 'object' &&
    queue.error !== null &&
    'statusCode' in queue.error &&
    queue.error.statusCode === 409
  const issues = data && collectionMetadataEvidence(data.items, 'affected')
  const items =
    data &&
    (evidence
      ? collectionMetadataEvidence(data.items, evidence)
      : data.items.filter((item) => item.queued.length))
  function inspect(next: Evidence) {
    setVisible(firstAlbumPage)
    setEvidence(next)
  }
  function openEvidence(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return
    onNavigate({ ...request, draft: { providers, limit, evidence } })
  }
  return (
    <BrowseSelectionDialog
      title="Scrape albums"
      onClose={onClose}
      pending={queue.isPending}
    >
      <div className="data-stack">
        {data && (
          <>
            <div className="ds-actions">
              <Status state="done">Outside library</Status>
              <Button
                variant="link"
                size="xs"
                onClick={() => inspect('selection')}
              >
                {formatItemCount(data.outsideCount, albumNoun)}
              </Button>
              {data.total > data.outsideCount && (
                <span>
                  {formatCount(data.total - data.outsideCount)} in library
                  excluded
                </span>
              )}
            </div>
            {data.outsideCount === 0 ? (
              <Notice
                action={
                  <Button size="xs" onClick={onShowOutside}>
                    Show outside library
                  </Button>
                }
              >
                {data.total
                  ? 'These albums are already in your library.'
                  : 'No albums match these filters.'}
              </Notice>
            ) : (
              <>
                <div className="ds-selection-source-list">
                  {data.providers.map((provider) => (
                    <div className="ds-selection-source" key={provider.id}>
                      <BrowseSelectionCheckbox
                        id={`${sizeId}-provider-${provider.id}`}
                        checked={providers.includes(provider.id)}
                        disabled={
                          queue.isPending ||
                          (!provider.eligible &&
                            !providers.includes(provider.id))
                        }
                        onChange={(event) => {
                          const checked = event.currentTarget.checked
                          setVisible(firstAlbumPage)
                          setProviders((current) =>
                            checked
                              ? [...current, provider.id]
                              : current.filter((id) => id !== provider.id),
                          )
                        }}
                      />
                      <label
                        htmlFor={`${sizeId}-provider-${provider.id}`}
                        className="ds-cell-id"
                      >
                        <ProviderMark
                          name={provider.label}
                          src={logo(provider.id)}
                          hidden
                        />
                        <span>
                          {provider.label}
                          {provider.id === 'serply' && (
                            <small>Paid search · verified release URLs</small>
                          )}
                        </span>
                      </label>
                      <Button
                        variant="link"
                        size="xs"
                        onClick={() =>
                          inspect({
                            provider: provider.id,
                            eligibleOnly: provider.eligible > 0,
                          })
                        }
                      >
                        {provider.eligible
                          ? `${formatCount(provider.eligible)} eligible`
                          : 'None eligible'}
                      </Button>
                    </div>
                  ))}
                </div>
                <div className="ds-actions">
                  <label htmlFor={sizeId}>Albums</label>
                  <Select
                    id={sizeId}
                    value={limit}
                    disabled={queue.isPending || request.explicitSelection}
                    onChange={(event) => {
                      const value = event.target.value
                      if (value === '25' || value === '100' || value === 'all')
                        setLimit(value)
                    }}
                  >
                    {request.explicitSelection ? (
                      <option value="all">Selected albums</option>
                    ) : (
                      <>
                        <option value="25">First 25 eligible</option>
                        <option value="100">First 100 eligible</option>
                        <option value="all">All eligible</option>
                      </>
                    )}
                  </Select>
                  <span>In list order</span>
                </div>
              </>
            )}
            {!!issues?.length && (
              <Button
                variant="link"
                size="xs"
                onClick={() => inspect('affected')}
              >
                {formatItemCount(issues.length, albumNoun)} need attention
              </Button>
            )}
          </>
        )}
        {preview.isFetching && (
          <span role="status">Checking eligible albums…</span>
        )}
        {preview.isError && (
          <Notice
            tone="danger"
            action={
              <ReadButton size="xs" read={preview.refetch}>
                Retry
              </ReadButton>
            }
          >
            {errorMessage(preview.error, 'Could not check eligible albums.')}
          </Notice>
        )}
        {!providers.length && <Notice>Choose a provider.</Notice>}
        {!!snapshot?.paidCount && (
          <Notice tone="attention">
            {formatItemCount(snapshot.paidCount, paidNoun)} maximum.
          </Notice>
        )}
        {overLimit ? (
          <Notice tone="attention">
            This selection exceeds {formatCount(maximumJobs)} jobs.{' '}
            {request.explicitSelection
              ? 'Choose fewer providers or a smaller album selection.'
              : 'Choose fewer providers, First 25, or First 100.'}
          </Notice>
        ) : (
          !!snapshot &&
          snapshot.jobCount > 100 && (
            <Notice tone="attention">
              Large batch. Provider limits apply. You can pause or cancel the
              remaining jobs.
            </Notice>
          )
        )}
        {snapshot && !snapshot.jobCount && snapshot.outsideCount > 0 && (
          <Notice
            action={
              <Button size="xs" onClick={() => inspect('selection')}>
                Check selection
              </Button>
            }
          >
            No eligible albums in this selection.
          </Notice>
        )}
        {snapshot && snapshot.jobCount > 0 && !evidence && (
          <details>
            <summary>
              {formatItemCount(snapshot.jobCount, jobNoun)} across{' '}
              {formatItemCount(snapshot.albumCount, albumNoun)}
            </summary>
            <MetadataEvidence
              items={items ?? []}
              visible={visible}
              onMore={() => setVisible(visible + firstAlbumPage)}
              onOpen={openEvidence}
            />
          </details>
        )}
        {evidence && (
          <Section title="Albums">
            <MetadataEvidence
              items={items ?? []}
              visible={visible}
              provider={
                typeof evidence === 'object' ? evidence.provider : undefined
              }
              onMore={() => setVisible(visible + firstAlbumPage)}
              onOpen={openEvidence}
            />
            <Button size="xs" onClick={() => setEvidence(undefined)}>
              Back to review
            </Button>
          </Section>
        )}
        {queue.isError && (
          <Notice tone="danger">
            {errorMessage(queue.error, 'Could not queue jobs.')}
            <div className="ds-actions">
              {previous.current && !stale && (
                <Link href={batchJobsHref(previous.current.batchId, 'album')}>
                  Check jobs
                </Link>
              )}
              <ReadButton
                size="xs"
                read={() => {
                  queue.reset()
                  return preview.refetch()
                }}
              >
                Refresh preview
              </ReadButton>
            </div>
          </Notice>
        )}
        {queue.data?.warnings.map((warning) => (
          <Notice key={warning}>{warning}</Notice>
        ))}
        <div className="ds-actions">
          <Button disabled={queue.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={
              !snapshot?.jobCount ||
              overLimit ||
              preview.isFetching ||
              preview.isError ||
              queue.isPending ||
              queue.isError
            }
            onClick={() => {
              if (snapshot) queue.mutate(snapshot)
            }}
          >
            {queue.isPending
              ? 'Queueing…'
              : snapshot
                ? `Queue ${formatItemCount(snapshot.jobCount, jobNoun)}`
                : 'Queue jobs'}
          </Button>
        </div>
      </div>
    </BrowseSelectionDialog>
  )
}

function MetadataEvidence({
  items,
  visible,
  onMore,
  onOpen,
  provider,
}: {
  items: MetadataItem[]
  visible: number
  onMore: () => void
  onOpen: (event: MouseEvent<HTMLAnchorElement>) => void
  provider?: string
}) {
  if (!items.length) return <State size="sm" title="No matching albums" />
  return (
    <div className="data-stack">
      <ul className="ds-selection-source-list" aria-label="Affected albums">
        {items.slice(0, visible).map((item) => (
          <li key={item.id} className="ds-selection-source">
            <span className="ds-muted ds-num">
              {collectionPosition(item.position)}
            </span>
            <span>
              <DetailLink kind="album" id={item.id} onClick={onOpen}>
                {item.title}
              </DetailLink>
              <small>
                {[item.artists.join(', '), item.inLibrary && 'In library']
                  .filter(Boolean)
                  .join(' · ')}
              </small>
              {provider && item.have.includes(provider) && (
                <small>
                  <DetailLink
                    kind="album"
                    id={item.id}
                    tab="sources"
                    view={{ sourceProvider: provider }}
                    onClick={onOpen}
                  >
                    View saved metadata
                  </DetailLink>
                </small>
              )}
              {item.blocked
                .filter((entry) => !provider || entry.provider === provider)
                .map(({ provider, reason }) => (
                  <small key={`${provider}:${reason}`}>
                    {reason}{' '}
                    {provider === 'serply' && reason.startsWith('Verify') ? (
                      <ConfirmAlbumRym id={item.id} />
                    ) : reason.startsWith('Marked no match.') ? (
                      <Link
                        href="/albums/matches?matchView=decisions"
                        onClick={onOpen}
                      >
                        Open decisions
                      </Link>
                    ) : (
                      <DetailLink
                        kind="album"
                        id={item.id}
                        tab="sources"
                        view={{
                          sourceProvider: provider,
                          ...(provider === 'serply'
                            ? { sourceMode: 'edit' }
                            : {}),
                        }}
                        onClick={onOpen}
                      >
                        {provider === 'serply'
                          ? 'Check release URL'
                          : 'Sources'}
                      </DetailLink>
                    )}
                  </small>
                ))}
            </span>
            <span className="ds-actions">
              {item.review.map((provider) => (
                <DetailLink
                  key={provider}
                  kind="album"
                  id={item.id}
                  tab="sources"
                  view={{ sourceProvider: provider, sourceMode: 'match' }}
                  onClick={onOpen}
                >
                  Review
                </DetailLink>
              ))}
              {item.failed.map((provider) => (
                <DetailLink
                  key={provider}
                  kind="album"
                  id={item.id}
                  tab="sources"
                  view={{ sourceProvider: provider, sourceMode: 'history' }}
                  onClick={onOpen}
                >
                  Failed attempt
                </DetailLink>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {visible < items.length && (
        <Button size="xs" onClick={onMore}>
          Show more albums
        </Button>
      )}
    </div>
  )
}
