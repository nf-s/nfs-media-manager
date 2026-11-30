'use client'

import { useEffect, useRef, useState } from 'react'

/** Measure the results panel, which can be narrower than the browser window. */
export function useBrowseViewport() {
  const scroller = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ width: 1000, height: 800 })
  useEffect(() => {
    const element = scroller.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry)
        setViewport({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return { scroller, viewport }
}
