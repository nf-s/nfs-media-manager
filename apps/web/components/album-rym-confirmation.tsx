'use client'

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { VerifiedRymReleaseSchema } from '@repo/schemas/album-admission'
import { isAcceptedAlbumReference } from '@repo/schemas/provider-identification'
import type { AlbumDetail } from '@repo/schemas/media'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { Notice, State } from '@repo/ui/components/ds/feedback'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { formatDate, formatItemCount } from '@repo/ui/lib/format'
import { mediaDetailOptions } from '@/utils/detail-queries'
import { invalidateMediaItem } from '@/utils/query-cache'
import { BrowseSelectionDialog } from './browse-selection-dialog'
import { errorMessage } from './lastfm-sync'
import { queueMediaRefresh, saveMediaIdentifier } from './provider-identifiers'
import { useConfig } from './providers'
import { ReadButton } from './read-button'

/** Verify a suggestion without ever constructing a release URL from names. */
export function ConfirmAlbumRym({ id, jobId }: { id: string; jobId?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="link" size="xs" onClick={() => setOpen(true)}>
        {jobId ? 'Check URL' : 'Check release URL'}
      </Button>
      {open && (
        <VerifyAddress id={id} jobId={jobId} close={() => setOpen(false)} />
      )}
    </>
  )
}

function VerifyAddress({
  id,
  jobId,
  close,
}: {
  id: string
  jobId?: string
  close: () => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const detail = useQuery(mediaDetailOptions(apiBaseUrl, 'album', id))
  const item = detail.data?.mediaType === 'album' ? detail.data : undefined
  const [typed, setTyped] = useState<string>()
  const [saved, setSaved] = useState<string>()
  const hints =
    item?.providerReferences.filter(
      (ref) =>
        ref.referenceType === 'rym-url' &&
        isAcceptedAlbumReference(ref) &&
        VerifiedRymReleaseSchema.safeParse(ref.externalId).success,
    ) ?? []
  const urls = [...new Set(hints.map((ref) => ref.externalId))]
  const candidate = urls.length === 1 ? urls[0] : undefined
  const value = typed ?? candidate ?? ''
  const url = VerifiedRymReleaseSchema.safeParse(value.trim()).data
  const action = useMutation({
    retry: false,
    mutationFn: async ({
      album,
      address,
    }: {
      album: AlbumDetail
      address: string
    }) => {
      if (jobId && (!album.inLibrary || jobId !== album.metadataJobId))
        throw new Error(
          'Open the current library addition before confirming a paid lookup.',
        )
      if (saved !== address) {
        await saveMediaIdentifier(
          apiBaseUrl,
          album,
          { provider: 'serply', referenceType: 'rym-url', externalId: address },
          { origin: 'identifier' },
        )
        setSaved(address)
        void client.invalidateQueries({
          queryKey: ['collection-metadata-preview'],
        })
      }
      if (jobId)
        await queueMediaRefresh(apiBaseUrl, id, 'serply', {
          jobId,
          url: address,
        })
    },
    onSuccess: async () => {
      await Promise.all([
        invalidateMediaItem(client, 'album', id),
        client.invalidateQueries({ queryKey: ['jobs'] }),
        client.invalidateQueries({ queryKey: ['job-activity'] }),
      ])
      close()
    },
  })
  return (
    <BrowseSelectionDialog
      title="Verify Rate Your Music URL"
      pending={action.isPending}
      onClose={close}
    >
      {item ? (
        <div className="data-stack">
          <KeyValues
            items={[
              { label: 'Album', value: item.title },
              {
                label: 'Artist',
                value:
                  item.credits
                    .filter((c) => c.role === 'artist')
                    .map((c) => c.name)
                    .join(', ') || 'Unknown',
              },
              {
                label: 'Edition',
                value:
                  [
                    item.releaseDate ? formatDate(item.releaseDate) : undefined,
                    item.trackCount
                      ? formatItemCount(item.trackCount, {
                          one: 'track',
                          other: 'tracks',
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(' · ') || 'Unknown',
              },
              ...urls.map((address) => ({
                label: urls.length === 1 ? 'Candidate' : address,
                value: (
                  <a href={address} target="_blank" rel="noopener noreferrer">
                    {address}
                  </a>
                ),
              })),
              {
                label: 'Evidence',
                value: hints.length
                  ? [
                      ...new Set(
                        hints.map((ref) =>
                          ref.metadata?.musicBrainzLocal
                            ? 'Local MusicBrainz'
                            : ref.provider === 'serply'
                              ? 'Saved Rate Your Music identifier'
                              : 'Stored release link',
                        ),
                      ),
                    ].join(', ')
                  : 'No saved release URL.',
              },
            ]}
          />
          <Label htmlFor="confirm-rym-url">Release URL</Label>
          <Input
            id="confirm-rym-url"
            type="url"
            value={value}
            onChange={(event) => {
              setTyped(event.target.value)
              action.reset()
            }}
            disabled={action.isPending}
          />
          {value && !url && (
            <Notice tone="danger">
              Enter a Rate Your Music release URL without query parameters.
            </Notice>
          )}
          <Notice>
            {jobId
              ? 'Confirm the edition before requesting one paid search.'
              : 'Confirm the edition to save the URL. A lookup requires a separate queue action.'}
          </Notice>
          {action.isError && (
            <Notice tone="danger">
              {saved === url ? 'URL saved. ' : ''}
              {errorMessage(action.error, 'Could not confirm the release.')}
            </Notice>
          )}
          <div className="ds-actions">
            <Button disabled={action.isPending} onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!url || action.isPending}
              onClick={() => {
                if (url) action.mutate({ album: item, address: url })
              }}
            >
              {jobId ? 'Confirm and look up' : 'Confirm URL'}
            </Button>
          </div>
        </div>
      ) : (
        <State
          title={detail.isError ? 'Could not read the album' : 'Loading album…'}
          error={detail.isError}
          action={
            detail.isError ? (
              <ReadButton read={detail.refetch}>Retry</ReadButton>
            ) : undefined
          }
        />
      )}
    </BrowseSelectionDialog>
  )
}
