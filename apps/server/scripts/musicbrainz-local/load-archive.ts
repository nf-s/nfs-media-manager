import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  readTarMembers,
  type TarMember,
  type TarMemberSink,
} from './tar-members'

const metadataMembers = new Set([
  'TIMESTAMP',
  'SCHEMA_SEQUENCE',
  'REPLICATION_SEQUENCE',
])

export type ArchiveLoad = {
  metadata: Map<string, string>
  loaded: { table: string; bytes: number }[]
  skipped: { table: string; bytes: number; reason: 'unknown' | 'excluded' }[]
}

function exit(child: ReturnType<typeof spawn>, name: string) {
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000)
  })
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else {
        reject(
          new Error(
            `${name} exited with status ${String(code)}: ${stderr.trim()}`,
          ),
        )
      }
    })
  })
  exited.catch(() => undefined)
  return exited
}

function copySink(
  psql: string,
  databaseUrl: string,
  table: string,
  env?: NodeJS.ProcessEnv,
) {
  const child = spawn(
    psql,
    [
      databaseUrl,
      '--quiet',
      '--no-psqlrc',
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      'begin',
      '--command',
      `truncate musicbrainz.${table}`,
      '--command',
      `copy musicbrainz.${table} from stdin with (freeze)`,
      '--command',
      'commit',
    ],
    { env, stdio: ['pipe', 'ignore', 'pipe'] },
  )
  const exited = exit(child, `psql copy ${table}`)
  const stdin = child.stdin
  stdin.on('error', () => undefined)
  return {
    write: async (chunk) => {
      if (stdin.write(chunk)) return
      await Promise.race([once(stdin, 'drain'), exited])
    },
    end: async () => {
      stdin.end()
      await exited
    },
  } satisfies TarMemberSink
}

function collectSink(
  store: (value: string) => void,
  limit = 1024,
): TarMemberSink {
  const parts: Buffer[] = []
  return {
    write: (chunk) => {
      parts.push(Buffer.from(chunk))
      return Promise.resolve()
    },
    end: () => {
      store(Buffer.concat(parts).subarray(0, limit).toString('utf8').trim())
      return Promise.resolve()
    },
  }
}

/**
 * Streams one `.tar.bz2` export archive into `COPY`, one table at a time, without
 * unpacking it to disk. `tables` holds the tables that exist in the target schema.
 */
export async function loadArchive(options: {
  archive: string
  databaseUrl: string
  psqlEnv?: NodeJS.ProcessEnv
  tables: ReadonlySet<string>
  exclude: ReadonlySet<string>
  expectedSchemaSequence: number
  decompress: string
  psql: string
  onTable?: (table: string, bytes: number) => void
}): Promise<ArchiveLoad> {
  const result: ArchiveLoad = { metadata: new Map(), loaded: [], skipped: [] }
  const decompressor = spawn(options.decompress, ['-dc', options.archive], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const decompressed = exit(decompressor, options.decompress)

  const open = (member: TarMember): Promise<TarMemberSink | null> => {
    if (metadataMembers.has(member.name)) {
      return Promise.resolve(
        collectSink((value) => {
          result.metadata.set(member.name, value)
          if (
            member.name === 'SCHEMA_SEQUENCE' &&
            value !== String(options.expectedSchemaSequence)
          ) {
            throw new Error(
              `The export has schema sequence ${value}; this build creates tables for ${String(options.expectedSchemaSequence)}`,
            )
          }
        }),
      )
    }
    const table = /^mbdump\/([a-z0-9_]+)$/.exec(member.name)?.[1]
    if (!table) return Promise.resolve(null)
    if (!options.tables.has(table)) {
      result.skipped.push({ table, bytes: member.size, reason: 'unknown' })
      return Promise.resolve(null)
    }
    if (options.exclude.has(table)) {
      result.skipped.push({ table, bytes: member.size, reason: 'excluded' })
      return Promise.resolve(null)
    }
    if (!result.metadata.has('SCHEMA_SEQUENCE')) {
      throw new Error('The archive lists tables before its SCHEMA_SEQUENCE')
    }
    options.onTable?.(table, member.size)
    result.loaded.push({ table, bytes: member.size })
    return Promise.resolve(
      copySink(options.psql, options.databaseUrl, table, options.psqlEnv),
    )
  }

  try {
    await readTarMembers(decompressor.stdout, open)
    await decompressed
  } catch (error) {
    decompressor.kill()
    throw error
  }
  return result
}
