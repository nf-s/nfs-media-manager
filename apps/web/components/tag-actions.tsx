'use client'

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  formatTagName,
  MergeTagsResultSchema,
  SetTagVisibilityResultSchema,
  type Tag,
} from '@repo/schemas/tags'
import { Notice } from '@repo/ui/components/ds/feedback'
import { Select } from '@repo/ui/components/ds/toolbar'
import {
  Button,
  mutationFeedback,
  type ButtonFeedback,
} from '@repo/ui/components/ui/button'
import { useConfig } from './providers'
import { fetchApiData } from '@/utils/api'
import {
  dispatchTagBatches,
  invalidateTags,
  tagSelectionMediaType,
} from '@/utils/tag-actions'

export default function TagActions({
  tags,
  parentsOpen = false,
  mode = 'all',
  onParentsToggle,
  onComplete,
  onPendingChange,
}: {
  tags: Pick<Tag, 'id' | 'name' | 'mediaType' | 'hidden'>[]
  /** Offers parent tag changes for the selection; the caller shows the form. */
  parentsOpen?: boolean
  mode?: 'all' | 'manage' | 'merge'
  onParentsToggle?: () => void
  onComplete: (ids: string[], message: string, feedback: ButtonFeedback) => void
  onPendingChange?: (pending: boolean) => void
}) {
  const { apiBaseUrl } = useConfig()
  const client = useQueryClient()
  const [targetId, setTargetId] = useState('')
  const [confirming, setConfirming] = useState(false)
  const target = tags.find((tag) => tag.id === targetId)
  const mediaType = tagSelectionMediaType(tags)
  const merge = useMutation({
    mutationFn: () => {
      if (!mediaType) throw new Error('Select tags from one library')
      return fetchApiData(
        apiBaseUrl,
        '/api/v1/tags/merge',
        MergeTagsResultSchema,
        {
          method: 'POST',
          body: JSON.stringify({
            targetId,
            mediaType,
            sourceIds: tags
              .filter((tag) => tag.id !== targetId)
              .map((tag) => tag.id),
          }),
        },
      )
    },
    onMutate: () => onPendingChange?.(true),
    onSuccess: async () => {
      setConfirming(false)
      await invalidateTags(client)
      onComplete(
        tags.map((tag) => tag.id),
        'Original names and sources retained.',
        { phase: 'done', label: 'Tags merged' },
      )
    },
    onSettled: () => onPendingChange?.(false),
  })
  const visibility = useMutation({
    mutationFn: (hidden: boolean) => {
      if (!mediaType) throw new Error('Select tags from one library')
      return dispatchTagBatches(
        tags.filter((tag) => tag.hidden !== hidden).map((tag) => tag.id),
        (tagIds) =>
          fetchApiData(
            apiBaseUrl,
            '/api/v1/tags/visibility',
            SetTagVisibilityResultSchema,
            {
              method: 'POST',
              body: JSON.stringify({ mediaType, tagIds, hidden }),
            },
          ),
      )
    },
    onMutate: () => onPendingChange?.(true),
    onSuccess: async (result, hidden) => {
      const message = result.interrupted
        ? 'The next batch could not be confirmed. Check the refreshed list before retrying.'
        : ''
      await invalidateTags(client)
      onComplete(
        result.completed,
        message,
        result.interrupted
          ? {
              phase: result.completed.length ? 'partial' : 'unconfirmed',
              label: `${result.completed.length} confirmed`,
            }
          : {
              phase: 'done',
              label: `${result.completed.length} ${hidden ? 'hidden' : 'unhidden'}`,
            },
      )
    },
    onSettled: () => onPendingChange?.(false),
  })
  const pending = merge.isPending || visibility.isPending
  function visibilityFeedback(hidden: boolean): ButtonFeedback | undefined {
    if (visibility.variables !== hidden) return undefined
    if (visibility.data?.interrupted)
      return {
        phase: visibility.data.completed.length ? 'partial' : 'unconfirmed',
        label: `${visibility.data.completed.length} confirmed`,
      }
    return mutationFeedback(visibility, {
      pending: hidden ? 'Hiding tags…' : 'Unhiding tags…',
      success: `${visibility.data?.completed.length ?? 0} ${hidden ? 'hidden' : 'unhidden'}`,
      error: hidden ? 'Could not hide tags' : 'Could not unhide tags',
    })
  }
  const mergeFeedback = mutationFeedback(merge, {
    pending: 'Merging tags…',
    success: 'Tags merged',
    error: 'Could not merge tags',
  })
  return (
    <div className="dtl-stack" aria-label="Tag management">
      <div className="ds-actions dtl-wrap">
        {mode !== 'merge' && (
          <>
            <Button
              disabled={
                pending || !mediaType || !tags.some((tag) => !tag.hidden)
              }
              onClick={() => visibility.mutate(true)}
              feedback={visibilityFeedback(true)}
            >
              Hide
            </Button>
            <Button
              disabled={
                pending || !mediaType || !tags.some((tag) => tag.hidden)
              }
              onClick={() => visibility.mutate(false)}
              feedback={visibilityFeedback(false)}
            >
              Unhide
            </Button>
          </>
        )}
        {mode !== 'manage' && tags.length > 1 && tags.length <= 101 && (
          <>
            <Select
              aria-label="Tag name to keep"
              value={target?.id ?? ''}
              disabled={pending}
              onChange={(event) => {
                setTargetId(event.target.value)
                setConfirming(false)
                merge.reset()
              }}
            >
              <option value="">Choose name to keep...</option>
              {tags.map((tag) => (
                <option key={tag.id} value={tag.id}>
                  {formatTagName(tag.name)}
                </option>
              ))}
            </Select>
            <Button
              variant="primary"
              disabled={!target || !mediaType || tags.length > 101 || pending}
              onClick={() => setConfirming(true)}
            >
              Review merge
            </Button>
          </>
        )}
        {onParentsToggle && (
          <Button
            aria-expanded={parentsOpen}
            disabled={pending}
            onClick={onParentsToggle}
          >
            Parent tags
          </Button>
        )}
      </div>
      {mode !== 'manage' && tags.length > 101 && (
        <p className="ds-help">
          Merge supports up to 101 tags at a time. Hide and unhide apply to the
          entire selection.
        </p>
      )}
      {confirming && target && (
        <div className="dtl-stack" role="group" aria-label="Confirm tag merge">
          <p>
            Merge {tags.length - 1} tags into{' '}
            <strong>{formatTagName(target.name)}</strong> in the{' '}
            {mediaType === 'album' ? 'album' : 'film'} library only? Original
            names and sources are retained. Future imports use this name. This
            merge cannot be undone.{' '}
            {tags.some((tag) => tag.hidden) &&
              'The merged tag will stay hidden until explicitly unhidden.'}
          </p>
          <div className="ds-actions">
            <Button
              variant="primary"
              disabled={pending}
              onClick={() => merge.mutate()}
              feedback={mergeFeedback}
            >
              Confirm merge
            </Button>
            <Button disabled={pending} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {merge.isError && <Notice tone="danger">{merge.error.message}</Notice>}
      {visibility.isError && (
        <Notice tone="danger">{visibility.error.message}</Notice>
      )}
    </div>
  )
}
