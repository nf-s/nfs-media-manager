import { createHash, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES,
  MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
  MusicBrainzLocalAlbumCreditLookupRequestSchema,
  MusicBrainzLocalRecordingLookupRequestSchema,
  type MusicBrainzLocalAlbumCreditServiceAnswer,
  type MusicBrainzLocalLookupServiceAnswer,
  type MusicBrainzLocalLookupServiceStatus,
  type MusicBrainzLocalRecordingLookupResult,
} from '@repo/schemas/musicbrainz-local'
import {
  MusicBrainzLocalIdPassLookupRequestSchema,
  type MusicBrainzLocalIdPassServiceAnswer,
} from '@repo/schemas/musicbrainz-local-id-pass'
import { answerMusicBrainzLocalAlbumCreditLookup } from './album-credits'
import { answerMusicBrainzLocalIdPassLookup } from './id-pass'
import {
  answerMusicBrainzLocalRecordingLookup,
  type MusicBrainzLocalLookupSessions,
} from './lookup'

/** The only address the lookup service listens on. */
export const MUSICBRAINZ_LOOKUP_SERVICE_HOST = '127.0.0.1'

/** How long `GET /v1/status` may wait to read the export's name. */
const statusTimeoutMs = 1_000

const digest = (value: string) => createHash('sha256').update(value).digest()

/** Compares in constant time: both sides are hashed to the same length first. */
function sameToken(given: string, expected: Buffer) {
  return timingSafeEqual(digest(given), expected)
}

export type MusicBrainzLookupServiceOptions = {
  sessions: MusicBrainzLocalLookupSessions
  token: string
  buildCommit: string | null
  /** Called once per lookup with counts and durations only. */
  onLookup?: (summary: {
    lookup: 'recordings' | 'album-credits' | 'id-pass'
    /**
     * Recording inputs, the entries of an album credit lookup or the items
     * of an ID pass lookup.
     */
    inputs: number
    status: MusicBrainzLocalRecordingLookupResult['status']
    reason: string | null
    elapsedMs: number
  }) => void
}

/**
 * The MusicBrainz lookup service: answers recording, album credit and ID pass
 * lookups from the local database for the hosted app. It accepts the lookup contract
 * and nothing else, and only with the bearer token.
 */
export function createMusicBrainzLookupService(
  options: MusicBrainzLookupServiceOptions,
) {
  const expected = digest(options.token)
  const app = new Hono()

  app.use('*', async (c, next) => {
    const token = c.req
      .header('authorization')
      ?.match(/^Bearer ([\x21-\x7e]{1,512})$/)?.[1]
    if (token === undefined || !sameToken(token, expected)) {
      return c.json({ message: 'Unauthorized' }, 401)
    }
    await next()
  })

  app.get('/v1/status', async (c) => {
    const read = await answerMusicBrainzLocalRecordingLookup(options.sessions, {
      inputs: [],
      timeoutMs: statusTimeoutMs,
    })
    return c.json({
      contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
      exportName: read.status === 'ok' ? read.exportName : null,
      buildCommit: options.buildCommit,
    } satisfies MusicBrainzLocalLookupServiceStatus)
  })

  app.post(
    '/v1/lookup',
    bodyLimit({
      maxSize: MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES,
      onError: (c) => c.json({ message: 'Lookup exceeds the size limit' }, 413),
    }),
    async (c) => {
      const request = MusicBrainzLocalRecordingLookupRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      )
      if (!request.success) return c.json({ message: 'Invalid lookup' }, 422)
      const started = performance.now()
      const result = await answerMusicBrainzLocalRecordingLookup(
        options.sessions,
        request.data,
      )
      options.onLookup?.({
        lookup: 'recordings',
        inputs: request.data.inputs.length,
        status: result.status,
        reason: result.status === 'unavailable' ? result.reason : null,
        elapsedMs: Math.round(performance.now() - started),
      })
      return c.json({
        contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
        result,
      } satisfies MusicBrainzLocalLookupServiceAnswer)
    },
  )

  app.post(
    '/v1/album-credits',
    bodyLimit({
      maxSize: MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES,
      onError: (c) => c.json({ message: 'Lookup exceeds the size limit' }, 413),
    }),
    async (c) => {
      const request = MusicBrainzLocalAlbumCreditLookupRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      )
      if (!request.success) return c.json({ message: 'Invalid lookup' }, 422)
      const started = performance.now()
      const result = await answerMusicBrainzLocalAlbumCreditLookup(
        options.sessions,
        request.data,
      )
      options.onLookup?.({
        lookup: 'album-credits',
        inputs: request.data.albums.reduce(
          (count, album) => count + album.entries.length,
          0,
        ),
        status: result.status,
        reason: result.status === 'unavailable' ? result.reason : null,
        elapsedMs: Math.round(performance.now() - started),
      })
      return c.json({
        contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
        result,
      } satisfies MusicBrainzLocalAlbumCreditServiceAnswer)
    },
  )

  app.post(
    '/v1/id-pass',
    bodyLimit({
      maxSize: MUSICBRAINZ_LOCAL_LOOKUP_BODY_LIMIT_BYTES,
      onError: (c) => c.json({ message: 'Lookup exceeds the size limit' }, 413),
    }),
    async (c) => {
      const request = MusicBrainzLocalIdPassLookupRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      )
      if (!request.success) return c.json({ message: 'Invalid lookup' }, 422)
      const started = performance.now()
      const result = await answerMusicBrainzLocalIdPassLookup(
        options.sessions,
        request.data,
      )
      options.onLookup?.({
        lookup: 'id-pass',
        inputs: request.data.items.length,
        status: result.status,
        reason: result.status === 'unavailable' ? result.reason : null,
        elapsedMs: Math.round(performance.now() - started),
      })
      return c.json({
        contractVersion: MUSICBRAINZ_LOCAL_LOOKUP_CONTRACT_VERSION,
        result,
      } satisfies MusicBrainzLocalIdPassServiceAnswer)
    },
  )

  app.notFound((c) => c.json({ message: 'Not found' }, 404))
  app.onError((_error, c) => c.json({ message: 'Lookup failed' }, 500))
  return app
}

/** Refuses any address but the loopback one: the tunnel reaches it there. */
export function musicBrainzLookupServiceHost(host: string) {
  if (host !== MUSICBRAINZ_LOOKUP_SERVICE_HOST) {
    throw new Error(
      `The lookup service listens on ${MUSICBRAINZ_LOOKUP_SERVICE_HOST} only`,
    )
  }
  return host
}

/** Starts the service on loopback; port 0 takes a free port. */
export async function startMusicBrainzLookupService(
  options: MusicBrainzLookupServiceOptions & { host: string; port: number },
): Promise<{ port: number; close: () => Promise<void> }> {
  const hostname = musicBrainzLookupServiceHost(options.host)
  const app = createMusicBrainzLookupService(options)
  const server = await new Promise<ServerType>((resolve, reject) => {
    const started = serve(
      { fetch: app.fetch, hostname, port: options.port },
      () => {
        resolve(started)
      },
    )
    started.once('error', reject)
  })
  const address: AddressInfo | string | null = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('The lookup service has no port')
  }
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error)
          else resolve()
        })
        if ('closeAllConnections' in server) server.closeAllConnections()
      }),
  }
}
