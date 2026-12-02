import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { psqlConnection } from './psql-connection'

const { beforeWrite } = vi.hoisted(() => ({ beforeWrite: vi.fn() }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...original,
    writeFile: (...args: Parameters<typeof original.writeFile>) => {
      beforeWrite(args[0])
      return original.writeFile(...args)
    },
  }
})

it('moves a direct authority password into a temporary password file', async () => {
  const source =
    'postgresql://fixture:x%2B%3A%20@localhost/copy_build?sslmode=require&application_name=a+b'
  const inherited = {
    MUSICBRAINZ_LOCAL_DATABASE_URL: source,
    PGPASSWORD: 'y',
    PGAPPNAME: 'fixture',
  }
  const connection = await psqlConnection(source, inherited)
  try {
    const file = new URL(connection.connectionString).searchParams.get(
      'passfile',
    )
    if (!file) throw new Error('Expected a temporary password file')
    expect(connection.connectionString).toBe(
      `postgresql://fixture@localhost/copy_build?sslmode=require&application_name=a+b&password=&passfile=${encodeURIComponent(file)}`,
    )
    expect(connection.env).toEqual({ PGAPPNAME: 'fixture' })
    expect(await readFile(file, 'utf8')).toBe('*:*:*:*:x+\\: \n')
  } finally {
    await connection.dispose?.()
  }
  expect(inherited.PGPASSWORD).toBe('y')
  expect(inherited.MUSICBRAINZ_LOCAL_DATABASE_URL).toBe(source)
})

it.each([
  ['q+%3D', 'q+='],
  ['q#tail', 'q#tail'],
  ['', ''],
])(
  'uses the last query password and preserves the remaining option encoding (%#)',
  async (encoded, expected) => {
    const source = `postgres://fixture:x@localhost/copy_build?password=y&options=-c%20x%3Da+b&%70assword=${encoded}&dbname=copy_build`
    const connection = await psqlConnection(source, { PGPASSWORD: 'z' })
    try {
      const file = new URL(connection.connectionString).searchParams.get(
        'passfile',
      )
      const base =
        'postgres://fixture@localhost/copy_build?options=-c%20x%3Da+b&dbname=copy_build&password='
      expect(Boolean(file)).toBe(Boolean(expected))
      expect(connection.connectionString).toBe(
        file ? `${base}&passfile=${encodeURIComponent(file)}` : base,
      )
      expect(connection.env).toEqual({})
      if (file)
        expect(await readFile(file, 'utf8')).toBe(`*:*:*:*:${expected}\n`)
    } finally {
      await connection.dispose?.()
    }
  },
)

it('uses the child environment for a direct password with a line break', async () => {
  const source = 'postgresql://localhost/copy_build?password=x%0Ay'
  expect(
    await psqlConnection(source, { MUSICBRAINZ_LOCAL_DATABASE_URL: source }),
  ).toEqual({
    connectionString: 'postgresql://localhost/copy_build',
    env: { PGPASSWORD: 'x\ny' },
  })
})

it('keeps the password-file and environment defaults when the URL has no password', async () => {
  const source =
    'postgresql://localhost/copy_build?passfile=%2Ffixture%2Fpgpass'
  expect(
    await psqlConnection(source, {
      PGPASSWORD: 'x',
      MUSICBRAINZ_LOCAL_DATABASE_URL: source,
    }),
  ).toEqual({
    connectionString: source,
    env: { PGPASSWORD: 'x' },
  })
})

it.each([
  { kind: 'explicit', query: '&%73ervice=fixture', env: {} },
  { kind: 'inherited', query: '', env: { PGSERVICE: 'fixture' } },
])(
  'uses and removes a private password file for an $kind service',
  async ({ query, env }) => {
    const source = `postgresql://fixture:y@localhost/copy_build?password=x%3A%5C+%20&passfile=%2Ffixture%2Fpgpass${query}`
    const connection = await psqlConnection(source, {
      ...env,
      MUSICBRAINZ_LOCAL_DATABASE_URL: source,
      PGSERVICEFILE: '/fixture/service.conf',
    })
    let file: string | undefined
    try {
      const sanitized = new URL(connection.connectionString)
      const passfiles = sanitized.searchParams.getAll('passfile')
      file = passfiles[1]
      if (!file) throw new Error('Expected a temporary password file')
      expect(connection.connectionString).toBe(
        `postgresql://fixture@localhost/copy_build?passfile=%2Ffixture%2Fpgpass${query}&password=&passfile=${encodeURIComponent(file)}`,
      )
      expect(connection.env).toEqual({
        ...env,
        PGSERVICEFILE: '/fixture/service.conf',
      })
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700)
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect(await readFile(file, 'utf8')).toBe('*:*:*:*:x\\:\\\\+ \n')
    } finally {
      await connection.dispose?.()
    }
    expect(file && existsSync(path.dirname(file))).toBe(false)
  },
)

it('keeps an explicit empty service password and the configured passfile', async () => {
  const source =
    'postgresql://fixture:x@localhost/copy_build?service=fixture&password=&passfile=fixture'
  expect(await psqlConnection(source, {})).toEqual({
    connectionString:
      'postgresql://fixture@localhost/copy_build?service=fixture&passfile=fixture&password=',
    env: {},
  })
})

it.each(['%FF', 'x%0Ay'])(
  'keeps exceptional service password encodings compatible (%#)',
  async (encoded) => {
    const source = `postgresql://fixture@localhost/copy_build?service=fixture&password=${encoded}`
    expect(
      await psqlConnection(source, { MUSICBRAINZ_LOCAL_DATABASE_URL: source }),
    ).toEqual({
      connectionString: source,
      env: {},
    })
  },
)

it('removes the temporary directory when writing the password file fails', async () => {
  let directory: string | undefined
  beforeWrite.mockImplementationOnce((file: string) => {
    directory = path.dirname(file)
    throw new Error('fixture write failure')
  })
  await expect(
    psqlConnection(
      'postgresql://fixture:x@localhost/copy_build?service=fixture',
      {},
    ),
  ).rejects.toThrow('fixture write failure')
  expect(directory && existsSync(directory)).toBe(false)
})
