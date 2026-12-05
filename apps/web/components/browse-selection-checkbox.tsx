'use client'

import { useEffect, useRef, type InputHTMLAttributes } from 'react'

export function BrowseSelectionCheckbox({
  mixed = false,
  ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'> & {
  mixed?: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed
  }, [mixed])
  return <input ref={ref} type="checkbox" className="ds-check" {...input} />
}
