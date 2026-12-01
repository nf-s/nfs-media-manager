import { readFile } from 'node:fs/promises'
import { drizzle } from 'drizzle-orm/node-postgres'
import { gt, sql } from 'drizzle-orm'
import pg from 'pg'
import { SeriesDirectoryDumpSchema } from '@repo/schemas/musicbrainz-series-directory'
import { env } from '../src/env'
import { getDatabaseConnectionOptions } from '../src/lib/database-config'
import {
  musicBrainzSeries,
  musicBrainzSeriesRelationship,
} from '../src/schemas/db'

async function main() {
  const path = process.argv[2]
  if (!path)
    throw new Error('Supply a complete build_series_directory.py export')
  const data = SeriesDirectoryDumpSchema.parse(
    JSON.parse(await readFile(path, 'utf8')),
  )
  const client = new pg.Client(getDatabaseConnectionOptions(env))
  await client.connect()
  try {
    await drizzle(client).transaction(async (tx) => {
      await tx.execute(
        sql`lock table musicbrainz_series, musicbrainz_series_relationship in share row exclusive mode`,
      )
      const newer = await tx
        .select({ id: musicBrainzSeries.id })
        .from(musicBrainzSeries)
        .where(gt(musicBrainzSeries.snapshotDate, data.snapshotDate))
        .limit(1)
      if (newer.length)
        throw new Error('A newer catalogue is already installed')
      await tx.delete(musicBrainzSeriesRelationship)
      await tx.delete(musicBrainzSeries)
      for (let start = 0; start < data.series.length; start += 1000) {
        await tx.insert(musicBrainzSeries).values(
          data.series.slice(start, start + 1000).map((row) => ({
            ...row,
            revision: data.revision,
            snapshotDate: data.snapshotDate,
          })),
        )
      }
      for (let start = 0; start < data.relationships.length; start += 1000)
        await tx
          .insert(musicBrainzSeriesRelationship)
          .values(data.relationships.slice(start, start + 1000))
    })
    console.info(
      `Loaded ${data.series.length} series and ${data.relationships.length} relationships (${data.snapshotDate}).`,
    )
  } finally {
    await client.end()
  }
}
void main()
