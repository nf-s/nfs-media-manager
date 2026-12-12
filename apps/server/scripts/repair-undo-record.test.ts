import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runPublicListingArtistRepair } from './repair-public-listing-artists'
import { runSoundchartsTitleRepair } from './repair-soundcharts-title-matches'
import { recordPath } from './repair-undo-record'

type SavePage = (page: { trackId: string }[]) => Promise<void>
const repair = vi.hoisted(() =>
  vi.fn<
    (
      db: unknown,
      options: { onApplied: SavePage },
    ) => Promise<{ unavailable: null }>
  >(),
)
const worktrees = vi.hoisted(() => vi.fn(() => ''))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: worktrees,
}))
vi.mock('@/lib/db', () => ({ db: { $client: { end: vi.fn() } } }))
vi.mock('@/services/public-listing-artist-repair', () => ({
  repairPublicListingArtists: repair,
  upgradePublicListingArtists: repair,
  linkPublicListingAlbums: repair,
  followPublicListingMergedNames: repair,
}))

vi.mock('@/services/jobs', () => ({}))
vi.mock('@/services/soundcharts-title-match-repair', () => ({
  repairSoundchartsTitleMatches: repair,
}))

let directory: string
let record: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'listing-repair-'))
  record = join(directory, 'undo.json')
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

it('keeps the undo file outside another checkout of the same project', () => {
  worktrees.mockReturnValueOnce(`worktree ${directory}\0HEAD fixture\0\0`)
  expect(recordPath(record)).toBeNull()
})

it.skipIf(!process.getuid)(
  'refuses a folder where other users can replace the record',
  async () => {
    await chmod(directory, 0o777)
    await expect(
      runPublicListingArtistRepair(['--apply', '--record', record]),
    ).rejects.toThrow('private folder')
    expect(await readdir(directory)).toEqual([])
  },
)

it.each([
  '',
  '--musicbrainz',
  '--album-links',
  '--merged-names',
  'soundcharts',
])('keeps each undo page private and complete for %s', async (mode) => {
  const partial = record + '.partial'
  await writeFile(partial, 'unrelated')
  repair.mockImplementationOnce(async (_, { onApplied }) => {
    const rows = []
    for (const trackId of ['first', 'second']) {
      rows.push({ trackId })
      await onApplied([{ trackId }])
      expect((await stat(record)).mode & 0o777).toBe(0o600)
      expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({
        version: 1,
        [mode === '--album-links' ? 'albumLinks' : 'entries']: rows,
      })
      expect(await readFile(partial, 'utf8')).toBe('unrelated')
    }
    return { unavailable: null }
  })
  const args = ['--apply', '--record', record]
  if (mode === 'soundcharts') await runSoundchartsTitleRepair(args)
  else await runPublicListingArtistRepair(mode ? [...args, mode] : args)
  expect((await readdir(directory)).sort()).toEqual([
    'undo.json',
    'undo.json.partial',
  ])
})

it.each([false, true])(
  'refuses a competing record after a prior page = %s',
  async (priorPage) => {
    repair.mockImplementationOnce(async (_, { onApplied }) => {
      if (priorPage) {
        await onApplied([{ trackId: 'first' }])
        await rename(record, record + '.saved')
      }
      await writeFile(record, 'other run')
      await onApplied([{ trackId: 'second' }])
      return { unavailable: null }
    })
    await expect(
      runPublicListingArtistRepair(['--apply', '--record', record]),
    ).rejects.toThrow()
    expect(await readFile(record, 'utf8')).toBe('other run')
    expect(await readdir(directory)).toHaveLength(priorPage ? 2 : 1)
  },
)
