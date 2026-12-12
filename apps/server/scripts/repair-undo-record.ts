import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { link, lstat, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findWorkspaceRootPath } from '@/lib/load-workspace-env'

function inside(parent: string, path: string) {
  const offset = relative(parent, path)
  return (
    offset === '' ||
    (offset !== '..' &&
      !offset.startsWith('..' + sep) &&
      !offset.startsWith(sep))
  )
}

/** The undo record must be a new file outside every checkout of the repository. */
export function recordPath(value: string) {
  const path = resolve(value)
  const folder = dirname(path)
  if (!existsSync(folder) || existsSync(path)) return null
  const real = join(realpathSync(folder), basename(path))
  const checkout = fileURLToPath(new URL('../../../', import.meta.url))
  const roots = [checkout, findWorkspaceRootPath(process.cwd())]
  if (existsSync(join(checkout, '.git'))) {
    const worktrees = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain', '-z'],
      {
        cwd: checkout,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    for (const field of worktrees.split('\0')) {
      if (field.startsWith('worktree '))
        roots.push(field.slice('worktree '.length))
    }
  }
  for (const root of roots) {
    if (root && existsSync(root) && inside(realpathSync(root), real))
      return null
  }
  return real
}

export class RecordDirectoryError extends Error {}

// Keep other users from swapping entries between the identity check and rename.
function checkRecordDirectory(folder: string) {
  if (!process.getuid) return
  const { uid, mode } = statSync(folder)
  const trustedOwner = uid === process.getuid() || uid === 0
  const sticky = (mode & 0o1000) !== 0
  if (!trustedOwner || (!sticky && (mode & 0o022) !== 0))
    throw new RecordDirectoryError(
      'Choose a private folder for the undo record.',
    )
}

/** Publish complete pages and keep the previous inode alive while checking ownership. */
export function createRecordWriter(path: string) {
  checkRecordDirectory(dirname(path))
  let directory: string | undefined
  let previous: string | undefined
  return {
    async save(contents: string) {
      checkRecordDirectory(dirname(path))
      directory ??= await mkdtemp(join(dirname(path), '.repair-'))
      const next = join(directory, 'next')
      await writeFile(next, contents, { flag: 'wx', mode: 0o600 })
      if (!previous) {
        // The destination may have appeared since argument validation.
        await link(next, path)
        previous = join(directory, 'previous')
        await rename(next, previous)
        return
      }
      const pending = join(directory, 'pending')
      await link(next, pending)
      const saved = await lstat(previous, { bigint: true })
      const current = await lstat(path, { bigint: true })
      if (saved.dev !== current.dev || saved.ino !== current.ino)
        throw new Error('The undo record was replaced during the repair.')
      await rename(next, path)
      await rename(pending, previous)
    },
    async close() {
      if (directory) await rm(directory, { recursive: true, force: true })
    },
  }
}
