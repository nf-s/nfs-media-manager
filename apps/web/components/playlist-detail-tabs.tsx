'use client'

import { lazy, Suspense, type ReactNode } from 'react'
import { Skeleton } from '@repo/ui/components/ds/feedback'
import { TabsContent } from '@repo/ui/components/ui/tabs'
import { playlistTabReset } from '@/utils/playlist-links'
import type { PlaylistExploreProps } from './playlist-explore'
import { DetailTabs } from './detail-frame'

const Explore = lazy(() => import('./playlist-explore'))

export function PlaylistExploreTab(props: PlaylistExploreProps) {
  return (
    <TabsContent value="explore">
      <Suspense fallback={<Skeleton />}>
        <Explore key={props.target.id} {...props} />
      </Suspense>
    </TabsContent>
  )
}

/** All stored lists use the same tab order and workspace navigation. */
export function PlaylistDetailTabs({
  label,
  value,
  onChange,
  music,
  explore,
  series,
  children,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  music: boolean
  explore?: boolean
  series?: boolean
  children: ReactNode
}) {
  return (
    <DetailTabs
      label={label}
      value={value}
      onChange={onChange}
      reset={explore ? playlistTabReset : undefined}
      tabs={[
        { value: 'overview', label: 'Overview' },
        ...(explore ? [{ value: 'explore', label: 'Explore' }] : []),
        ...(series ? [{ value: 'series', label: 'Series' }] : []),
        ...(music ? [{ value: 'listening', label: 'Listening' }] : []),
        { value: 'coverage', label: 'Coverage' },
        { value: 'sources', label: 'Sources' },
      ]}
    >
      {children}
    </DetailTabs>
  )
}
