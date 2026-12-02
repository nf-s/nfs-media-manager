import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { z } from 'zod'
import { env } from '@/env'
import { buildDerivedTables } from '@/services/musicbrainz-local/derived-tables'
import { musicBrainzLocalIndexes } from '@/services/musicbrainz-local/indexes'
import { fetchExport, fetchSchema, run, schemaSource } from './export-source'
import { loadArchive } from './load-archive'

const usage = `Usage: pnpm --filter @repo/server musicbrainz-local:build --downloads <directory>
  [--export latest|YYYYMMDD-HHMMSS] [--from download|load|indexes|derived|swap]
  [--to load|indexes|derived|swap]
  [--replace-current] [--exclude-table <table>]... [--reserve-gb 15]
  [--decompress bzip2] [--psql psql]`

const phases = ['download', 'load', 'indexes', 'derived', 'swap'] as const
const options = z.object({
  downloads: z.string().min(1),
  export: z.string().default('latest'),
  from: z.enum(phases).default('download'),
  to: z.enum(phases).default('swap'),
  'replace-current': z.boolean().default(false),
  'exclude-table': z.array(z.string().regex(/^[a-z0-9_]+$/)).default([]),
  'reserve-gb': z.coerce.number().nonnegative().default(15),
  decompress: z.string().min(1).default('bzip2'),
  psql: z.string().min(1).default('psql'),
})

/** Loaded size divided by the size of the two compressed archives, measured on schema 31. */
const expansion = 6

const identifier = z.string().regex(/^[a-z_][a-z0-9_]*$/)
const names = z.array(z.object({ name: z.string() }))
const size = z.array(z.object({ bytes: z.coerce.number() }))

