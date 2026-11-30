'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import {
  MusicBrainzCoreSelectionSchema,
  MusicBrainzSourcesSchema,
  type MusicBrainzCoreScope,
  type MusicBrainzCoreState,
  type MusicBrainzSourceActionSchema,
} from '@repo/schemas/musicbrainz-core'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { formatDate, formatTrackLength } from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import { FindMatch } from './find-match'
import { errorMessage } from './lastfm-sync'
import { providerHref, type ProviderSourceRow } from './provider-sources'
import { useConfig } from './providers'

export const musicBrainzCoreProvider = 'musicbrainz-core'
const coreLabel = 'MusicBrainz Core'
const liveProvider = 'musicbrainz'
const liveLabel = 'MusicBrainz API'
const path = '/api/v1/find-match/musicbrainz'

const matchEvidenceLabels: Record<string, string> = {
  manual: 'Manually selected',
  'release-group': 'Known release group ID',
  release: 'Known release edition ID',
  barcode: 'Release barcode',
  'streaming-link': 'Streaming release link',
  'title-and-artist': 'Album title, artist credits and compatible year',
  recording: 'Known recording ID',
  artist: 'Known artist ID',
  isrc: 'ISRC with matching recording details',
  'spotify-track': 'Spotify track ID and recording details',
  'tidal-track': 'TIDAL track ID and recording details',
  'spotify-artist': 'Spotify artist ID and name',
  'tidal-artist': 'TIDAL artist ID and name',
  'recording-title': 'Recording title, artist credits and duration',
}

function MatchEvidence({
  state,
  onDismiss,
}: {
  state: MusicBrainzCoreState
  onDismiss: () => Promise<unknown>
}) {
  const dismiss = useMutation({ retry: false, mutationFn: onDismiss })
  const comparison = state.evidence.comparison
  return (
    <div className="data-stack">
      <KeyValues
        items={[
          {
            label: 'Snapshot date',
            value: formatDate(state.evidence.snapshotDate),
          },
          { label: 'Revision', value: state.evidence.revision },
          {
            label:
              state.status === 'dismissed' ? 'Previous match' : 'Why matched',
            value:
              matchEvidenceLabels[state.evidence.matchedBy] ??
              state.evidence.matchedBy,
          },
          ...(comparison
            ? [
                { label: 'Item title or name', value: comparison.title },
                { label: 'Core title or name', value: comparison.sourceTitle },
                ...[
                  comparison.artists.length
                    ? {
                        label: 'Item artists',
                        value: comparison.artists.join(', '),
                      }
                    : undefined,
                  comparison.sourceArtists.length
                    ? {
                        label: 'Core artists',
                        value: comparison.sourceArtists.join(', '),
                      }
                    : undefined,
                  comparison.releaseDate
                    ? {
                        label: 'Item release date',
                        value: comparison.releaseDate,
                      }
                    : undefined,
                  comparison.sourceDate
                    ? {
                        label: 'Core release date',
                        value: comparison.sourceDate,
                      }
                    : undefined,
                  comparison.durationSec !== undefined
                    ? {
                        label: 'Item duration',
                        value: formatTrackLength(comparison.durationSec * 1000),
                      }
                    : undefined,
                  comparison.sourceDurationSec !== undefined
                    ? {
                        label: 'Core duration',
                        value: formatTrackLength(
                          comparison.sourceDurationSec * 1000,
                        ),
                      }
                    : undefined,
                ].filter((item) => item !== undefined),
              ]
            : []),
          ...state.evidence.identities.map((identity) => ({
            label: `${providerLabel(identity.provider)} ${identity.referenceType.replaceAll('-', ' ')}`,
            value: identity.externalId,
          })),
        ]}
      />
      {state.status !== 'dismissed' && (
        <div>
          <Button
            size="xs"
            disabled={dismiss.isPending}
            onClick={() => dismiss.mutate()}
            feedback={mutationFeedback(dismiss, {
              pending: 'Dismissing…',
              success: 'Match dismissed',
              error: 'Could not dismiss',
            })}
          >
            Dismiss match
          </Button>
        </div>
      )}
      {dismiss.isError && (
        <Notice tone="danger">
          {errorMessage(dismiss.error, 'Could not dismiss the match.')}
        </Notice>
      )}
    </div>
  )
}

