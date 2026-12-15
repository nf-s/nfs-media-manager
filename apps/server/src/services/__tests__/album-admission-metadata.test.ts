import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import {
  albumAdmissionLookupAddress,
  runAlbumAdmissionMetadata,
} from '../album-admission-metadata'
import type { TaskJobContext } from '../jobs'

const mocks = vi.hoisted(() => ({
  album: vi.fn(),
  overrides: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
  child: vi.fn(),
  local: vi.fn(),
  core: vi.fn(),
  hints: vi.fn(),
  rejections: vi.fn(),
  wake: vi.fn(),
  rym: vi.fn(),
}))

vi.mock('@/lib/db', () => {
  const database = {
    query: {
      mediaItem: { findFirst: mocks.album },
      providerReferenceOverride: { findMany: mocks.overrides },
    },
    select: () => ({ from: () => ({ where: mocks.select }) }),
    update: () => ({
      set: (data: unknown) => ({ where: () => mocks.update(data) }),
    }),
    transaction: (write: (database: unknown) => Promise<unknown>) =>
      write(database),
  }
  return { db: database }
})
vi.mock('../jobs', () => ({ enqueueAlbumAdmissionLookup: mocks.child }))
vi.mock('../album-verified-rym-address', () => ({
  verifiedRymAlbumAddress: mocks.rym,
}))
vi.mock('../album-match-rejections', () => ({
  readAlbumMatchRejections: mocks.rejections,
}))
vi.mock('../job-dispatch-context', () => ({ wakeJobProvider: mocks.wake }))
vi.mock('../musicbrainz-id-pass/library', () => ({
  readMusicBrainzIdPassItemsById: async () => ({ items: [] }),
}))
vi.mock('../musicbrainz-id-pass/plan', () => ({
  decideMusicBrainzIdPassResolved: vi.fn(),
}))
vi.mock('../musicbrainz-id-pass/persist', () => ({
  persistMusicBrainzIdPassDecisions: vi.fn(),
}))
vi.mock('../musicbrainz-core-backfill', () => ({
  matchStoredCoreItems: mocks.core,
}))
vi.mock('../musicbrainz-local/lookup', () => ({
  lookupMusicBrainzLocalIdPass: mocks.local,
}))
vi.mock('../provider-reference-hints', () => ({
  getProviderReferenceHints: mocks.hints,
  albumRequestAddressHints: () => [],
}))
vi.mock('../spotify-album-reference', () => ({
  hasCompleteStoredSpotifyTrackList: async () => false,
}))

const albumId = 'example-discovered-album'
const outsideAlbum = {
  id: albumId,
  title: 'Example Album',
  releaseDate: new Date('2020-01-01'),
  album: { spotifyUrl: null },
  credits: [{ artist: { name: 'Example Artist' } }],
  providerReferences: [],
}

const context: TaskJobContext = {
  jobId: 'admission-job',
  requestedByUserId: null,
  checkpoint: (write) => db.transaction(write),
  assertActive: async () => {},
  isActive: async () => true,
  log: async () => {},
  progress: async () => {},
  activity: async () => {},
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.album.mockResolvedValue(outsideAlbum)
  mocks.select.mockResolvedValue([])
  mocks.overrides.mockResolvedValue([])
  mocks.hints.mockResolvedValue([])
  mocks.rejections.mockResolvedValue([])
  mocks.local.mockResolvedValue({ status: 'unavailable' })
  mocks.core.mockResolvedValue(0)
  mocks.child.mockResolvedValue({ id: 'spotify-child' })
  mocks.wake.mockResolvedValue(undefined)
})

describe('metadata after album admission', () => {
  it('uses the existing name search for a title, artist and year without identifiers', async () => {
    for (const provider of [
      'spotify',
      'musicbrainz',
      'discogs',
    ] satisfies Parameters<typeof albumAdmissionLookupAddress>[1][]) {
      await expect(
        albumAdmissionLookupAddress(albumId, provider),
      ).resolves.toMatchObject({ referenceType: 'name-search' })
    }
    await expect(
      albumAdmissionLookupAddress(albumId, 'lastfm'),
    ).resolves.toBeUndefined()
    await expect(
      albumAdmissionLookupAddress(albumId, 'serply'),
    ).resolves.toBeUndefined()
  })

  it('uses an agreed barcode before names and holds competing Spotify editions', async () => {
    const code = {
      provider: 'spotify',
      referenceType: 'ean',
      externalId: '0000000123456',
    }
    mocks.album.mockResolvedValue({
      ...outsideAlbum,
      providerReferences: [code],
    })
    for (const provider of [
      'spotify',
      'musicbrainz',
      'discogs',
    ] satisfies Parameters<typeof albumAdmissionLookupAddress>[1][]) {
      await expect(
        albumAdmissionLookupAddress(albumId, provider),
      ).resolves.toEqual({ referenceType: 'upc', externalId: code.externalId })
    }
    mocks.album.mockResolvedValue({
      ...outsideAlbum,
      providerReferences: [
        code,
        ...['A', 'B'].map((letter) => ({
          provider: 'spotify',
          referenceType: 'album',
          externalId: letter.repeat(22),
        })),
      ],
    })
    await expect(
      albumAdmissionLookupAddress(albumId, 'spotify'),
    ).resolves.toBeUndefined()
  })

  it('checks Core then queues only Spotify from the first invocation', async () => {
    const result = await runAlbumAdmissionMetadata(context, {
      albumId,
      albumAdmission: { steps: [] },
    })
    expect(result.outcome).toBe('checkpoint-complete')
    expect(mocks.core).toHaveBeenCalledOnce()
    expect(mocks.child).toHaveBeenCalledWith(
      expect.anything(),
      context,
      albumId,
      'spotify',
      expect.objectContaining({ referenceType: 'name-search' }),
    )
    expect(mocks.child).toHaveBeenCalledOnce()
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'queued' }),
    )
    expect(mocks.wake).toHaveBeenCalledWith('spotify')
  })

  it('rechecks Core after Spotify completion and stops the sequence on cancellation', async () => {
    const options = {
      albumId,
      albumAdmission: {
        steps: [{ stage: 'core', status: 'skipped' }],
        waitingFor: 'spotify-child',
      },
    }
    mocks.select.mockResolvedValueOnce([{ status: 'cancelled' }])
    await expect(
      runAlbumAdmissionMetadata(context, options),
    ).resolves.toMatchObject({ outcome: 'stopped' })
    expect(mocks.child).not.toHaveBeenCalled()
    expect(mocks.core).not.toHaveBeenCalled()

    mocks.select.mockResolvedValueOnce([{ status: 'succeeded' }])
    await expect(
      runAlbumAdmissionMetadata(context, options),
    ).resolves.toMatchObject({ outcome: 'checkpoint-complete' })
    expect(mocks.core).toHaveBeenCalledOnce()
    expect(mocks.child).toHaveBeenCalledWith(
      expect.anything(),
      context,
      albumId,
      'musicbrainz',
      expect.anything(),
    )
    expect(mocks.child).toHaveBeenCalledOnce()
  })
})
