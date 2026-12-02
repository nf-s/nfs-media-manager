import { parseArgs } from 'node:util'
import { musicBrainzIdPattern } from '@repo/schemas/musicbrainz-core'
import { type MusicBrainzLocalInput } from '@repo/schemas/musicbrainz-local'
import { env } from '@/env'
import { musicBrainzLocalPool } from '@/services/musicbrainz-local/database'
import {
  readMusicBrainzLocalExport,
  readMusicBrainzLocalSeries,
  resolveMusicBrainzLocal,
} from '@/services/musicbrainz-local/resolver'

const usage = `Usage: pnpm --filter @repo/server musicbrainz-local:resolve <value>
  <value> is a MusicBrainz ID, a URL, an ISRC, a barcode or service:kind:value
  --artist <name> --title <title> [--recording]   resolve an album or a recording by name
  --artist <name>                                 resolve an artist by name
  --series <mbid> [--members 50]                  list a series in order
  --summary                                       print matches without full details`

/** Reads a bare value as the input it most plainly is. */
export function detectInput(value: string): MusicBrainzLocalInput {
  const key = value
  if (musicBrainzIdPattern.test(value))
    return { type: 'mbid', key, mbid: value }
  if (/^https?:\/\//i.test(value)) return { type: 'url', key, url: value }
  const compact = value.replace(/[\s-]/g, '')
  if (/^[A-Za-z]{2}[A-Za-z0-9]{3}\d{7}$/.test(compact)) {
    return { type: 'isrc', key, isrc: compact }
  }
  if (/^\d{8,14}$/.test(compact))
    return { type: 'barcode', key, barcode: compact }
  const [service, kind, ...rest] = value.split(':')
  if (service && kind && rest.length > 0) {
    return { type: 'external-id', key, service, kind, value: rest.join(':') }
  }
  throw new Error(`Cannot tell what "${value}" is`)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      artist: { type: 'string' },
      title: { type: 'string' },
      recording: { type: 'boolean', default: false },
      series: { type: 'string' },
      members: { type: 'string', default: '50' },
      summary: { type: 'boolean', default: false },
    },
  })
  if (!env.MUSICBRAINZ_LOCAL_DATABASE_URL) {
    throw new Error('Set MUSICBRAINZ_LOCAL_DATABASE_URL to the local database')
  }
  const database = musicBrainzLocalPool(env.MUSICBRAINZ_LOCAL_DATABASE_URL, 1)
  try {
    const exported = await readMusicBrainzLocalExport(database)
    if (values.series) {
      const series = await readMusicBrainzLocalSeries(
        database,
        [values.series],
        {
          memberLimit: Number.parseInt(values.members, 10),
        },
      )
      process.stdout.write(
        `${JSON.stringify({ export: exported, series }, null, 2)}\n`,
      )
      return
    }
    const inputs: MusicBrainzLocalInput[] = positionals.map(detectInput)
    if (values.artist && values.title) {
      inputs.push({
        type: values.recording ? 'recording' : 'album',
        key: `${values.artist} / ${values.title}`,
        artist: values.artist,
        title: values.title,
      })
    } else if (values.artist) {
      inputs.push({ type: 'artist', key: values.artist, name: values.artist })
    }
    if (inputs.length === 0) throw new Error('Nothing to resolve')
    const resolution = await resolveMusicBrainzLocal(database, inputs, {
      details: !values.summary,
    })
    process.stdout.write(
      `${JSON.stringify({ export: exported, ...resolution }, null, 2)}\n`,
    )
  } finally {
    await database.end()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n${usage}\n`,
  )
  process.exitCode = 1
})
