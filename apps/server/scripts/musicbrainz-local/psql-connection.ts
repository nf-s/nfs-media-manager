import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

type PsqlConnection = {
  connectionString: string
  env: NodeJS.ProcessEnv
  dispose?: () => Promise<void>
}

function passwordOptions(connectionString: string) {
  try {
    // libpq treats a literal hash as data, including in query passwords.
    const url = new URL(connectionString.replaceAll('#', '%23'))
    let password = url.password ? decodeURIComponent(url.password) : undefined
    if (password?.includes('\0')) return
    const query = url.search ? url.search.slice(1).split('&') : []
    // Preserve libpq's literal plus signs and its last-value precedence.
    const remaining: string[] = []
    for (const option of query) {
      const [key, value, ...extra] = option.split('=')
      if (decodeURIComponent(key ?? '') !== 'password') {
        remaining.push(option)
        continue
      }
      if (value === undefined || extra.length > 0) return
      password = decodeURIComponent(value)
      if (password.includes('\0')) return
    }
    return { url, password, remaining }
  } catch {
    // Preserve the original libpq behavior for URI forms that cannot be moved.
    return
  }
}

export async function psqlConnection(
  connectionString: string,
  inherited: NodeJS.ProcessEnv = process.env,
): Promise<PsqlConnection> {
  const env = { ...inherited }
  delete env.MUSICBRAINZ_LOCAL_DATABASE_URL
  const unchanged = { connectionString, env }
  const parsed = passwordOptions(connectionString)
  if (!parsed || parsed.password === undefined) return unchanged

  const { url, password, remaining } = parsed
  url.password = ''
  if (password.includes('\n') || password.includes('\r')) {
    if (inherited.PGSERVICE !== undefined || url.searchParams.has('service')) {
      return unchanged
    }
    env.PGPASSWORD = password
    url.search = remaining.join('&')
    return { connectionString: url.toString(), env }
  }

  delete env.PGPASSWORD
  if (remaining.at(-1) === '') remaining.pop()
  remaining.push('password=')
  if (!password) {
    url.search = remaining.join('&')
    return { connectionString: url.toString(), env }
  }

  // An explicit empty password bypasses any password in the named service.
  const directory = await mkdtemp(path.join(tmpdir(), 'musicbrainz-psql-'))
  const dispose = () => rm(directory, { recursive: true, force: true })
  try {
    const file = path.join(directory, 'pgpass')
    const escaped = password.replace(/[\\:]/g, '\\$&')
    await writeFile(file, `*:*:*:*:${escaped}\n`, { mode: 0o600, flag: 'wx' })
    remaining.push(`passfile=${encodeURIComponent(file)}`)
    url.search = remaining.join('&')
    return { connectionString: url.toString(), env, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
