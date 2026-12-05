import pg from 'pg'
import { env } from '@/env'
import { assertPreviewDatabase } from '../../scripts/preview/preview-database'
import { browseRangeSelectionFixtureSql } from './browse-range-selection'

async function main() {
  assertPreviewDatabase(env)
  const client = new pg.Client({
    host: env.DATABASE_HOST,
    port: env.DATABASE_PORT,
    user: env.DATABASE_USER,
    password: env.DATABASE_PASSWORD,
    database: env.DATABASE_NAME,
  })
  await client.connect()
  try {
    const present = await client.query(
      "select from media_item where id = 'track-0000'",
    )
    if (!present.rowCount) await client.query(browseRangeSelectionFixtureSql)
  } finally {
    await client.end()
  }
  console.info('Browse range fixture ready.')
}

void main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : 'Browse range seed failed',
  )
  process.exitCode = 1
})
