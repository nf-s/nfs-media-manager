import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { hasSessionToken } from '@/utils/session-cookie'
import { startPageHref } from '@/utils/workspace-tab-destination'

export default async function HomePage() {
  // The destination's admin layout validates the session with the API.
  redirect(hasSessionToken(await cookies()) ? startPageHref : '/login')
}
