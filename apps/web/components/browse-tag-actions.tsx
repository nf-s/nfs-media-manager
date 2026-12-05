'use client'

import { useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { BrowseSelectionIdentitiesResultSchema } from '@repo/schemas/browse-selection'
import { Button, type ButtonFeedback } from '@repo/ui/components/ui/button'
import { Notice } from '@repo/ui/components/ds/feedback'
import { formatCount } from '@repo/ui/lib/format'
import type { BrowseSelection } from '@/hooks/useBrowseSelection'
import { fetchApiData } from '@/utils/api'
import {
  BrowseSelectionDialog,
  BrowseSelectionEvidence,
} from './browse-selection-dialog'
import { errorMessage } from './lastfm-sync'
import { useConfig } from './providers'
import TagActions from './tag-actions'
import TagParentActions from './tag-parent-actions'

type Props = {
  selection: BrowseSelection
  mediaType: 'album' | 'film'
  hidden: boolean
}

export function BrowseTagActions(props: Props) {
  const [mode, setMode] = useState<'manage' | 'merge' | null>(null)
  return (
    <>
      <Button onClick={() => setMode('manage')}>Manage tags</Button>
      <Button
        variant="primary"
        disabled={props.selection.count < 2 || props.selection.matching}
        onClick={() => setMode('merge')}
      >
        Merge
      </Button>
      {mode && (
        <TagSelectionReview
          {...props}
          mode={mode}
          onClose={() => setMode(null)}
        />
      )}
    </>
  )
}

function TagSelectionReview({
  selection,
  mediaType,
  hidden,
  mode,
  onClose,
}: Props & { mode: 'manage' | 'merge'; onClose: () => void }) {
  const { apiBaseUrl } = useConfig()
  const instance = useId()
  const [pending, setPending] = useState(false)
  const [parents, setParents] = useState(false)
  const [partial, setPartial] = useState<{ ids: string[]; message: string }>()
  const records = useQuery({
    queryKey: ['tag-action-selection', instance, selection.identity],
    queryFn: async ({ signal }) => {
      const ids = await selection.resolve()
      const names = new Map<string, string>()
      if (mode === 'merge' && ids.length <= 101) {
        for (let start = 0; start < ids.length; start += 100) {
          const result = await fetchApiData(
            apiBaseUrl,
            '/api/v1/browse-selection/identities',
            BrowseSelectionIdentitiesResultSchema,
            {
              method: 'POST',
              body: JSON.stringify({
                table: selection.table,
                ids: ids.slice(start, start + 100),
              }),
              signal,
            },
          )
          for (const item of result.items) names.set(item.id, item.title)
        }
        if (names.size !== ids.length)
          throw new Error(
            'The selected tags changed. Refresh Tags and select them again.',
          )
      }
      return {
        ids,
        tags: ids.map((id) => ({
          id,
          name: names.get(id) ?? id,
          mediaType,
          hidden,
        })),
      }
    },
    retry: false,
    gcTime: 0,
  })
  const finish = (ids: string[], message: string, feedback: ButtonFeedback) => {
    const result = {
      ids: [...(partial?.ids ?? []), ...ids],
      message: [feedback.label, message].filter(Boolean).join('. '),
    }
    if (feedback.phase === 'partial' || feedback.phase === 'unconfirmed') {
      setPartial(result)
      return
    }
    selection.complete(result)
    onClose()
  }
  const closeReview = () => {
    if (partial) selection.complete(partial)
    onClose()
  }
  const completed = new Set(partial?.ids)
  const remaining = records.data?.tags.filter((tag) => !completed.has(tag.id))
  const overLimit = mode === 'merge' && selection.count > 101
  return (
    <BrowseSelectionDialog
      title={mode === 'merge' ? 'Merge tags' : 'Manage tags'}
      pending={pending}
      onClose={closeReview}
    >
      <p>{formatCount(remaining?.length ?? selection.count)} tags selected</p>
      {partial && <Notice>{partial.message}</Notice>}
      {records.error && (
        <Notice tone="danger">
          {errorMessage(records.error, 'Could not resolve selected tags.')}
        </Notice>
      )}
      {overLimit && (
        <p>
          Merge accepts up to 101 tags at once. Narrow the selection to
          continue.
        </p>
      )}
      {remaining && (
        <>
          {!overLimit && (
            <TagActions
              tags={remaining}
              mode={mode}
              parentsOpen={parents}
              onParentsToggle={
                mode === 'manage' ? () => setParents(!parents) : undefined
              }
              onPendingChange={setPending}
              onComplete={finish}
            />
          )}
          {parents && (
            <TagParentActions
              tags={remaining}
              onPendingChange={setPending}
              onComplete={finish}
            />
          )}
          <BrowseSelectionEvidence
            label="Selected IDs"
            table={selection.table}
            ids={remaining.map((tag) => tag.id)}
            identityLabel="Tag"
          />
        </>
      )}
      <Button disabled={pending} onClick={closeReview}>
        Cancel
      </Button>
    </BrowseSelectionDialog>
  )
}
