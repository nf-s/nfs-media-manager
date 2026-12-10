import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { env } from '@/env'
import {
  claimPreviewDatabase,
  previewDatabasePrefix,
  removeLeftoverDatabases,
} from '../scripts/preview/preview-database'

const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const live = `${previewDatabasePrefix}${randomBytes(4).toString('hex')}`
const dead = `${previewDatabasePrefix}${randomBytes(4).toString('hex')}`
// Only this test's databases: previews running on the same server are left alone.
const ours = new RegExp(`^(${live}|${dead})$`)
const claims: pg.Client[] = []

async function exists(name: string): Promise<boolean> {
  const result = await admin.query(
    'select 1 from pg_database where datname = $1',
    [name],
  )
  return result.rowCount === 1
}

async function waitUntilUnused(name: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await admin.query(
      'select 1 from pg_stat_activity where datname = $1',
      [name],
    )
    if (result.rowCount === 0) return
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error(`${name} is still in use`)
}

beforeAll(async () => {
  await admin.connect()
  for (const name of [live, dead]) {
    await admin.query(`create database "${name}"`)
    claims.push(await claimPreviewDatabase(connection, name, () => undefined))
  }
})

afterAll(async () => {
  for (const claim of claims) await claim.end().catch(() => undefined)
  for (const name of [live, dead])
    await admin.query(`drop database if exists "${name}" with (force)`)
  await admin.end()
})

describe('removeLeftoverDatabases', () => {
  it('keeps a running preview whose app has no connection open and drops one whose preview has stopped', async () => {
    // Its app pool is idle: the claim is the only connection to `live`.
    // The preview that owned `dead` has exited, closing its claim.
    const [, deadClaim] = claims
    if (!deadClaim) throw new Error('Missing claim')
    await deadClaim.end()
    await waitUntilUnused(dead)

    const removed = await removeLeftoverDatabases(admin, ours)

    expect(removed).toEqual([dead])
    expect(await exists(live)).toBe(true)
    expect(await exists(dead)).toBe(false)
  })
})
