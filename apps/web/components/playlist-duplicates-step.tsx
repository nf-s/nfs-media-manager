'use client'

import type {
  LibraryPlaylistDuplicates,
  LibraryPlaylistEntryCheck,
} from '@repo/schemas/library-playlists'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import {
  allPresent,
  duplicateEvidence,
  duplicatesLine,
  duplicatesMore,
  singleTitle,
  type PlaylistSubject,
} from '@/utils/library-playlists'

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
  onAdd,
}: {
  headingId: string
  subject: PlaylistSubject
  playlistName: string
  check: LibraryPlaylistEntryCheck | null
  feedback: (
    duplicates: LibraryPlaylistDuplicates,
  ) => ButtonFeedback | undefined
  busy: boolean
  onCancel: () => void
  onAdd: (duplicates: LibraryPlaylistDuplicates) => void
}) {
  const every = allPresent(subject, check)
  const more = check && duplicatesMore(check)
  return (
    <>
      <div
        className="ds-pop-head ds-truncate"
        id={headingId}
        title={playlistName}
      >
        {playlistName}
      </div>
      <div className="ds-pop-form">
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
        <span className="ds-actions">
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
        </span>
      </div>
    </>
  )
}
