import { existsSync, realpathSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { findWorkspaceRootPath } from '@/lib/load-workspace-env'

const usage =
  'Usage: repair:soundcharts-title-matches [--dry-run | --apply --record FILE] [--limit 1..10000] [--after CURSOR]\n' +
  '       repair:soundcharts-title-matches --undo FILE [--dry-run | --apply]\n'

function inside(parent: string, path: string) {
  const offset = relative(parent, path)
  return offset === '' || (!offset.startsWith('..') && !offset.startsWith(sep))
}

/** The undo record must be a new file outside every checkout of the repository. */
function recordPath(value: string) {
  const path = resolve(value)
  const folder = dirname(path)
  if (!existsSync(folder) || existsSync(path)) return null
  const real = join(realpathSync(folder), basename(path))
  const roots = [
    fileURLToPath(new URL('../../../', import.meta.url)),
    findWorkspaceRootPath(process.cwd()),
  ].flatMap((root) => (root && existsSync(root) ? [realpathSync(root)] : []))
  return roots.some((root) => inside(root, real)) ? null : real
}

/**
 * The Soundcharts services import one another through the job registry, so
 * the registry loads first, as it does in the server and the job worker.
 */
async function loadRepair() {
  await import('@/services/jobs')
  return import('@/services/soundcharts-title-match-repair')
}

/** Puts back the outside tracks of a record. Prints counts only. */
async function undo(path: string, apply: boolean) {
  const { db } = await import('@/lib/db')
  const { SoundchartsTitleMatchRecordSchema, undoSoundchartsTitleMatches } =
    await loadRepair()
  try {
    const record = SoundchartsTitleMatchRecordSchema.parse(
      JSON.parse(await readFile(resolve(path), 'utf8')),
    )
    const result = await undoSoundchartsTitleMatches(db, record.entries, {
      apply,
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } finally {
    await db.$client.end()
  }
}

/**
 * Joins outside-library Soundcharts tracks to the one library track with the
 * same title and artist, so their stored playlist entries open it. Prints
 * counts only.
 */
async function main(args: string[]) {
  let values
  try {
    values = parseArgs({
      args,
      options: {
        apply: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        record: { type: 'string' },
        undo: { type: 'string' },
        limit: { type: 'string' },
        after: { type: 'string' },
      },
    }).values
  } catch {
    values = undefined
  }
  const limit = values?.limit === undefined ? 500 : Number(values.limit)
  const record =
    values?.record === undefined ? undefined : recordPath(values.record)
  if (
    values?.undo !== undefined &&
    !(values.apply && values['dry-run']) &&
    values.record === undefined &&
    values.limit === undefined &&
    values.after === undefined
  ) {
    await undo(values.undo, values.apply === true)
    return
  }
  if (
    !values ||
    values.undo !== undefined ||
    (values.apply && values['dry-run']) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10_000 ||
    (values.apply && !record) ||
    (!values.apply && values.record !== undefined)
  ) {
    process.stderr.write(usage)
    if (values?.apply && values.undo === undefined && !record)
      process.stderr.write(
        'The record must be a new file in an existing folder outside the repository.\n',
      )
    process.exitCode = 1
    return
  }
  const { db } = await import('@/lib/db')
  const { repairSoundchartsTitleMatches } = await loadRepair()
  const startedAt = new Date().toISOString()
  const entries: unknown[] = []
  // Written before each page commits, so every committed change is recorded.
  const save = record
    ? async () => {
        const temporary = `${record}.partial`
        await writeFile(
          temporary,
          JSON.stringify({ version: 1, startedAt, entries }, null, 2) + '\n',
        )
        await rename(temporary, record)
      }
    : undefined
  try {
    const result = await repairSoundchartsTitleMatches(db, {
      apply: values.apply === true,
      limit,
      after: values.after ?? null,
      onApplied: save
        ? async (page) => {
            entries.push(...page)
            await save()
          }
        : undefined,
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } finally {
    await db.$client.end()
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main(process.argv.slice(2)).catch(() => {
    process.stderr.write('Soundcharts title match repair failed.\n')
    process.exitCode = 1
  })
}
