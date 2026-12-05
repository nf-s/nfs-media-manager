// The preview API: the app without the job worker, so nothing a click queues
// is ever run, plus a local sign-in link for the generated preview account.
import { serve } from '@hono/node-server'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import app from '@/app'
import { env } from '@/env'
import { auth } from '@/lib/auth'
import { db } from '@/lib/db'
import { isMutationOriginAllowed, isOwnerUser } from '@/lib/owner'
import { hasRequestPhase, logApiRequest } from '@/lib/request-log'
import {
  libraryTrack,
  mediaItem,
  trackFacetBlockingDirty,
  trackFacetDirty,
  trackFacetState,
  trackFacetTitleDelta,
  trackFacetValue,
} from '@/schemas/db'
import { refreshTrackFacetVocabularyForMaintenance } from '@/services/browse'
import { assertPreviewDatabase } from './preview-database'

assertPreviewDatabase(env)

const signInPath = '/preview/sign-in'
const trackFacetFixturePath = '/preview/track-facet-title'
const trackFacetFixtureId = 'preview-track-facet-title-fixture'

/**
 * Signs the preview account in server-side and hands the session cookie to
 * the browser, so the generated password is never typed or shown. Cookies are
 * per host, so the cookie set here is sent to the web app's port too.
 */
async function signIn(request: Request): Promise<Response> {
  const email = process.env.INITIAL_USER_EMAIL
  const password = process.env.INITIAL_USER_PASSWORD
  if (!email || !password)
    return new Response('Preview account settings are missing', {
      status: 500,
    })
  const requested = new URL(request.url).searchParams.get('next') ?? '/'
  const next =
    requested.startsWith('/') && !requested.startsWith('//') ? requested : '/'
  const response = await app.fetch(
    new Request(new URL('/api/auth/sign-in/email', request.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: env.APP_URL },
      body: JSON.stringify({ email, password }),
    }),
  )
  const cookies = response.headers.getSetCookie()
  if (!response.ok || !cookies.length)
    return new Response(`Preview sign-in failed (HTTP ${response.status})`, {
      status: 502,
    })
  const headers = new Headers({
    Location: new URL(next, env.APP_URL).href,
    'Cache-Control': 'no-store',
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(null, { status: 302, headers })
}

/** Publish the seed with the scheduled builder, then commit only a rename. */
async function prepareTrackFacetFixture() {
  const suffix = randomUUID()
  const previous = `Preview original ${suffix}`
  const title = `Preview renamed ${suffix}`
  await db.transaction(async (tx) => {
    await tx.insert(mediaItem).values({
      id: trackFacetFixtureId,
      slug: trackFacetFixtureId,
      mediaType: 'track',
      title: previous,
      inLibrary: true,
    })
    await tx.insert(libraryTrack).values({ mediaItemId: trackFacetFixtureId })
    // The preview does not start the scheduler. Let its real publisher claim
    // this generation without waiting for the previous publication's lease.
    await tx
      .insert(trackFacetState)
      .values({
        singleton: true,
        builder: '',
        retryAfter: sql`clock_timestamp()`,
      })
      .onConflictDoUpdate({
        target: trackFacetState.singleton,
        set: { retryAfter: sql`clock_timestamp()` },
      })
  })
  if (!(await refreshTrackFacetVocabularyForMaintenance()))
    throw new Error('Preview Tracks vocabulary did not publish')

  await db.transaction(async (tx) => {
    const [saved] = await tx
      .select({ count: trackFacetValue.count })
      .from(trackFacetValue)
      .where(
        sql`${trackFacetValue.field} = 'title' and ${trackFacetValue.value} = ${previous}`,
      )
      .limit(1)
    if (saved?.count !== 1)
      throw new Error(
        'Preview fixture title is missing from the published vocabulary',
      )

    await tx
      .update(mediaItem)
      .set({ title })
      .where(eq(mediaItem.id, trackFacetFixtureId))
    const pending = await tx.select().from(trackFacetTitleDelta).limit(3)
    const dirty = await tx
      .select({ titleOnly: trackFacetDirty.titleOnly })
      .from(trackFacetDirty)
      .limit(2)
    const blocked = await tx.select().from(trackFacetBlockingDirty).limit(1)
    if (
      pending.length !== 2 ||
      dirty.length !== 1 ||
      !dirty[0]?.titleOnly ||
      blocked.length !== 0 ||
      !pending.every(
        ({ mediaItemId }) => mediaItemId === trackFacetFixtureId,
      ) ||
      !pending.some(({ value, shift }) => shift === -1 && value === previous) ||
      !pending.some(({ value, shift }) => shift === 1 && value === title)
    )
      throw new Error('Preview rename did not leave an isolated title delta')
  })
  return title
}

async function trackFacetFixture(request: Request): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' }
  if (request.method !== 'POST' && request.method !== 'DELETE')
    return new Response(null, { status: 405, headers })
  const session = await auth.api.getSession({ headers: request.headers })
  if (
    !session ||
    session.user.id !== session.session.userId ||
    !isOwnerUser(session.user, env) ||
    !isMutationOriginAllowed(request.headers, env)
  )
    return new Response(null, { status: 403, headers })

  if (request.method === 'DELETE') {
    await db.delete(mediaItem).where(eq(mediaItem.id, trackFacetFixtureId))
    return new Response(null, { status: 204, headers })
  }
  return Response.json({ title: await prepareTrackFacetFixture() }, { headers })
}

function previewFetch(request: Request) {
  const { pathname } = new URL(request.url)
  if (request.method === 'GET' && pathname === signInPath)
    return signIn(request)
  if (pathname === trackFacetFixturePath) return trackFacetFixture(request)
  if (request.method === 'GET' && pathname === '/api/v1/tracks/facets')
    return logApiRequest(request, async () => {
      const response = await app.fetch(request)
      if (
        response.ok &&
        hasRequestPhase('facetTitleOverlay') &&
        !hasRequestPhase('facetLive')
      ) {
        const marked = new Response(response.body, response)
        marked.headers.set('X-Preview-Facet-Path', 'title-overlay')
        return marked
      }
      return response
    })
  return app.fetch(request)
}

const server = serve(
  {
    hostname: '127.0.0.1',
    port: env.PORT,
    fetch: previewFetch,
  },
  () => {
    console.info(`Preview API on http://127.0.0.1:${env.PORT}`)
  },
)

function shutdown(): void {
  server.close(() => {
    void db.$client.end().finally(() => process.exit(0))
  })
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
