'use client'

import type { LibraryPlaylistLibrary } from '@repo/schemas/library-playlists'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import { formatCount } from '@repo/ui/lib/format'
import { libraryDetailKinds, libraryItemCount } from '@/utils/library-playlists'
import {
  BrowseSelectionEvidence,
  useBrowseSelectionIdentities,
} from './browse-selection-dialog'
import { DetailLink } from './detail-link'
import { PlaylistConfirmationStep } from './playlist-duplicates-step'

export class PlaylistAdmissionError extends Error {
  constructor(
    readonly failures: readonly { id: string; message: string }[],
    readonly admitted: number,
  ) {
    super('Some selected items could not be added to the library.')
  }
}

export function PlaylistAdmissionConfirmation({
  headingId,
  library,
  ids,
  destination,
  action,
  error,
  feedback,
  busy,
  onCancel,
  onConfirm,
}: {
  headingId: string
  library: LibraryPlaylistLibrary
  ids: readonly string[]
  destination: string
  action: string
  error: unknown
  feedback?: ButtonFeedback
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const partial = error instanceof PlaylistAdmissionError ? error : null
  const sample = partial?.failures.slice(0, 5) ?? []
  const details = useBrowseSelectionIdentities(
    library,
    sample.map(({ id }) => id),
    sample.length > 0,
  )
  const titles = new Map(
    details.data?.items.map(({ id, title }) => [id, title]),
  )
  const count = libraryItemCount(library, ids.length)
  return (
    <PlaylistConfirmationStep
      headingId={headingId}
      title={`Add ${count} to the library?`}
      actions={
        <>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={onConfirm}
            feedback={feedback}
          >
            {error ? 'Retry' : action}
          </Button>
        </>
      }
    >
      <p>{destination}</p>
      <BrowseSelectionEvidence
        label="Items to add to the library"
        ids={ids}
        table={library}
        identityLabel="Title"
        initiallyOpen
      />
      {partial && (
        <>
          <Notice tone="danger">
            {formatCount(partial.failures.length)} could not be added to the
            library.
            {partial.admitted > 0 &&
              ` ${formatCount(partial.admitted)} already added.`}
            {' The playlist has not been changed.'}
          </Notice>
          <ul className="ds-pop-evidence">
            {sample.map(({ id, message }) => (
              <li key={id}>
                <DetailLink id={id} kind={libraryDetailKinds[library]}>
                  {titles.get(id) ?? id}
                </DetailLink>
                {' · '}
                {message}
              </li>
            ))}
          </ul>
          {partial.failures.length > sample.length && (
            <BrowseSelectionEvidence
              label="Items that could not be added"
              ids={partial.failures.map(({ id }) => id)}
              table={library}
              identityLabel="Title"
            />
          )}
        </>
      )}
    </PlaylistConfirmationStep>
  )
}
