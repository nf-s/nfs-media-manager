import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  createRecordWriter,
  recordPath,
  RecordDirectoryError,
} from './repair-undo-record'

const usage =
  'Usage: repair:public-listing-artists [--musicbrainz | --album-links | --merged-names] [--dry-run | --apply --record FILE] [--limit 1..5000] [--after CURSOR]\n' +
  '       repair:public-listing-artists --undo FILE [--dry-run | --apply]\n'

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
      albumLinks: record.albumLinks,
    })
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } finally {
    await db.$client.end()
  }
}

/**
 * Joins the per-recording artists of public Spotify listings; with
 * `--musicbrainz` moves listing credits to the artists the local MusicBrainz
 * copy names, with `--album-links` links listing tracks to stored albums, and
 * with `--merged-names` moves listing credits to the artist the owner merged
 * their exact name into. Prints counts only.
 */
export async function runPublicListingArtistRepair(args: string[]) {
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
        musicbrainz: { type: 'boolean' },
        'album-links': { type: 'boolean' },
        'merged-names': { type: 'boolean' },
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
    values.after === undefined &&
    values.musicbrainz === undefined &&
    values['album-links'] === undefined &&
    values['merged-names'] === undefined
  ) {
    await undo(values.undo, values.apply === true)
    return
  }
  if (
    !values ||
    values.undo !== undefined ||
    (values.apply && values['dry-run']) ||
    [values.musicbrainz, values['album-links'], values['merged-names']].filter(
      Boolean,
    ).length > 1 ||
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
  const writer = record ? createRecordWriter(record) : undefined
  const { db } = await import('@/lib/db')
  const {
    followPublicListingMergedNames,
    linkPublicListingAlbums,
    repairPublicListingArtists,
    upgradePublicListingArtists,
  } = await import('@/services/public-listing-artist-repair')
  const startedAt = new Date().toISOString()
  const entries: unknown[] = []
  const albumLinks: unknown[] = []
  const linking = values['album-links'] === true
  // Written before each page commits, so every committed change is recorded.
  const save = writer
    ? async () => {
        await writer.save(
          JSON.stringify(
            linking
              ? { version: 1, startedAt, entries, albumLinks }
              : { version: 1, startedAt, entries },
            null,
            2,
          ) + '\n',
        )
      }
    : undefined
  const options = {
    apply: values.apply === true,
    limit,
    after: values.after ?? null,
  }
  try {
    if (values.musicbrainz) {
      const result = await upgradePublicListingArtists(db, {
        ...options,
        onApplied: save
          ? async (page) => {
              entries.push(...page)
              await save()
            }
          : undefined,
      })
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      if (result.unavailable) {
        process.stderr.write(
          `The local MusicBrainz lookup was unavailable (${result.unavailable}). The pass stopped before the page at \`next\`.\n`,
        )
        process.exitCode = 1
      }
    } else if (values['merged-names']) {
      const result = await followPublicListingMergedNames(db, {
        ...options,
        onApplied: save
          ? async (page) => {
              entries.push(...page)
              await save()
            }
          : undefined,
      })
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    } else if (linking) {
      const result = await linkPublicListingAlbums(db, {
        ...options,
        onApplied: save
          ? async (page) => {
              albumLinks.push(...page)
              await save()
            }
          : undefined,
      })
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    } else {
      const result = await repairPublicListingArtists(db, {
        ...options,
        onApplied: save
          ? async (page) => {
              entries.push(...page)
              await save()
            }
          : undefined,
      })
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    }
  } finally {
    await Promise.all([writer?.close(), db.$client.end()])
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void runPublicListingArtistRepair(process.argv.slice(2)).catch(
    (error: unknown) => {
      process.stderr.write(
        error instanceof RecordDirectoryError
          ? error.message + '\n'
          : 'Public listing artist repair failed.\n',
      )
      process.exitCode = 1
    },
  )
}
