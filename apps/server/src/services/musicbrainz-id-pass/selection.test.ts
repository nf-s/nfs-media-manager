import { describe, expect, it } from 'vitest'
import {
  type MusicBrainzIdPassIdentity,
  type MusicBrainzIdPassItem,
  type MusicBrainzIdPassMatch,
  type MusicBrainzIdPassRelease,
  type MusicBrainzIdPassResolution,
} from '@repo/schemas/musicbrainz-id-pass'
import { decideMusicBrainzIdPass } from './selection'

const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const group = mbid(1)
const otherGroup = mbid(2)
const first = mbid(11)
const second = mbid(12)
const third = mbid(13)
const releases = [first, second, third]

type Candidate = MusicBrainzIdPassResolution['candidates'][number]
type Held = MusicBrainzIdPassItem['identities']

function release(
  id: string,
  facts: Partial<MusicBrainzIdPassRelease> = {},
): MusicBrainzIdPassRelease {
  return {
    mbid: id,
    rowId: releases.indexOf(id) + 1,
    status: 'Official',
    formats: ['Digital Media'],
    trackCount: 10,
    firstDate: '2020-01-01',
    countries: ['XA'],
    barcode: null,
    sharedTrackIdentities: 0,
    ...facts,
  }
}

/** A Spotify album ID carried by a release of the group. */
function onRelease(
  value: string,
  id: string,
  facts: Partial<MusicBrainzIdPassRelease> = {},
  ended = false,
): Candidate {
  return {
    service: 'spotify',
    kind: 'album',
    value,
    source: { entityType: 'release', mbid: id },
    linkType: 'streaming',
    ended,
    release: release(id, facts),
    target: group,
  }
}

const ownMbid: Candidate = {
  service: 'musicbrainz',
  kind: 'release-group',
  value: group,
  source: { entityType: 'release-group', mbid: group },
  linkType: null,
  ended: false,
  release: null,
  target: group,
}

const groupMbid = {
  service: 'musicbrainz',
  kind: 'release-group',
  value: group,
}

function match(
  input: MusicBrainzIdPassIdentity | null,
  found: Partial<MusicBrainzIdPassMatch> = {},
): MusicBrainzIdPassMatch {
  return {
    entityType: 'release-group',
    mbid: group,
    method: input === null ? 'name' : 'mbid',
    ended: null,
    input,
    target: { entityType: 'release-group', mbid: group },
    ...found,
  }
}

function album(
  held: Held = [{ ...groupMbid, origin: 'library' }],
  fields: Partial<MusicBrainzIdPassItem> = {},
): MusicBrainzIdPassItem {
  return {
    kind: 'album',
    id: 'album-1',
    inLibrary: true,
    title: 'Copper Weather',
    artist: 'Velmont Arcade',
    identities: held,
    trackCount: null,
    trackIdentities: [],
    ...fields,
  }
}

function resolution(
  candidates: Candidate[],
  matches: MusicBrainzIdPassMatch[] = [match(groupMbid)],
  kind: MusicBrainzIdPassItem['kind'] = 'album',
): MusicBrainzIdPassResolution {
  return { kind, id: 'album-1', matches, candidates: [ownMbid, ...candidates] }
}

function decide(
  item: MusicBrainzIdPassItem,
  resolved: MusicBrainzIdPassResolution,
  nameFallback = false,
) {
  return decideMusicBrainzIdPass(item, resolved, { nameFallback })
}

function spotify(
  item: MusicBrainzIdPassItem,
  resolved: MusicBrainzIdPassResolution,
) {
  const found = decide(item, resolved).selections.find(
    (selection) =>
      selection.service === 'spotify' && selection.kind === 'album',
  )
  if (!found) throw new Error('No Spotify album selection')
  return found
}

