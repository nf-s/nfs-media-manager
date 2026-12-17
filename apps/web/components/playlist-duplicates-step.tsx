'use client'

import type { ReactNode } from 'react'
import type { LibraryPlaylistDuplicates } from '@repo/schemas/library-playlists'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import {
  allPresent,
  duplicateEvidence,
  duplicatesLine,
  duplicatesMore,
  singleTitle,
  type DuplicatesCheck,
  type PlaylistSubject,
} from '@/utils/library-playlists'

/** A confirmation inside the playlist picker, with its existing action layout. */
export function PlaylistConfirmationStep({
  headingId,
  title,
  children,
  actions,
}: {
  headingId: string
  title: string
  children: ReactNode
  actions: ReactNode
}) {
  return (
    <>
      <div className="ds-pop-head ds-truncate" id={headingId} title={title}>
        {title}
      </div>
      <div className="ds-pop-form">
        {children}
        <span className="ds-actions">{actions}</span>
      </div>
    </>
  )
}

/**
 * The duplicates step, headed by the playlist's name: how much of the
 * selection is there with the first five as evidence, then Cancel, Add again
 * and, when only some are there, Skip duplicates.
 */
export function PickerDuplicatesStep({
  headingId,
  subject,
  playlistName,
  check,
  feedback,
  busy,
  onCancel,
  onBack,
  onAdd,
}: {
  headingId: string
  subject: PlaylistSubject
  playlistName: string
  check: DuplicatesCheck | null
  feedback: (
    duplicates: LibraryPlaylistDuplicates,
  ) => ButtonFeedback | undefined
  busy: boolean
  onCancel: () => void
  onBack?: () => void
  onAdd: (duplicates: LibraryPlaylistDuplicates) => void
}) {
  const every = allPresent(subject, check)
  const more = check && duplicatesMore(check)
  return (
    <PlaylistConfirmationStep
      headingId={headingId}
      title={playlistName}
      actions={
        <>
          {onBack && (
            <Button variant="ghost" disabled={busy} onClick={onBack}>
              Back
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant={every ? 'primary' : 'default'}
            feedback={feedback('again')}
            disabled={busy}
            onClick={() => onAdd('again')}
          >
            Add again
          </Button>
          {!every && (
            <Button
              variant="primary"
              feedback={feedback('skip')}
              disabled={busy}
              onClick={() => onAdd('skip')}
            >
              Skip duplicates
            </Button>
          )}
        </>
      }
    >
      <b>{duplicatesLine(subject, check)}</b>
      {singleTitle(subject) === null && check && check.sample.length > 0 && (
        <ul className="ds-pop-evidence">
          {check.sample.map((item) => (
            <li key={item.id} className="ds-truncate">
              {duplicateEvidence(item)}
            </li>
          ))}
          {more && <li className="ds-muted">{more}</li>}
        </ul>
      )}
    </PlaylistConfirmationStep>
  )
}
