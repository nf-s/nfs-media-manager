import { describe, expect, it } from 'vitest'
import {
  type MusicBrainzSeriesMemberType,
  type MusicBrainzSeriesPassCandidate,
  type MusicBrainzSeriesPassMember,
} from '@repo/schemas/musicbrainz-series-pass'
import {
  decideMusicBrainzSeriesLink,
  type MusicBrainzSeriesLinkInput,
} from './links'

const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const entity = mbid(1)
const otherSeries = mbid(2)

function candidate(
  id: string,
  facts: Partial<MusicBrainzSeriesPassCandidate> = {},
): MusicBrainzSeriesPassCandidate {
  return {
    id,
    basis: 'release-group',
    inLibrary: true,
    byId: true,
    ...facts,
  }
}

function decide(
  entityType: MusicBrainzSeriesMemberType,
  candidates: MusicBrainzSeriesPassCandidate[],
  options: Partial<
    Omit<MusicBrainzSeriesLinkInput, 'member' | 'candidates'>
  > = {},
) {
  return decideMusicBrainzSeriesLink({
    member: { entityType, entityId: entity },
    existing: null,
    candidates,
    collection: new Set(),
    vetoed: new Set(),
    ...options,
  })
}

describe('decideMusicBrainzSeriesLink', () => {
  describe('release members', () => {
    it('links the album holding the release before the group’s albums', () => {
      expect(
        decide('release', [
          candidate('album-1', { inLibrary: true }),
          candidate('album-2', { basis: 'release', inLibrary: false }),
        ]),
      ).toEqual({
        state: 'set',
        target: 'album',
        id: 'album-2',
        basis: 'release',
        decidedBy: 'only',
        conflict: false,
        candidates: 1,
        vetoed: 0,
      })
    })

    it('links as its release group when no album holds the release', () => {
      expect(
        decide('release', [
          candidate('album-2', { inLibrary: false }),
          candidate('album-1'),
        ]),
      ).toMatchObject({
        state: 'set',
        id: 'album-1',
        basis: 'release-group',
        decidedBy: 'owned',
        candidates: 2,
      })
    })

    it('narrows several albums holding the release as for a release group', () => {
      expect(
        decide('release', [
          candidate('album-1', { basis: 'release', inLibrary: false }),
          candidate('album-2', { basis: 'release' }),
          candidate('album-3'),
        ]),
      ).toMatchObject({
        id: 'album-2',
        basis: 'release',
        decidedBy: 'owned',
        candidates: 2,
      })
    })
  })

  describe('release group members', () => {
    it('links the owned album before a shadow', () => {
      expect(
        decide('release_group', [
          candidate('album-1', { inLibrary: false }),
          candidate('album-2'),
        ]),
      ).toMatchObject({
        state: 'set',
        target: 'album',
        id: 'album-2',
        basis: 'release-group',
        decidedBy: 'owned',
      })
    })

    it('puts ownership before the series’ collection', () => {
      expect(
        decide(
          'release_group',
          [candidate('album-1', { inLibrary: false }), candidate('album-2')],
          { collection: new Set(['album-1']) },
        ),
      ).toMatchObject({ id: 'album-2', decidedBy: 'owned' })
    })

    it('then links the album already in the series’ collection', () => {
      expect(
        decide(
          'release_group',
          [candidate('album-1'), candidate('album-2', { byId: false })],
          { collection: new Set(['album-2']) },
        ),
      ).toMatchObject({ id: 'album-2', decidedBy: 'collection' })
    })

    it('then links an album identified by ID over one identified by name', () => {
      expect(
        decide('release_group', [
          candidate('album-1', { byId: false }),
          candidate('album-2'),
        ]),
      ).toMatchObject({ id: 'album-2', decidedBy: 'id' })
    })

    it('then links the lowest ID', () => {
      expect(
        decide('release_group', [
          candidate('album-3'),
          candidate('album-1'),
          candidate('album-2'),
        ]),
      ).toMatchObject({ id: 'album-1', decidedBy: 'lowest-id', candidates: 3 })
    })
  })

  describe('recording members', () => {
    it('links the track in the library first', () => {
      expect(
        decide('recording', [
          candidate('track-1', { basis: 'recording', inLibrary: false }),
          candidate('track-2', { basis: 'recording' }),
        ]),
      ).toEqual({
        state: 'set',
        target: 'track',
        id: 'track-2',
        basis: 'recording',
        decidedBy: 'owned',
        conflict: false,
        candidates: 2,
        vetoed: 0,
      })
    })

    it('then links the lowest ID, without the album steps', () => {
      expect(
        decide(
          'recording',
          [
            candidate('track-2', { basis: 'recording' }),
            candidate('track-1', { basis: 'recording', byId: false }),
          ],
          { collection: new Set(['track-2']) },
        ),
      ).toMatchObject({ id: 'track-1', decidedBy: 'lowest-id' })
    })
  })

  describe('artist members', () => {
    it('links the artist with the lowest ID', () => {
      expect(
        decide(
          'artist',
          [
            candidate('artist-2', { basis: 'artist' }),
            candidate('artist-1', { basis: 'artist', byId: false }),
          ],
          { collection: new Set(['artist-2']) },
        ),
      ).toEqual({
        state: 'set',
        target: 'artist',
        id: 'artist-1',
        basis: 'artist',
        decidedBy: 'lowest-id',
        conflict: false,
        candidates: 2,
        vetoed: 0,
      })
    })
  })

  describe('series members', () => {
    it('links the member series itself', () => {
      expect(decide('series', [])).toEqual({
        state: 'set',
        target: 'series',
        id: entity,
        basis: 'series',
        decidedBy: 'only',
        conflict: false,
        candidates: 1,
        vetoed: 0,
      })
    })
  })

  describe('work and event members', () => {
    it.each(['work', 'event'] as const)('links a %s to nothing', (type) => {
      expect(decide(type, [candidate('album-1')])).toEqual({
        state: 'none',
        target: null,
        id: null,
        basis: null,
        decidedBy: null,
        conflict: false,
        candidates: 0,
        vetoed: 0,
      })
    })
  })

  describe('decidedBy', () => {
    it('is only with a single candidate', () => {
      expect(
        decide('release_group', [candidate('album-1', { inLibrary: false })]),
      ).toMatchObject({ id: 'album-1', decidedBy: 'only', candidates: 1 })
    })

    it('is not a step every candidate passes', () => {
      expect(
        decide('release_group', [candidate('album-1'), candidate('album-2')], {
          collection: new Set(['album-2']),
        }),
      ).toMatchObject({ id: 'album-2', decidedBy: 'collection' })
    })

    it('is not a step no candidate passes', () => {
      expect(
        decide('release_group', [
          candidate('album-1', { inLibrary: false, byId: false }),
          candidate('album-2', { inLibrary: false }),
        ]),
      ).toMatchObject({ id: 'album-2', decidedBy: 'id' })
    })
  })

  describe('vetoes', () => {
    it('never links a vetoed album and counts it', () => {
      expect(
        decide('release_group', [candidate('album-1'), candidate('album-2')], {
          vetoed: new Set(['album-1']),
        }),
      ).toMatchObject({
        state: 'set',
        id: 'album-2',
        decidedBy: 'only',
        candidates: 1,
        vetoed: 1,
      })
    })

    it('falls back to the group’s albums when the only release album is vetoed', () => {
      expect(
        decide(
          'release',
          [candidate('album-1', { basis: 'release' }), candidate('album-2')],
          { vetoed: new Set(['album-1']) },
        ),
      ).toMatchObject({
        state: 'set',
        id: 'album-2',
        basis: 'release-group',
        candidates: 1,
        vetoed: 1,
      })
    })

    it('links nothing when every candidate is vetoed', () => {
      expect(
        decide('release_group', [candidate('album-1'), candidate('album-2')], {
          vetoed: new Set(['album-1', 'album-2']),
        }),
      ).toEqual({
        state: 'none',
        target: 'album',
        id: null,
        basis: null,
        decidedBy: null,
        conflict: false,
        candidates: 0,
        vetoed: 2,
      })
    })

    it('does not apply to tracks or artists', () => {
      expect(
        decide('recording', [candidate('track-1', { basis: 'recording' })], {
          vetoed: new Set(['track-1']),
        }),
      ).toMatchObject({ state: 'set', id: 'track-1', vetoed: 0 })
      expect(
        decide('artist', [candidate('artist-1', { basis: 'artist' })], {
          vetoed: new Set(['artist-1']),
        }),
      ).toMatchObject({ state: 'set', id: 'artist-1', vetoed: 0 })
    })
  })

  describe('existing links', () => {
    it('keeps an existing link that is among the candidates', () => {
      expect(
        decide('release_group', [candidate('album-1'), candidate('album-2')], {
          existing: 'album-2',
        }),
      ).toMatchObject({ state: 'kept', id: 'album-2', conflict: false })
    })

    it('keeps an existing link and reports a conflict when no candidate is it', () => {
      expect(
        decide('release_group', [candidate('album-1')], {
          existing: 'album-9',
        }),
      ).toMatchObject({ state: 'kept', id: 'album-9', conflict: true })
    })

    it('is not a conflict when there are no candidates', () => {
      expect(decide('recording', [], { existing: 'track-9' })).toMatchObject({
        state: 'kept',
        id: 'track-9',
        conflict: false,
      })
    })

    it('reports a member series link that differs from the member’s MBID', () => {
      expect(decide('series', [], { existing: otherSeries })).toMatchObject({
        state: 'kept',
        id: otherSeries,
        conflict: true,
      })
      expect(decide('series', [], { existing: entity })).toMatchObject({
        state: 'kept',
        id: entity,
        conflict: false,
      })
    })
  })

  it('decides two memberships of the same entity independently and alike', () => {
    const membership = (
      relationId: number,
      ordinal: number,
    ): MusicBrainzSeriesPassMember => ({
      seriesId: otherSeries,
      relationId,
      ordinal,
      entityType: 'release_group',
      entityId: entity,
      title: 'Invented Album',
      artistCredit: 'Invented Artist',
      number: null,
      linkOrder: 0,
      ended: false,
      releaseGroupId: entity,
    })
    const input = {
      existing: null,
      candidates: [candidate('album-2'), candidate('album-1', { byId: false })],
      collection: new Set<string>(),
      vetoed: new Set<string>(),
    }
    const first = decideMusicBrainzSeriesLink({
      ...input,
      member: membership(1, 1),
    })
    const repeat = decideMusicBrainzSeriesLink({
      ...input,
      member: membership(2, 5),
    })
    expect(first).toMatchObject({
      state: 'set',
      id: 'album-2',
      decidedBy: 'id',
    })
    expect(repeat).toEqual(first)
  })
})
