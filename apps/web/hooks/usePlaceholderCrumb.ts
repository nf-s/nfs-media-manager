'use client'

import { useEffect } from 'react'
import { useInspectorPage } from '@/components/detail-inspector-context'
import type { DetailCrumb } from '@/utils/detail-inspector'

/**
 * Names a detail in the drawer's breadcrumbs while it shows a placeholder
 * row (`useDetailPlaceholder`), as `DetailMore` does once the record has
 * loaded: a placeholder has no More. An empty title names nothing.
 */
export function usePlaceholderCrumb({ title, batchHref }: DetailCrumb) {
  const setCrumb = useInspectorPage()?.setCrumb
  useEffect(() => {
    if (setCrumb && title) setCrumb({ title, batchHref })
  }, [setCrumb, title, batchHref])
}
