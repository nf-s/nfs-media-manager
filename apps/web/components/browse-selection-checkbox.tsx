'use client'

import { useEffect, useRef, type InputHTMLAttributes } from 'react'

export function BrowseSelectionCheckbox({
  mixed = false,
  focus = false,
  ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'> & {
  mixed?: boolean
  focus?: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed
  }, [mixed])
  useEffect(() => {
    if (focus) ref.current?.focus({ preventScroll: true })
  }, [focus])
  return <input ref={ref} type="checkbox" className="ds-check" {...input} />
}
