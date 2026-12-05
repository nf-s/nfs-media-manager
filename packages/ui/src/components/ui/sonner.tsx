'use client'

import { Toaster as SonnerToaster } from 'sonner'

export { toast } from 'sonner'

export function Toaster() {
  return (
    <SonnerToaster
      className="ds-toaster"
      closeButton
      toastOptions={{ closeButtonAriaLabel: 'Dismiss notification' }}
    />
  )
}
