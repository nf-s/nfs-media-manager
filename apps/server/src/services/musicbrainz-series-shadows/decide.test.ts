import { describe, expect, it } from 'vitest'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import { coreSeriesAlbumMetadataKey } from '@repo/schemas/musicbrainz-series-directory'
import {
  musicBrainzSeriesShadowsSource,
  type MusicBrainzSeriesShadowGroup,
  type MusicBrainzSeriesShadowMember,
} from '@repo/schemas/musicbrainz-series-shadows'
import {
  decideMusicBrainzSeriesShadow,
  musicBrainzSeriesShadowDetails,
  musicBrainzSeriesShadowFields,
  musicBrainzSeriesShadowMemberKey,
  type MusicBrainzSeriesShadowInput,
} from './decide'

const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const groupId = mbid(1)
const releaseId = mbid(2)
const series = mbid(3)
const pin = { exportName: 'export-20261128', snapshotDate: '2026-11-28' }

const groupMember: MusicBrainzSeriesShadowMember = {
  seriesId: series,
  relationId: 10,
  entityType: 'release_group',
  entityId: groupId,
}
const releaseMember: MusicBrainzSeriesShadowMember = {
  seriesId: mbid(4),
  relationId: 11,
  entityType: 'release',
  entityId: releaseId,
}

function group(
  facts: Partial<MusicBrainzSeriesShadowGroup> = {},
): MusicBrainzSeriesShadowGroup {
  return {
    id: groupId,
    title: 'Invented Album',
    artists: [
      { mbid: mbid(5), creditedAs: 'First Player', joinPhrase: ' & ' },
      { mbid: mbid(6), creditedAs: 'Second Player', joinPhrase: '' },
    ],
    firstReleaseDate: '2024-05-17',
    coverArtReleaseId: releaseId,
    members: [groupMember],
    ...facts,
  }
}

function decide(facts: Partial<MusicBrainzSeriesShadowInput> = {}) {
  return decideMusicBrainzSeriesShadow({
    group: group(),
    held: 0,
    heldReleases: new Set(),
    linkedMembers: new Set(),
    taken: false,
    ...facts,
  })
}

describe('series shadow decision', () => {
  it('creates a shadow for a group no album stands for', () => {
    expect(decide()).toBe('create')
  })

  it('never creates one for a group an album is identified with', () => {
    expect(decide({ held: 1 })).toBe('held')
    expect(decide({ held: 2, taken: true })).toBe('held')
  })

  it('counts a release member covered by an album of its release', () => {
    const edition = group({ members: [releaseMember] })
    expect(decide({ group: edition, heldReleases: new Set([releaseId]) })).toBe(
      'linked',
    )
    // A release held does not cover a release-group member.
    expect(decide({ heldReleases: new Set([groupId]) })).toBe('create')
  })

  it('counts a member whose stored row links an album', () => {
    const both = group({ members: [groupMember, releaseMember] })
    expect(
      decide({
        group: both,
        linkedMembers: new Set([musicBrainzSeriesShadowMemberKey(groupMember)]),
        heldReleases: new Set([releaseId]),
      }),
    ).toBe('linked')
    expect(
      decide({
        group: both,
        linkedMembers: new Set([musicBrainzSeriesShadowMemberKey(groupMember)]),
      }),
    ).toBe('create')
  })

  it('leaves an existing item with the shadow ID alone', () => {
    expect(decide({ taken: true })).toBe('taken')
    expect(
      decide({
        taken: true,
        linkedMembers: new Set([musicBrainzSeriesShadowMemberKey(groupMember)]),
      }),
    ).toBe('linked')
  })
})

describe('series shadow fields', () => {
  it('builds the album from the group, pinned to the export', () => {
    const fields = musicBrainzSeriesShadowFields(group(), pin)
    expect(fields.media).toEqual({
      kind: 'album',
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: groupId,
      title: 'Invented Album',
      artworkUrl: `https://coverartarchive.org/release/${releaseId}/front-500`,
      releaseDate: new Date('2024-05-17T00:00:00.000Z'),
      referenceMetadata: {
        verified: true,
        source: musicBrainzSeriesShadowsSource,
        sourceRevision: pin.exportName,
        snapshotDate: pin.snapshotDate,
      },
    })
    expect(fields.initialMetadata).toEqual({
      [coreSeriesCreditsMetadataKey]: {
        revision: pin.exportName,
        snapshotDate: pin.snapshotDate,
        credits: [
          {
            name: 'First Player',
            musicbrainzId: mbid(5),
            billingOrder: 0,
            joinPhrase: ' & ',
          },
          {
            name: 'Second Player',
            musicbrainzId: mbid(6),
            billingOrder: 1,
            joinPhrase: '',
          },
        ],
      },
      [coreSeriesAlbumMetadataKey]: {
        revision: pin.exportName,
        snapshotDate: pin.snapshotDate,
        groupId,
        releaseDate: '2024-05-17',
        coverArtReleaseId: releaseId,
        appliedReleaseDate: true,
      },
    })
    expect(fields.releaseDate).toBe('2024-05-17')
    expect(JSON.stringify(fields)).not.toContain('mirrorCommit')
  })

  it('keeps a year-only date and drops an invalid one', () => {
    const year = musicBrainzSeriesShadowFields(
      group({ firstReleaseDate: '1999' }),
      pin,
    )
    expect(year.media.releaseDate).toEqual(new Date('1999-01-01T00:00:00.000Z'))
    expect(year.releaseDate).toBe('1999')
    expect(year.initialMetadata[coreSeriesAlbumMetadataKey]).toMatchObject({
      releaseDate: '1999',
      appliedReleaseDate: true,
    })
    for (const firstReleaseDate of ['1999-13', '1999-00-10', null]) {
      const fields = musicBrainzSeriesShadowFields(
        group({ firstReleaseDate }),
        pin,
      )
      expect(fields.media.releaseDate).toBeNull()
      expect(fields.releaseDate).toBeNull()
      expect(fields.initialMetadata[coreSeriesAlbumMetadataKey]).toEqual({
        revision: pin.exportName,
        snapshotDate: pin.snapshotDate,
        groupId,
        coverArtReleaseId: releaseId,
        appliedReleaseDate: false,
      })
    }
  })

  it('has no artwork without a release that has some', () => {
    const fields = musicBrainzSeriesShadowFields(
      group({ coverArtReleaseId: null }),
      pin,
    )
    expect(fields.media.artworkUrl).toBeNull()
    expect(
      fields.initialMetadata[coreSeriesAlbumMetadataKey],
    ).not.toHaveProperty('coverArtReleaseId')
  })

  it('records the members in the observation details', () => {
    const both = group({ members: [groupMember, releaseMember] })
    expect(
      musicBrainzSeriesShadowDetails(both, 'album-1', '2024-05-17', pin),
    ).toEqual({
      decision: 'newShadow',
      reason: 'No library album is identified with the release group.',
      source: musicBrainzSeriesShadowsSource,
      revision: pin.exportName,
      snapshotDate: pin.snapshotDate,
      outcome: 'shadow',
      albumId: 'album-1',
      groupId,
      releaseDate: '2024-05-17',
      coverArtReleaseId: releaseId,
      members: [
        { seriesId: series, relationId: 10 },
        { seriesId: mbid(4), relationId: 11 },
      ],
    })
  })
})
