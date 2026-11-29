'use client'

import { Button, mutationFeedback } from '@repo/ui/components/ui/button'
import { Input } from '@repo/ui/components/ui/input'
import { Label } from '@repo/ui/components/ui/label'
import { Notice } from '@repo/ui/components/ds/feedback'
import { useMutation } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { toast } from '@repo/ui/components/ui/sonner'
import { useAuthClient } from '@/hooks/useAuthClient'
import { mcpConsentHref } from '@/utils/mcp-oauth'
import { startPageHref } from '@/utils/workspace-tab-destination'

export default function LoginForm({ mcpRequest }: { mcpRequest?: string }) {
  const router = useRouter()
  const authClient = useAuthClient()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const signedIn = useRef(false)
  useEffect(
    () => () => {
      if (signedIn.current) toast.success('Signed in')
    },
    [],
  )
  useEffect(() => {
    try {
      const receipt = window.sessionStorage.getItem('sign-out-confirmed')
      if (receipt === null) return
      window.sessionStorage.removeItem('sign-out-confirmed')
      if (receipt === 'copy-removal-failed')
        toast.error(
          'Signed out. The browser could not confirm deletion of the library copy.',
        )
      else if (receipt === 'yes') toast.success('Signed out')
    } catch {
      // Storage is optional for the sign-out receipt.
    }
  }, [])

  const loginMutation = useMutation({
    mutationFn: async () => {
      const response = await authClient.signIn.email({
        email,
        password,
      })

      if (response.error) {
        throw response.error
      }
    },
    onSuccess: async () => {
      signedIn.current = true
      router.replace(mcpRequest ? mcpConsentHref(mcpRequest) : startPageHref)
      router.refresh()
    },
  })

  return (
    <form
      className="sec-stack"
      onSubmit={(event) => {
        event.preventDefault()
        loginMutation.mutate()
      }}
    >
      <div className="ds-field">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          controlSize="md"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          autoComplete="email"
          required
        />
      </div>

      <div className="ds-field">
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          type="password"
          controlSize="md"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="current-password"
          required
        />
      </div>

      {loginMutation.isError && (
        <Notice tone="danger">Check the email and password.</Notice>
      )}

      <Button
        size="md"
        variant="primary"
        type="submit"
        feedback={mutationFeedback(loginMutation, {
          pending: 'Signing in…',
          success: 'Signed in',
          error: 'Sign-in failed · retry',
        })}
        disabled={
          loginMutation.isPending || email.length === 0 || password.length === 0
        }
      >
        Sign in
      </Button>
    </form>
  )
}
