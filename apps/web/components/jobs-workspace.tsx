'use client'

import { usePathname } from 'next/navigation'

/**
 * Jobs and Metadata fill the panel under the System tabs, so their tables
 * start at the top; job pages scroll as pages.
 */
export default function JobsWorkspace({
  children,
}: {
  children: React.ReactNode
}) {
  const path = usePathname()
  if (path !== '/jobs' && path !== '/jobs/metadata') return children
  return <div className="ops-page">{children}</div>
}
