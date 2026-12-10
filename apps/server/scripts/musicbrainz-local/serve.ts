import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { env } from '@/env'
import { musicBrainzLocalLookupPool } from '@/services/musicbrainz-local/database'
import {
  MUSICBRAINZ_LOOKUP_SERVICE_HOST,
  startMusicBrainzLookupService,
} from '@/services/musicbrainz-local/lookup-service'

const usage = `Usage: pnpm --filter @repo/server musicbrainz-local:serve [--port 4100] [--sessions 4]
  Answers recording, album credit and ID pass lookups for the hosted app on ${MUSICBRAINZ_LOOKUP_SERVICE_HOST} only.
  Needs MUSICBRAINZ_LOCAL_DATABASE_URL and MUSICBRAINZ_LOOKUP_TOKEN.
  --sessions   database sessions it may hold, 1 to 8; the rest of the
               server's connections stay free for the Mac-run passes`

const OptionsSchema = z.object({
  host: z.string(),
  port: z.coerce.number().int().min(1).max(65_535),
  sessions: z.coerce.number().int().min(1).max(8),
})

function buildCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      host: { type: 'string', default: MUSICBRAINZ_LOOKUP_SERVICE_HOST },
      port: { type: 'string', default: '4100' },
      sessions: { type: 'string', default: '4' },
    },
  })
  const options = OptionsSchema.parse(values)
  if (!env.MUSICBRAINZ_LOCAL_DATABASE_URL) {
    throw new Error('Set MUSICBRAINZ_LOCAL_DATABASE_URL to the local database')
  }
  if (!env.MUSICBRAINZ_LOOKUP_TOKEN) {
    throw new Error('Set MUSICBRAINZ_LOOKUP_TOKEN, 32 characters or more')
  }
  const pool = musicBrainzLocalLookupPool(
    env.MUSICBRAINZ_LOCAL_DATABASE_URL,
    options.sessions,
  )
  const service = await startMusicBrainzLookupService({
    host: options.host,
    port: options.port,
    sessions: pool,
    token: env.MUSICBRAINZ_LOOKUP_TOKEN,
    buildCommit: buildCommit(),
    onLookup: ({ lookup, inputs, status, reason, elapsedMs }) => {
      process.stdout.write(
        `Lookup (${lookup}): ${String(inputs)} inputs, ${reason ?? status}, ${String(elapsedMs)} ms\n`,
      )
    },
  }).catch(async (error: unknown) => {
    await pool.end()
    throw error
  })
  process.stdout.write(
    `MusicBrainz lookup service on ${MUSICBRAINZ_LOOKUP_SERVICE_HOST}:${String(service.port)}, ${String(options.sessions)} sessions\n`,
  )
  let stopping: Promise<void> | undefined
  const stop = () => {
    stopping ??= service
      .close()
      .then(() => pool.end())
      .then(
        () => {
          process.stdout.write('MusicBrainz lookup service stopped\n')
        },
        () => {
          process.exitCode = 1
        },
      )
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'The lookup service failed'}\n${usage}\n`,
  )
  process.exitCode = 1
})
