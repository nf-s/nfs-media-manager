'use client'

import type { ReactNode } from 'react'
import { DetailTabs } from './detail-frame'

/** All stored lists use the same tab order and workspace navigation. */
export function PlaylistDetailTabs({
  label,
  value,
  onChange,
  music,
  series,
  children,
}: {
  label: string
  value: string
  onChange: (value: string) => void
  music: boolean
  series?: boolean
  children: ReactNode
}) {
  return (
    <DetailTabs
      label={label}
      value={value}
      onChange={onChange}
      tabs={[
        { value: 'overview', label: 'Overview' },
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
