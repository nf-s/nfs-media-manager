import { describe, expect, it } from 'vitest'
import { readCoreSeriesArtistCredits } from '../src/album-artist-credits'

const credits = [
  {
    name: 'Invented Artist',
    musicbrainzId: '00000000-0000-4000-8000-000000000001',
    billingOrder: 0,
  },
]

describe('series artist credits', () => {
  it('reads credits pinned to the Core mirror and to the local database', () => {
    const pin = { revision: 'export-1', snapshotDate: '2026-11-28', credits }
    expect(
      readCoreSeriesArtistCredits({ ...pin, mirrorCommit: 'a'.repeat(40) }),
    ).toEqual({ ...pin, mirrorCommit: 'a'.repeat(40) })
    expect(readCoreSeriesArtistCredits(pin)).toEqual(pin)
  })

  it('needs the revision and snapshot date', () => {
    expect(
      readCoreSeriesArtistCredits({ snapshotDate: '2026-11-28', credits }),
    ).toBeUndefined()
    expect(
      readCoreSeriesArtistCredits({ revision: 'export-1', credits }),
    ).toBeUndefined()
  })
})
