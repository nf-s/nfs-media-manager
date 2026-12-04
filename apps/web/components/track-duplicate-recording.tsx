'use client'

import Link from 'next/link'
import { useMutation } from '@tanstack/react-query'
import type { TrackDuplicateRecordingComparison } from '@repo/schemas/track-duplicates'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { detailPageHref } from '@/utils/detail-inspector'
import { checkTrackDuplicateRecording } from '@/utils/track-duplicates'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

const relations = {
  same: 'Same MusicBrainz recording',
  different: 'Different MusicBrainz recordings',
  'name-overlap': 'MusicBrainz candidates overlap by name',
  unresolved: 'MusicBrainz could not confirm this pair',
}

const reasons = {
  'not-configured': 'Local MusicBrainz is unavailable',
  unreachable: 'Local MusicBrainz could not be reached',
  timeout: 'Local MusicBrainz timed out',
  'out-of-date': 'Local MusicBrainz needs an update',
  error: 'Local MusicBrainz returned an error',
}

const evidenceLabels = {
  confirmed: 'Resolved recording ID',
  name: 'Name candidates',
  conflict: 'Conflicting recording evidence',
  incomplete: 'Incomplete lookup',
  unavailable: 'Local MusicBrainz is unavailable',
  unmatched: 'No recording found',
}

function RecordingComparison({
  result,
}: {
  result: TrackDuplicateRecordingComparison
}) {
  return (
    <div aria-live="polite">
      <strong>{relations[result.relation]}</strong>
      <KeyValues
        items={result.tracks.map(({ id, title, by, evidence }, index) => ({
          label: index === 0 ? 'First track' : 'Second track',
          value: (
            <div>
              <strong>{by ? `${title} by ${by}` : title}</strong>
              <div>
                {evidence?.reason
                  ? reasons[evidence.reason]
                  : evidence
                    ? evidenceLabels[evidence.status]
                    : 'No lookup available'}
              </div>
              {evidence?.recordings.map(({ mbid }) => (
                <div key={mbid}>
                  <a
                    className="underline"
                    href={`https://musicbrainz.org/recording/${mbid}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {mbid}
                  </a>
                </div>
              ))}
              {evidence?.snapshotId && (
                <Link
                  className="underline"
                  href={detailPageHref(
                    { kind: 'track', id },
                    new URLSearchParams({
                      tab: 'sources',
                      sourceProvider: 'musicbrainz',
                      sourceMode: 'history',
                      sourceSnapshot: evidence.snapshotId,
                    }),
                  )}
                  prefetch={false}
                >
                  Saved response
                </Link>
              )}
            </div>
          ),
        }))}
      />
    </div>
  )
}

export function TrackDuplicateRecordingCheck({
  groupId,
  trackIds,
}: {
  groupId: string
  trackIds: [string, string]
}) {
  const { apiBaseUrl } = useConfig()
  const check = useMutation({
    mutationFn: () =>
      checkTrackDuplicateRecording(apiBaseUrl, { groupId, trackIds }),
  })
  return (
    <div>
      <ReadButton
        size="xs"
        read={() => check.mutateAsync()}
        loadingLabel="Checking MusicBrainz…"
        loadedLabel="MusicBrainz checked"
      >
        {check.isError ||
        check.data?.tracks.some(
          ({ evidence }) =>
            evidence?.status === 'unavailable' ||
            evidence?.status === 'incomplete',
        )
          ? 'Retry MusicBrainz check'
          : 'Check MusicBrainz'}
      </ReadButton>
      {check.isError && (
        <div role="alert">
          {errorMessage(check.error, 'Could not check MusicBrainz.')}
        </div>
      )}
      {check.data && <RecordingComparison result={check.data} />}
    </div>
  )
}
