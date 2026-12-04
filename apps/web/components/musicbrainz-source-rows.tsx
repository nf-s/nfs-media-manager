'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import {
  coreAlbumAddressServiceNames,
  MusicBrainzCoreSelectionSchema,
  MusicBrainzSourcesSchema,
  type MusicBrainzCoreScope,
  type MusicBrainzCoreState,
  type MusicBrainzSourceActionSchema,
} from '@repo/schemas/musicbrainz-core'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import {
  formatDate,
  formatPartialDate,
  formatTrackLength,
} from '@repo/ui/lib/format'
import { fetchApiData } from '@/utils/api'
import { providerLabel } from '@/utils/field-provenance'
import type { SourceMatch } from '@/utils/source-rows'
import { FindMatch } from './find-match'
import { errorMessage } from './lastfm-sync'
import { CoreAlbumSeriesMemberships } from './media-collection-memberships'
import { MusicBrainzCoreAlbumData } from './musicbrainz-core-album-data'
import { providerHref, type ProviderSourceRow } from './provider-sources'
import { useConfig } from './providers'

export const musicBrainzCoreProvider = 'musicbrainz-core'
const coreLabel = providerLabel(musicBrainzCoreProvider)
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
                        value: formatPartialDate(comparison.releaseDate),
                      }
                    : undefined,
                  comparison.sourceDate
                    ? {
                        label: 'Core release date',
                        value: formatPartialDate(comparison.sourceDate),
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
  const missingMatch: SourceMatch = query.data
    ? { state: 'attention', label: 'Needs ID' }
    : query.isError
      ? { state: 'attention', label: 'Could not load match' }
      : { state: 'running', label: 'Loading match' }
  const core = query.data?.core
  const coreImport = query.data?.coreImport
  const coreAlbum = query.data?.coreAlbum
  const albumAddresses = query.data?.coreAlbumAddresses ?? []
  const accepted = core?.status === 'automatic' || core?.status === 'manual'
  const series = accepted ? (query.data?.coreSeries ?? []) : []
  const recording = scope.kind === 'track' ? query.data?.recording : null
  const recordingLink = recording
    ? {
        provider: liveProvider,
        label: 'Recording',
        url: `https://musicbrainz.org/recording/${recording.externalId}`,
      }
    : null
  const recordingDetails = recording
    ? () => (
        <KeyValues
          items={[
            {
              label: 'Recording ID supplied by',
              value:
                recording.provider === musicBrainzCoreProvider
                  ? coreLabel
                  : providerLabel(recording.provider),
            },
            { label: 'Recording ID', value: recording.externalId },
          ]}
        />
      )
    : undefined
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
      : coreImport
        ? [
            {
              provider: musicBrainzCoreProvider,
              label: 'Release group',
              url: `https://musicbrainz.org/release-group/${coreImport.groupId}`,
            },
          ]
        : []
  rows.push({
    id: musicBrainzCoreProvider,
    label: coreLabel,
    href: providerHref(musicBrainzCoreProvider),
    identifier: accepted
      ? primary?.externalId
      : (coreImport?.groupId ?? (!core ? recording?.externalId : undefined)),
    updatedAt: core?.updatedAt ?? coreImport?.updatedAt,
    links: coreLinks.length
      ? coreLinks
      : !core && recordingLink
        ? [recordingLink]
        : [],
    identifierDetails: !core ? recordingDetails : undefined,
    match: accepted
      ? {
          state: 'done',
          label: core.status === 'manual' ? 'Manually matched' : 'Matched',
        }
      : core?.status === 'dismissed'
        ? { state: 'attention', label: 'Dismissed' }
        : coreImport
          ? { state: 'done', label: 'Imported' }
          : recording
            ? { state: 'never', label: 'ID known' }
            : missingMatch,
    blocks: [
      ...(core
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
        : coreImport
          ? [
              {
                title: 'Import evidence',
                content: (
                  <KeyValues
                    items={[
                      {
                        label: 'Source',
                        value: `${coreLabel} series import`,
                      },
                      { label: 'Release group ID', value: coreImport.groupId },
                      {
                        label: 'Snapshot date',
                        value: formatDate(coreImport.snapshotDate),
                      },
                      { label: 'Revision', value: coreImport.revision },
                      {
                        label: 'Mirror commit',
                        value: coreImport.mirrorCommit,
                      },
                    ]}
                  />
                ),
              },
            ]
          : []),
      ...(albumAddresses.length
        ? [
            {
              title: 'Provider identifiers',
              content: (
                <ul className="data-picker">
                  {albumAddresses.map((address) => (
                    <li
                      key={JSON.stringify([
                        address.service,
                        address.referenceType,
                        address.externalId,
                        address.scope,
                      ])}
                    >
                      <span>
                        {coreAlbumAddressServiceNames[address.service]} ·{' '}
                        {address.scope === 'release'
                          ? 'Edition'
                          : 'Release group'}{' '}
                        · {address.referenceType}
                      </span>
                      <a
                        className="data-wrap"
                        href={address.url}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {address.externalId}
                      </a>
                    </li>
                  ))}
                </ul>
              ),
            },
          ]
        : []),
      ...(coreAlbum
        ? [
            {
              title: 'Album data',
              content: (
                <MusicBrainzCoreAlbumData
                  key={`${coreAlbum.revision}:${coreAlbum.groupId}:${coreAlbum.releaseId ?? ''}`}
                  pin={coreAlbum}
                />
              ),
            },
          ]
        : []),
    ],
    sections: scope.kind === 'album' && (
      <CoreAlbumSeriesMemberships id={scope.id} series={series} />
    ),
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
      identifier: recording?.externalId,
      identifierDetails: recordingDetails,
      updatedAt: query.data?.liveReadAt ?? undefined,
      links: recordingLink ? [recordingLink] : [],
      match:
        live?.manual && live.externalId === recording?.externalId
          ? { state: 'done', label: 'Manually matched' }
          : recording
            ? { state: 'never', label: 'ID known' }
            : missingMatch,
      findMatch: (context) => (
        <FindMatch
          scope={scope}
          provider={liveProvider}
          label={liveLabel}
          context={context}
          onRead={() => {
            void client.invalidateQueries({ queryKey, exact: true })
          }}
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
