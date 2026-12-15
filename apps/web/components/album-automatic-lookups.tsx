'use client'

import { useState, type ReactNode } from 'react'
import {
  AlbumAdmissionStageSchema,
  AlbumAdmissionOptionsSchema,
} from '@repo/schemas/album-admission'
import type { AlbumDetail } from '@repo/schemas/media'
import type { Job } from '@repo/schemas/job'
import { KeyValues, Section } from '@repo/ui/components/ds/facts'
import { Button } from '@repo/ui/components/ui/button'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { ConfirmAlbumRym } from './album-rym-confirmation'
import { DetailLink } from './detail-link'
import { SubmittedJobIndicator, useSubmittedJob } from './job-indicator'

const labels = {
  core: 'Local ID check',
  spotify: 'Spotify',
  'core-after-spotify': 'Local ID recheck',
  musicbrainz: 'MusicBrainz',
  discogs: 'Discogs',
  lastfm: 'Last.fm',
  serply: 'Rate Your Music',
}

const plan = [
  { label: labels.core, value: 'Use saved release IDs, URLs and barcodes.' },
  {
    label: labels.spotify,
    value:
      'Reuse the saved edition and tracks or look them up. Recheck local IDs with the barcode.',
  },
  {
    label: 'MusicBrainz and Discogs',
    value:
      'Use known IDs or verified barcodes before searching. Keep release groups and editions separate.',
  },
  {
    label: labels.lastfm,
    value: 'Use the album URL, album MBID or a MusicBrainz release ID.',
  },
  {
    label: labels.serply,
    value:
      'One paid search for a verified release URL. Otherwise, hold for review.',
  },
]

function AdmissionAttempt({
  id,
  label,
  children,
  prior = [],
}: {
  id: string
  label: string
  children?: ReactNode
  prior?: string[]
}) {
  const original = useSubmittedJob(id)
  const retryId = original.job?.options.retryJobId
  if (
    typeof retryId === 'string' &&
    retryId &&
    retryId !== id &&
    !prior.includes(retryId)
  )
    return (
      <AdmissionAttempt id={retryId} label={label} prior={[...prior, id]} />
    )
  return (
    children ?? (
      <SubmittedJobIndicator
        receipt={original}
        name={prior.length ? label + ' retry' : label}
      />
    )
  )
}

export function AlbumAdmissionSteps({
  job,
}: {
  job: Pick<Job, 'id' | 'options' | 'status'>
}) {
  const options = AlbumAdmissionOptionsSchema.safeParse(job.options).data
  const state = options?.albumAdmission
  const active = job.status === 'queued' || job.status === 'running'
  const child = useSubmittedJob(active ? state?.waitingFor : undefined)
  if (!state || !options) return null
  return (
    <KeyValues
      items={AlbumAdmissionStageSchema.options.flatMap((stage, index) => {
        const step = state.steps[index]
        if (!step && !active) return []
        const label = labels[stage]
        if (stage === 'serply' && state.confirmedRymJobId)
          return [
            {
              label,
              value: (
                <AdmissionAttempt id={state.confirmedRymJobId} label={label} />
              ),
            },
          ]
        const result = step
          ? {
              saved: 'Saved',
              skipped: 'Skipped',
              review: 'Needs review',
              failed: 'Failed',
              cancelled: 'Cancelled',
            }[step.status]
          : 'Waiting'
        const review = step?.status === 'review'
        const local = stage === 'core' || stage === 'core-after-spotify'
        const value = (
          <>
            {step?.childJobId ? (
              <DetailLink kind="job" id={step.childJobId}>
                {result}
              </DetailLink>
            ) : index === state.steps.length && child.jobId ? (
              <SubmittedJobIndicator receipt={child} name={label} />
            ) : (
              result
            )}
            {step?.message && <small> {step.message}</small>}
            {stage === 'serply' && review ? (
              <ConfirmAlbumRym id={options.albumId} jobId={job.id} />
            ) : (
              step &&
              (!local || review) && (
                <>
                  {' '}
                  <DetailLink
                    kind="album"
                    id={options.albumId}
                    tab="sources"
                    view={{
                      sourceProvider: local ? 'musicbrainz-core' : stage,
                      sourceMode: review && !local ? 'match' : 'history',
                    }}
                  >
                    {review && !local ? 'Review match' : 'Sources'}
                  </DetailLink>
                </>
              )
            )}
          </>
        )
        return [
          {
            label,
            value:
              step?.childJobId && step.status !== 'saved' ? (
                <AdmissionAttempt id={step.childJobId} label={label}>
                  {value}
                </AdmissionAttempt>
              ) : (
                value
              ),
          },
        ]
      })}
    />
  )
}

export function AlbumAutomaticLookups({
  album,
}: {
  album?: Pick<AlbumDetail, 'id' | 'metadataJobId'>
}) {
  const [open, setOpen] = useState(false)
  const receipt = useSubmittedJob(album?.metadataJobId)
  const close = () => setOpen(false)
  const explanation = (
    <>
      <KeyValues items={plan} />
      <small>Existing metadata is reused. TIDAL and Sonovault are off.</small>
    </>
  )
  const button = (
    <Button variant="link" onClick={() => setOpen(true)}>
      Automatic lookups
    </Button>
  )
  return (
    <>
      {album && receipt.jobId ? (
        <Section title="Metadata" aside={button}>
          <div className="data-stack">
            <SubmittedJobIndicator receipt={receipt} name="Library addition" />
            {receipt.job && <AlbumAdmissionSteps job={receipt.job} />}
          </div>
        </Section>
      ) : (
        button
      )}
      {open && (
        <BrowseSelectionDialog title="Automatic lookups" onClose={close}>
          <div className="data-stack">
            {explanation}
            <div className="ds-actions">
              <Button onClick={close}>Close</Button>
            </div>
          </div>
        </BrowseSelectionDialog>
      )}
    </>
  )
}
