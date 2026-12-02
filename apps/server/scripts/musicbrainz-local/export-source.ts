import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

export const exportBaseUrl =
  'https://data.metabrainz.org/pub/musicbrainz/data/fullexport'
export const exportArchives = ['mbdump.tar.bz2', 'mbdump-derived.tar.bz2']

/**
 * The tables are created from these files of metabrainz/musicbrainz-server.
 * A newer export with another SCHEMA_SEQUENCE needs the commit, the sequence
 * and the checksums updated together.
 */
export const schemaSource = {
  repository: 'metabrainz/musicbrainz-server',
  commit: 'c295efc8f92abac84baaf0931180f37f03c37ba4',
  schemaSequence: 31,
  files: [
    {
      path: 'admin/sql/Extensions.sql',
      sha256:
        '50edd0c5bba6921f01a163b508dee6c2b64beeb28f8152348c822bd756243ab5',
    },
    {
      path: 'admin/sql/CreateCollations.sql',
      sha256:
        '78a6324f945a971870e1f4a8abb25c801c253642fff3f07da67d399a92a56004',
    },
    {
      path: 'admin/sql/CreateTypes.sql',
      sha256:
        '985f3e2f0c635731f1650baceaece31fd0d48bf97b3645f7b2b3969b704738dc',
    },
    {
      path: 'admin/sql/CreateTables.sql',
      sha256:
        '92d1981a0d4f5032bca1565d27fafa8a0eac4d11b7f34feab71bfde8a00ecb13',
    },
  ],
} as const

const exportName = z.string().regex(/^\d{8}-\d{6}$/)

export function run(
  command: string,
  args: string[],
  input?: string,
  env?: NodeJS.ProcessEnv,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} exited with status ${String(code)}`))
    })
    if (input !== undefined) child.stdin?.end(input)
  })
}

export async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function exists(file: string) {
  return stat(file).then(
    () => true,
    () => false,
  )
}

async function fetchText(url: string) {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`${url} answered ${String(response.status)}`)
  }
  return response.text()
}

export function parseChecksums(text: string) {
  const checksums = new Map<string, string>()
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim())
    if (match?.[1] && match[2]) checksums.set(match[2], match[1])
  }
  return checksums
}

/** Downloads the two archives of one export, resuming partial files, and verifies them. */
export async function fetchExport(directory: string, requested: string) {
  const name = exportName.parse(
    requested === 'latest'
      ? (await fetchText(`${exportBaseUrl}/LATEST`)).trim()
      : requested,
  )
  const target = path.join(directory, `export-${name}`)
  await mkdir(target, { recursive: true })
  const sums = path.join(target, 'SHA256SUMS')
  if (!(await exists(sums))) {
    await writeFile(
      sums,
      await fetchText(`${exportBaseUrl}/${name}/SHA256SUMS`),
    )
  }
  const checksums = parseChecksums(await readFile(sums, 'utf8'))
  const archives: { file: string; sha256: string; bytes: number }[] = []
  for (const archive of exportArchives) {
    const expected = checksums.get(archive)
    if (!expected) throw new Error(`SHA256SUMS does not list ${archive}`)
    const file = path.join(target, archive)
    if (!(await exists(file)) || (await sha256(file)) !== expected) {
      await run('curl', [
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--continue-at',
        '-',
        '--retry',
        '20',
        '--retry-delay',
        '10',
        '--output',
        file,
        `${exportBaseUrl}/${name}/${archive}`,
      ])
      if ((await sha256(file)) !== expected) {
        await rm(file)
        throw new Error(
          `${archive} did not match its published checksum and was removed; run the build again to download it`,
        )
      }
    }
    archives.push({ file, sha256: expected, bytes: (await stat(file)).size })
  }
  return { name, directory: target, archives }
}

/** Fetches the pinned upstream schema files and checks each against its recorded checksum. */
export async function fetchSchema(directory: string) {
  const target = path.join(directory, 'schema', schemaSource.commit)
  const files: string[] = []
  for (const source of schemaSource.files) {
    const file = path.join(target, source.path)
    if (!(await exists(file)) || (await sha256(file)) !== source.sha256) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(
        file,
        await fetchText(
          `https://raw.githubusercontent.com/${schemaSource.repository}/${schemaSource.commit}/${source.path}`,
        ),
      )
      if ((await sha256(file)) !== source.sha256) {
        throw new Error(`${source.path} does not match its recorded checksum`)
      }
    }
    files.push(file)
  }
  return files
}