function log(message: string) {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`)
}

function databaseUrl(base: URL, database: string) {
  const url = new URL(base)
  url.pathname = `/${database}`
  return url.toString()
}

async function main() {
  const parsed = options.parse(
    parseArgs({
      options: {
        downloads: { type: 'string' },
        export: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        'replace-current': { type: 'boolean' },
        'exclude-table': { type: 'string', multiple: true },
        'reserve-gb': { type: 'string' },
        decompress: { type: 'string' },
        psql: { type: 'string' },
      },
    }).values,
  )
  if (!env.MUSICBRAINZ_LOCAL_DATABASE_URL) {
    throw new Error('Set MUSICBRAINZ_LOCAL_DATABASE_URL to the local database')
  }
  const base = new URL(env.MUSICBRAINZ_LOCAL_DATABASE_URL)
  const live = identifier.parse(base.pathname.slice(1))
  const build = `${live}_build`
  const previous = `${live}_previous`
  const buildUrl = databaseUrl(base, build)
  const start = phases.indexOf(parsed.from)
  const end = phases.indexOf(parsed.to)
  const includes = (phase: (typeof phases)[number]) =>
    phases.indexOf(phase) >= start && phases.indexOf(phase) <= end

  const admin = new pg.Client({
    connectionString: databaseUrl(base, 'postgres'),
  })
  await admin.connect()
  const exists = async (database: string) =>
    names.parse(
      (
        await admin.query(
          'select datname as name from pg_database where datname = $1',
          [database],
        )
      ).rows,
    ).length > 0
  const disconnect = (database: string) =>
    admin.query(
      `select pg_terminate_backend(pid) from pg_stat_activity
        where datname = $1 and pid <> pg_backend_pid()`,
      [database],
    )

  try {
    const downloads = path.resolve(parsed.downloads)
    const exported = includes('load')
      ? await fetchExport(downloads, parsed.export)
      : null
    const schemaFiles = exported ? await fetchSchema(downloads) : []
    if (exported) log(`export ${exported.name}, archives verified`)

    if (exported) {
      const directory = z
        .array(z.object({ directory: z.string() }))
        .parse(
          (
            await admin.query(
              "select current_setting('data_directory') as directory",
            )
          ).rows,
        )[0]?.directory
      if (!directory) throw new Error('The server did not report its directory')
      const disk = await statfs(directory)
      const free = disk.bavail * disk.bsize
      const current = (await exists(live))
        ? (size.parse(
            (
              await admin.query('select pg_database_size($1::name) as bytes', [
                live,
              ])
            ).rows,
          )[0]?.bytes ?? 0)
        : 0
      const estimate =
        exported.archives.reduce((total, archive) => total + archive.bytes, 0) *
        expansion
      const reclaimed = parsed['replace-current'] ? current : 0
      const reserve = parsed['reserve-gb'] * 1024 ** 3
      if (free + reclaimed < estimate + reserve) {
        throw new Error(
          `Not enough disk: ${String(Math.round(free / 1e9))} GB free, about ${String(Math.round(estimate / 1e9))} GB needed plus ${String(parsed['reserve-gb'])} GB reserve.${
            current > 0 && !parsed['replace-current']
              ? ` --replace-current removes the current copy (${String(Math.round(current / 1e9))} GB) before loading; the database is unavailable until the build finishes.`
              : ''
          }`,
        )
      }
      await disconnect(build)
      await admin.query(`drop database if exists ${build}`)
      if (parsed['replace-current'] && current > 0) {
        log(`dropping ${live} to make room`)
        await disconnect(live)
        await admin.query(`drop database ${live}`)
      }
      await admin.query(
        `create database ${build} template template0 encoding 'UTF8'`,
      )
      await run(
        parsed.psql,
        [buildUrl, '--quiet', '--no-psqlrc', '--set', 'ON_ERROR_STOP=1'],
        `create schema musicbrainz;
         create schema media_manager;
         create extension if not exists pg_trgm with schema public;
         create table media_manager.export_info (
           export_name text not null, export_timestamp text not null,
           schema_sequence integer not null, schema_commit text not null,
           archives jsonb not null, loaded_tables jsonb not null,
           skipped_tables jsonb not null,
           built_at timestamptz not null default now());`,
      )
      for (const file of schemaFiles) {
        await run(parsed.psql, [
          buildUrl,
          '--quiet',
          '--no-psqlrc',
          '--set',
          'ON_ERROR_STOP=1',
          '--command',
          'set search_path = musicbrainz, public',
          '--file',
          file,
        ])
      }
    } else if (!(await exists(build))) {
      throw new Error(`--from ${parsed.from} needs the unfinished ${build}`)
    }

    const database = new pg.Pool({ connectionString: buildUrl, max: 6 })
    try {
      const tables = new Set(
        names
          .parse(
            (
              await database.query(
                `select table_name as name from information_schema.tables
                  where table_schema = 'musicbrainz' and table_type = 'BASE TABLE'`,
              )
            ).rows,
          )
          .map((table) => table.name),
      )

      if (exported) {
        const loaded: { table: string; bytes: number }[] = []
        const skipped: { table: string; bytes: number; reason: string }[] = []
        const timestamps = new Set<string>()
        for (const archive of exported.archives) {
          const result = await loadArchive({
            archive: archive.file,
            databaseUrl: buildUrl,
            tables,
            exclude: new Set(parsed['exclude-table']),
            expectedSchemaSequence: schemaSource.schemaSequence,
            decompress: parsed.decompress,
            psql: parsed.psql,
            onTable: (table, bytes) => {
              log(`copy ${table} (${String(Math.round(bytes / 1e6))} MB)`)
            },
          })
          timestamps.add(result.metadata.get('TIMESTAMP') ?? '')
          loaded.push(...result.loaded)
          skipped.push(...result.skipped)
        }
        const [timestamp] = [...timestamps]
        if (timestamps.size !== 1 || !timestamp) {
          throw new Error('The archives are not from the same export')
        }
        await database.query(
          `insert into media_manager.export_info (export_name, export_timestamp,
              schema_sequence, schema_commit, archives, loaded_tables, skipped_tables)
            values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            exported.name,
            timestamp,
            schemaSource.schemaSequence,
            schemaSource.commit,
            JSON.stringify(
              exported.archives.map((archive) => ({
                name: path.basename(archive.file),
                sha256: archive.sha256,
                bytes: archive.bytes,
              })),
            ),
            JSON.stringify(loaded),
            JSON.stringify(skipped),
          ],
        )
      }

      if (includes('indexes')) {
        const pending = musicBrainzLocalIndexes(tables)
        log(`creating ${String(pending.length)} indexes`)
        await Promise.all(
          Array.from({ length: 4 }, async () => {
            for (;;) {
              const statement = pending.shift()
              if (!statement) return
              await database.query(statement)
            }
          }),
        )
      }

      if (includes('derived')) {
        const session = await database.connect()
        try {
          await buildDerivedTables(session, (step) => {
            log(step)
          })
        } finally {
          session.release()
        }
      }
    } finally {
      await database.end()
    }

    if (!includes('swap')) {
      log(`stopped after ${parsed.to}; ${build} is not in use`)
      return
    }
    log(`swapping ${build} in as ${live}`)
    await disconnect(build)
    await disconnect(previous)
    await admin.query(`drop database if exists ${previous}`)
    await disconnect(live)
    await admin.query('begin')
    if (await exists(live)) {
      await admin.query(`alter database ${live} rename to ${previous}`)
    }
    await admin.query(`alter database ${build} rename to ${live}`)
    await admin.query('commit')
    await admin.query(`drop database if exists ${previous}`)
    log(`${live} now serves the new build`)
  } finally {
    await admin.end()
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n${usage}\n`,
  )
  process.exitCode = 1
})