describe('decideMusicBrainzIdPass selection order', () => {
  it('only: one distinct value decides, from any number of releases', () => {
    const decision = decide(
      album(),
      resolution([onRelease('S1', first), onRelease('S1', second)]),
    )
    expect(decision).toMatchObject({ basis: 'id', unresolved: null })
    expect(decision.selections).toEqual([
      {
        service: 'musicbrainz',
        kind: 'release-group',
        state: 'confirmed',
        value: group,
        decidedBy: 'only',
        candidate: {
          service: 'musicbrainz',
          kind: 'release-group',
          value: group,
          source: { entityType: 'release-group', mbid: group },
          linkType: null,
          ended: false,
          release: null,
        },
        candidateValues: [group],
        heldValues: [group],
      },
      {
        service: 'spotify',
        kind: 'album',
        state: 'new',
        value: 'S1',
        decidedBy: 'only',
        candidate: {
          service: 'spotify',
          kind: 'album',
          value: 'S1',
          source: { entityType: 'release', mbid: first },
          linkType: 'streaming',
          ended: false,
          release: release(first),
        },
        candidateValues: ['S1'],
        heldValues: [],
      },
    ])
    expect(decision.evidence).toHaveLength(3)
  })

  it('library: a held value among the candidates is confirmed', () => {
    const selection = spotify(
      album([
        { ...groupMbid, origin: 'library' },
        { service: 'spotify', kind: 'album', value: 'S2', origin: 'library' },
      ]),
      resolution([onRelease('S1', first), onRelease('S2', second)]),
    )
    expect(selection).toMatchObject({
      state: 'confirmed',
      value: 'S2',
      decidedBy: 'library',
      candidateValues: ['S1', 'S2'],
      heldValues: ['S2'],
    })
  })

  it('library: a held value not among the candidates is a conflict and nothing is chosen', () => {
    const held: Held = [
      { ...groupMbid, origin: 'library' },
      { service: 'spotify', kind: 'album', value: 'S9', origin: 'library' },
    ]
    expect(
      spotify(
        album(held),
        resolution([onRelease('S1', first), onRelease('S2', second)]),
      ),
    ).toEqual({
      service: 'spotify',
      kind: 'album',
      state: 'conflict',
      value: null,
      decidedBy: 'library',
      candidate: null,
      candidateValues: ['S1', 'S2'],
      heldValues: ['S9'],
    })
    expect(
      spotify(album(held), resolution([onRelease('S1', first)])),
    ).toMatchObject({ state: 'conflict', value: null, decidedBy: 'library' })
  })

  it('release: the release whose MBID the item holds supplies the value', () => {
    const releaseId = { service: 'musicbrainz', kind: 'release', value: second }
    const selection = spotify(
      album([
        { ...groupMbid, origin: 'library' },
        { ...releaseId, origin: 'library' },
      ]),
      resolution(
        [onRelease('S1', first), onRelease('S2', second)],
        [
          match(groupMbid),
          match(releaseId, { entityType: 'release', mbid: second }),
        ],
      ),
    )
    expect(selection).toMatchObject({
      state: 'new',
      value: 'S2',
      decidedBy: 'release',
    })
  })

  it('release: a barcode matching exactly one release of the group supplies the value', () => {
    const barcode = {
      service: 'barcode',
      kind: 'barcode',
      value: '4006381333931',
    }
    const selection = spotify(
      album([{ ...barcode, origin: 'library' }]),
      resolution(
        [onRelease('S1', first), onRelease('S2', second)],
        [
          match(barcode, {
            entityType: 'release',
            mbid: first,
            method: 'barcode',
          }),
        ],
      ),
    )
    expect(selection).toMatchObject({ value: 'S1', decidedBy: 'release' })
  })

  it('a step that would leave none is skipped', () => {
    const releaseId = { service: 'musicbrainz', kind: 'release', value: third }
    const selection = spotify(
      album([{ ...releaseId, origin: 'library' }], { trackCount: 7 }),
      resolution(
        [
          onRelease('S1', first, { status: 'Bootleg' }),
          onRelease('S2', second),
        ],
        [match(releaseId, { entityType: 'release', mbid: third })],
      ),
    )
    // Release 3 carries no Spotify ID and no release has 7 tracks.
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'official' })
  })

  it('edition: the release with the item’s track count', () => {
    const selection = spotify(
      album(undefined, { trackCount: 12 }),
      resolution([
        onRelease('S1', first, { trackCount: 10 }),
        onRelease('S2', second, { trackCount: 12 }),
      ]),
    )
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'edition' })
  })

  it('edition: then the release sharing most of the item’s track identities', () => {
    const selection = spotify(
      album(undefined, { trackCount: 12 }),
      resolution([
        onRelease('S1', first, { trackCount: 12, sharedTrackIdentities: 5 }),
        onRelease('S2', second, { trackCount: 12, sharedTrackIdentities: 3 }),
        onRelease('S3', third, { trackCount: 10, sharedTrackIdentities: 9 }),
      ]),
    )
    expect(selection).toMatchObject({ value: 'S1', decidedBy: 'edition' })
  })

  it('official: drops ended links', () => {
    const selection = spotify(
      album(),
      resolution([onRelease('S1', first, {}, true), onRelease('S2', second)]),
    )
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'official' })
  })

  it('official: keeps Official releases over Bootleg ones', () => {
    const selection = spotify(
      album(),
      resolution([
        onRelease('S1', first, { status: 'Bootleg' }),
        onRelease('S2', second),
      ]),
    )
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'official' })
  })

  it('official: prefers a Digital Media release', () => {
    const selection = spotify(
      album(),
      resolution([
        onRelease('S1', first, { formats: ['CD'] }),
        onRelease('S2', second, { formats: ['CD', 'Digital Media'] }),
      ]),
    )
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'official' })
  })

  it('most-linked: the value most releases point at', () => {
    const selection = spotify(
      album(),
      resolution([
        onRelease('S1', first),
        onRelease('S2', second),
        onRelease('S2', third),
      ]),
    )
    expect(selection).toMatchObject({
      value: 'S2',
      decidedBy: 'most-linked',
      candidate: { source: { mbid: second } },
    })
  })

  it('original: the earliest release', () => {
    const selection = spotify(
      album(),
      resolution([
        onRelease('S1', first, { firstDate: '2021' }),
        onRelease('S2', second, { firstDate: '2019-06' }),
        onRelease('S3', third, { firstDate: null }),
      ]),
    )
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'original' })
  })

  it('original: a worldwide release over a single country on the same date', () => {
    const selection = spotify(
      album(),
      resolution([
        onRelease('S1', first, { countries: ['XA'] }),
        onRelease('S2', second, { countries: ['XW'] }),
      ]),
    )
    expect(selection).toMatchObject({ value: 'S2', decidedBy: 'original' })
  })

  it('original: then the lowest release row ID', () => {
    const selection = spotify(
      album(),
      resolution([onRelease('S2', second), onRelease('S1', first)]),
    )
    expect(selection).toMatchObject({ value: 'S1', decidedBy: 'original' })
  })

  it('a value an earlier run chose is kept when the order chooses it again', () => {
    const selection = spotify(
      album([
        { ...groupMbid, origin: 'library' },
        { service: 'spotify', kind: 'album', value: 'S2', origin: 'pass' },
      ]),
      resolution([
        onRelease('S1', first, { status: 'Bootleg' }),
        onRelease('S2', second),
      ]),
    )
    expect(selection).toMatchObject({
      state: 'kept',
      value: 'S2',
      decidedBy: 'official',
      heldValues: ['S2'],
    })
  })

  it('a value an earlier run chose is replaced when the order chooses another', () => {
    const selection = spotify(
      album([
        { ...groupMbid, origin: 'library' },
        { service: 'spotify', kind: 'album', value: 'S1', origin: 'pass' },
      ]),
      resolution([
        onRelease('S1', first, { status: 'Bootleg' }),
        onRelease('S2', second),
      ]),
    )
    expect(selection).toMatchObject({
      state: 'replaced',
      value: 'S2',
      decidedBy: 'official',
      heldValues: ['S1'],
    })
  })

  it('keeps barcodes and release MBIDs as evidence only', () => {
    const decision = decide(
      album(),
      resolution([
        {
          ...onRelease(first, first),
          service: 'musicbrainz',
          kind: 'release',
          linkType: null,
        },
        {
          ...onRelease('4006381333931', first),
          service: 'barcode',
          kind: 'barcode',
          linkType: null,
        },
      ]),
    )
    expect(decision.evidence).toHaveLength(3)
    expect(
      decision.selections.map((selection) => [
        selection.service,
        selection.kind,
      ]),
    ).toEqual([['musicbrainz', 'release-group']])
  })

  it('treats a held MBID that redirects to the entity as the entity’s MBID', () => {
    const old = {
      service: 'musicbrainz',
      kind: 'release-group',
      value: mbid(99),
    }
    const decision = decide(
      album([{ ...old, origin: 'library' }]),
      resolution([], [match(old, { method: 'mbid-redirect' })]),
    )
    expect(decision.selections).toMatchObject([
      {
        state: 'confirmed',
        value: group,
        decidedBy: 'only',
        heldValues: [old.value],
      },
    ])
  })
})

