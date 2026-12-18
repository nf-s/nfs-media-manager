'use client'

import { shouldAutoFocusText } from '@repo/ui/lib/focus'
import { useEffect, useId, useRef, useState } from 'react'
import { useBackgroundPopover } from '@/hooks/use-background-dialog'
import { createPortal } from 'react-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ImportDiscogsListInputSchema,
  ImportDiscogsListResultSchema,
} from '@repo/schemas/album-collections'
import { Button } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { fetchApiData } from '@/utils/api'
import { useAnchoredPopover } from './action-menu'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'

// The Playlists header has one import button. Its dialog mounts in a portal.
const dialogId = 'playlists-import-discogs'

export function DiscogsListImport({
  onQueued,
  disabled,
}: {
  disabled?: boolean
  onQueued: (jobId: string) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const headingId = useId()
  const fieldId = useId()
  const errorId = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [invalid, setInvalid] = useState(false)

  useEffect(() => setHost(document.body), [])
  useAnchoredPopover(anchor, panel, open)
  useEffect(() => {
    if (!open) return
    const target = shouldAutoFocusText() ? field.current : panel.current
    target?.focus({ preventScroll: true })
  }, [open])

  function close() {
    if (!panel.current?.matches(':popover-open')) return
    panel.current.hidePopover()
    // An immediate reopen can coalesce the close and open into one toggle event.
    setOpen(false)
    anchor.current?.focus({ preventScroll: true })
  }

  const submission = useMutation({
    mutationFn: ({ url }: { url: string }) =>
      fetchApiData(
        apiBaseUrl,
        '/api/v1/album-collections/discogs-import',
        ImportDiscogsListResultSchema,
        { method: 'POST', body: JSON.stringify({ url }) },
      ),
    onSuccess: ({ jobId, collectionId }) => {
      setUrl('')
      setOpen(false)
      onQueued(jobId)
      void client.invalidateQueries({ queryKey: ['album-collections'] })
      void client.invalidateQueries({ queryKey: ['playlists'] })
      void client.invalidateQueries({
        queryKey: ['album-collection', collectionId],
      })
      void client.invalidateQueries({ queryKey: ['jobs'] })
      void client.invalidateQueries({ queryKey: ['job-activity'] })
    },
  })

  useBackgroundPopover(
    panel,
    submission.isPending,
    'Queuing import…',
    submission.isSuccess,
  )
  return (
    <>
      <Button
        ref={anchor}
        disabled={disabled}
        type="button"
        popoverTarget={dialogId}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={dialogId}
      >
        Import Discogs list
      </Button>
      {host &&
        createPortal(
          <div
            id={dialogId}
            ref={panel}
            popover="auto"
            role="dialog"
            tabIndex={-1}
            aria-labelledby={headingId}
            className="ds-pop ds-pop-dialog"
            onToggle={(event) => setOpen(event.newState === 'open')}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key !== 'Escape') return
              event.preventDefault()
              close()
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="ds-pop-head" id={headingId}>
              Import Discogs list
            </div>
            <form
              className="ds-pop-form"
              noValidate
              onSubmit={(event) => {
                event.preventDefault()
                if (submission.isPending) return
                const input = ImportDiscogsListInputSchema.safeParse({
                  url: url.trim(),
                })
                if (input.success) submission.mutate(input.data)
                else {
                  setInvalid(true)
                  if (shouldAutoFocusText()) field.current?.focus()
                }
              }}
            >
              <div className="ds-field">
                <Label htmlFor={fieldId}>Discogs list URL</Label>
                <Input
                  ref={field}
                  id={fieldId}
                  type="url"
                  controlSize="md"
                  value={url}
                  autoComplete="off"
                  required
                  readOnly={submission.isPending}
                  aria-invalid={invalid || undefined}
                  aria-describedby={invalid ? errorId : undefined}
                  onChange={(event) => {
                    setUrl(event.target.value)
                    setInvalid(false)
                    if (submission.isError) submission.reset()
                  }}
                />
              </div>
              <span className="ds-help">
                Fetches the full list and checks its entries against your
                library.
              </span>
              {invalid && (
                <span className="ds-help" id={errorId} role="alert">
                  Enter a Discogs list URL.
                </span>
              )}
              {submission.isError && (
                <span className="ds-help" role="alert">
                  {errorMessage(submission.error, 'Could not queue import.')}
                </span>
              )}
              <span className="ds-actions">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={submission.isPending}
                  onClick={close}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={!url.trim() || invalid || submission.isPending}
                  feedback={
                    submission.isPending
                      ? { phase: 'pending', label: 'Queueing import…' }
                      : undefined
                  }
                >
                  Import list
                </Button>
              </span>
            </form>
          </div>,
          host,
        )}
    </>
  )
}
