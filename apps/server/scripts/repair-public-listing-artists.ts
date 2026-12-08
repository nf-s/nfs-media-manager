import { existsSync, realpathSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { findWorkspaceRootPath } from '@/lib/load-workspace-env'

const usage =
  'Usage: repair:public-listing-artists [--dry-run | --apply --record FILE] [--limit 1..5000] [--after CURSOR]\n' +
  '       repair:public-listing-artists --undo FILE [--dry-run | --apply]\n'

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

/** Puts back the moves of a record. Prints counts only. */
async function undo(path: string, apply: boolean) {
  const { db } = await import('@/lib/db')
  const { PublicListingArtistRecordSchema, undoPublicListingArtistRepair } =
    await import('@/services/public-listing-artist-repair')
  try {
    const record = PublicListingArtistRecordSchema.parse(
      JSON.parse(await readFile(resolve(path), 'utf8')),
    )
    const result = await undoPublicListingArtistRepair(db, record.entries, {
      apply,
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } finally {
    await db.$client.end()
  }
}

/** Joins the per-recording artists of public Spotify listings. Prints counts only. */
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
    limit > 5000 ||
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
  const { repairPublicListingArtists } =
    await import('@/services/public-listing-artist-repair')
  const startedAt = new Date().toISOString()
  const entries: unknown[] = []
  try {
    const result = await repairPublicListingArtists(db, {
      apply: values.apply === true,
      limit,
      after: values.after ?? null,
      // Written before each page commits, so every committed move is recorded.
      onApplied: record
        ? async (page) => {
            entries.push(...page)
            const temporary = `${record}.partial`
            await writeFile(
              temporary,
              JSON.stringify({ version: 1, startedAt, entries }, null, 2) +
                '\n',
            )
            await rename(temporary, record)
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
    process.stderr.write('Public listing artist repair failed.\n')
    process.exitCode = 1
  })
}