describe('decideMusicBrainzIdPass for artists and recordings', () => {
  const artist = mbid(500)
  const artistMbid = { service: 'musicbrainz', kind: 'artist', value: artist }
  const item: MusicBrainzIdPassItem = {
    kind: 'artist',
    id: 'artist-1',
    inLibrary: true,
    title: null,
    artist: 'Velmont Arcade',
    identities: [{ ...artistMbid, origin: 'library' }],
    trackCount: null,
    trackIdentities: [],
  }
  const link = (
    value: string,
    ended = false,
    linkType = 'streaming',
  ): Candidate => ({
    service: 'spotify',
    kind: 'artist',
    value,
    source: { entityType: 'artist', mbid: artist },
    linkType,
    ended,
    release: null,
    target: artist,
  })
  const resolve = (candidates: Candidate[]): MusicBrainzIdPassResolution => ({
    kind: 'artist',
    id: 'artist-1',
    matches: [
      match(artistMbid, {
        entityType: 'artist',
        mbid: artist,
        target: { entityType: 'artist', mbid: artist },
      }),
    ],
    candidates,
  })
  const chosen = (candidates: Candidate[]) =>
    decide(item, resolve(candidates)).selections.find(
      (selection) => selection.service === 'spotify',
    )

  it('drops ended links', () => {
    expect(chosen([link('A1', true), link('B2')])).toMatchObject({
      value: 'B2',
      decidedBy: 'official',
    })
  })

  it('then takes the value with the most relationships', () => {
    expect(
      chosen([link('A1'), link('B2'), link('B2', false, 'free streaming')]),
    ).toMatchObject({ value: 'B2', decidedBy: 'most-linked' })
  })

  it('then the lowest value in code-point order', () => {
    expect(chosen([link('b2'), link('B2'), link('a1')])).toMatchObject({
      value: 'B2',
      decidedBy: 'original',
    })
  })
})