export function useMusicBrainzSourceRows(
  scope: MusicBrainzCoreScope | undefined,
  onSaved?: () => Promise<unknown>,
) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const queryKey = ['history', scope?.id, scope?.kind, 'musicbrainz-matches']
  const query = useQuery({
    queryKey,
    enabled: Boolean(scope),
    queryFn: ({ signal }) =>
      fetchApiData(
        apiBaseUrl,
        `${path}?${new URLSearchParams(scope ?? {})}`,
        MusicBrainzSourcesSchema,
        { signal },
      ),
  })
  async function write(action: z.input<typeof MusicBrainzSourceActionSchema>) {
    const data = await fetchApiData(
      apiBaseUrl,
      path,
      MusicBrainzSourcesSchema,
      { method: 'POST', body: JSON.stringify(action) },
    )
    await client.cancelQueries({ queryKey, exact: true })
    client.setQueryData(queryKey, data)
    void Promise.all([
      client.invalidateQueries({ queryKey: ['history', scope?.id] }),
      onSaved?.(),
    ])
  }
  const rows: ProviderSourceRow[] = []
  if (!scope) return { rows, query }
  const core = query.data?.core
  const accepted = core?.status === 'automatic' || core?.status === 'manual'
  const primary = core?.evidence.identities.find(
    (identity) => identity.provider === liveProvider,
  )
  const coreLinks =
    accepted && core
      ? core.evidence.identities
          .filter((identity) => identity.provider === liveProvider)
          .map((identity) => ({
            provider: musicBrainzCoreProvider,
            label:
              identity.referenceType === 'release-group'
                ? 'Release group'
                : identity.referenceType === 'release'
                  ? 'Edition'
                  : coreLabel,
            url: `https://musicbrainz.org/${identity.referenceType}/${identity.externalId}`,
          }))
      : []
  rows.push({
    id: musicBrainzCoreProvider,
    label: coreLabel,
    href: providerHref(musicBrainzCoreProvider),
    identifier: accepted ? primary?.externalId : undefined,
    updatedAt: core?.updatedAt,
    links: coreLinks,
    match: accepted
      ? {
          state: 'done',
          label: core.status === 'manual' ? 'Manually matched' : 'Matched',
        }
      : core?.status === 'dismissed'
        ? { state: 'attention', label: 'Dismissed' }
        : { state: 'attention', label: 'Needs ID' },
    blocks: core
      ? [
          {
            title: 'Match evidence',
            content: (
              <MatchEvidence
                key={core.updatedAt}
                state={core}
                onDismiss={() =>
                  write({
                    ...scope,
                    action: 'dismiss-core',
                    updatedAt: core.updatedAt,
                  })
                }
              />
            ),
          },
        ]
      : [],
    findMatch: (context) => (
      <FindMatch
        scope={scope}
        provider={musicBrainzCoreProvider}
        label={coreLabel}
        context={context}
        onChoose={(candidate) =>
          write({
            ...scope,
            action: 'choose-core',
            selection: MusicBrainzCoreSelectionSchema.parse({
              referenceType: candidate.referenceType,
              externalId: candidate.externalId,
            }),
          })
        }
      />
    ),
  })
  if (scope.kind === 'track') {
    const live = query.data?.liveRecording
    rows.push({
      id: liveProvider,
      label: liveLabel,
      href: providerHref(liveProvider),
      identifier: live?.externalId,
      updatedAt: live?.updatedAt,
      links: live
        ? [
            {
              provider: liveProvider,
              label: liveLabel,
              url: `https://musicbrainz.org/recording/${live.externalId}`,
            },
          ]
        : [],
      match: live
        ? { state: 'done', label: live.manual ? 'Manually matched' : 'Matched' }
        : { state: 'attention', label: 'Needs ID' },
      findMatch: (context) => (
        <FindMatch
          scope={scope}
          provider={liveProvider}
          label={liveLabel}
          context={context}
          onChoose={(candidate) =>
            write({
              ...scope,
              kind: 'track',
              action: 'choose-live-recording',
              externalId: candidate.externalId,
            })
          }
        />
      ),
    })
  }
  return { rows, query }
}
