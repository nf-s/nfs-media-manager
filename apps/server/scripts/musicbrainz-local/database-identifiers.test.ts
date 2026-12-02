import { expect, it, vi } from 'vitest'
import {
  assertDatabaseIdentifiersFit,
  databaseUrl,
} from './database-identifiers'

it('keeps each client on its selected database with a redundant dbname option', () => {
  const url = new URL(
    'postgresql://localhost/sample?application_name=a+b&db%6eame=sample',
  )
  for (const database of ['postgres', 'sample_build']) {
    expect(databaseUrl(url, database)).toBe(
      `postgresql://localhost/${database}?application_name=a+b&db%6eame=sample&dbname=${database}`,
    )
  }
})

it('keeps the build target when a dbname option follows a literal hash', () => {
  const url = new URL(
    'postgresql://localhost/sample?application_name=demo#label&dbname=sample',
  )
  expect(databaseUrl(url, 'sample_build')).toBe(
    'postgresql://localhost/sample_build?application_name=demo%23label&dbname=sample&dbname=sample_build',
  )
})

it('allows a derived identifier at the server byte limit', async () => {
  const query = vi
    .fn()
    .mockResolvedValue({ rows: [{ max_identifier_length: '24' }] })
  const name = 'a'.repeat(15)
  await expect(
    assertDatabaseIdentifiersFit({ query }, [
      name,
      `${name}_build`,
      `${name}_previous`,
    ]),
  ).resolves.toBeUndefined()
})

it('rejects a derived identifier past the server byte limit', async () => {
  const query = vi
    .fn()
    .mockResolvedValue({ rows: [{ max_identifier_length: '24' }] })
  const name = 'a'.repeat(16)
  await expect(
    assertDatabaseIdentifiersFit({ query }, [
      name,
      `${name}_build`,
      `${name}_previous`,
    ]),
  ).rejects.toThrow('24-byte identifier limit')
  expect(query).toHaveBeenCalledExactlyOnceWith('show max_identifier_length')
})