describe('decideMusicBrainzIdPass identification', () => {
  const spotifyAlbum = { service: 'spotify', kind: 'album', value: 'S1' }
  const held: Held = [{ ...spotifyAlbum, origin: 'library' }]

  it('identifies by ID when every ID match reaches one entity', () => {
    const decision = decide(
      album(held),
      resolution(
        [onRelease('S1', first)],
        [
          match(spotifyAlbum, {
            entityType: 'release',
            mbid: first,
            method: 'external-id',
            ended: false,
          }),
          match(null),
        ],
      ),
    )
    expect(decision).toMatchObject({
      basis: 'id',
      unresolved: null,
      identity: { method: 'external-id', input: spotifyAlbum },
    })
  })

  it('reports IDs that lead to different entities', () => {
    const decision = decide(
      album([...held, { ...groupMbid, origin: 'library' }]),
      resolution(
        [],
        [
          match(groupMbid),
          match(spotifyAlbum, {
            entityType: 'release',
            mbid: first,
            method: 'external-id',
            target: { entityType: 'release-group', mbid: otherGroup },
          }),
        ],
      ),
    )
    expect(decision).toEqual({
      kind: 'album',
      id: 'album-1',
      inLibrary: true,
      basis: null,
      identity: null,
      unresolved: 'ids-disagree',
      review: {
        title: album().title,
        artist: album().artist,
        targets: [
          { entityType: 'release-group', mbid: group },
          { entityType: 'release-group', mbid: otherGroup },
        ],
      },
      evidence: [],
      selections: [],
    })
  })

  it('reports one ID that belongs to several entities', () => {
    const decision = decide(
      album(held),
      resolution(
        [],
        [
          match(spotifyAlbum, { method: 'external-id' }),
          match(spotifyAlbum, {
            method: 'external-id',
            mbid: otherGroup,
            target: { entityType: 'release-group', mbid: otherGroup },
          }),
        ],
      ),
    )
    expect(decision.unresolved).toBe('ambiguous-id')
  })

  it('identifies by name an item that holds no ID', () => {
    const decision = decide(album([]), resolution([], [match(null)]))
    expect(decision).toMatchObject({
      basis: 'name',
      unresolved: null,
      identity: { method: 'name', input: null },
    })
  })

  it('accepts a name match for an item whose IDs did not match only with name fallback', () => {
    const resolved = resolution([], [match(null)])
    expect(decide(album(held), resolved, true)).toMatchObject({
      basis: 'name-fallback',
      unresolved: null,
    })
    expect(decide(album(held), resolved, false)).toMatchObject({
      basis: null,
      unresolved: 'name-not-accepted',
      evidence: [],
    })
  })

  it('reports several entities that fit the name', () => {
    const decision = decide(
      album([]),
      resolution(
        [],
        [
          match(null),
          match(null, {
            mbid: otherGroup,
            target: { entityType: 'release-group', mbid: otherGroup },
          }),
        ],
      ),
    )
    expect(decision.unresolved).toBe('ambiguous-name')
    expect(decision.review?.targets).toHaveLength(2)
  })

  it('reports no match', () => {
    expect(decide(album(held), resolution([], [])).unresolved).toBe('no-match')
  })

  it('never identifies an artist by name alone', () => {
    const artist = mbid(600)
    const item: MusicBrainzIdPassItem = {
      ...album([]),
      kind: 'artist',
      title: null,
    }
    const resolved = resolution(
      [],
      [
        match(null, {
          entityType: 'artist',
          mbid: artist,
          target: { entityType: 'artist', mbid: artist },
        }),
      ],
      'artist',
    )
    expect(decide(item, resolved, true).unresolved).toBe('name-not-accepted')
    expect(decide(item, resolution([], [], 'artist')).unresolved).toBe(
      'no-match',
    )
  })

  it('accepts only an exact name match', () => {
    const decision = decide(
      album([]),
      resolution(
        [],
        [
          match(null, { method: 'base-name' }),
          match(null, { method: 'name-artist-part' }),
          match(null, {
            method: 'release-name',
            entityType: 'release',
            mbid: first,
          }),
        ],
      ),
    )
    expect(decision.unresolved).toBe('no-match')
  })
})
