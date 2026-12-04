import { describe, expect, it } from 'vitest'
import type {
  MusicBrainzIdPassIdentity,
  MusicBrainzIdPassItem,
  MusicBrainzIdPassMatch,
  MusicBrainzIdPassResolution,
} from '@repo/schemas/musicbrainz-id-pass'
import type {
  MusicBrainzIdPassHeldMbidContext,
  MusicBrainzIdPassHeldMbidSource,
  MusicBrainzIdPassRecordingFacts,
} from './held-mbid'
import { decideMusicBrainzIdPass } from './selection'

const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const held = mbid(1)
const duplicate = mbid(2)
const marked = mbid(3)
const unfitting = mbid(4)
const elsewhere = mbid(5)

const isrc: MusicBrainzIdPassIdentity = {
  service: 'isrc',
  kind: 'isrc',
  value: 'XXHLD2600001',
}
const spotifyArtist: MusicBrainzIdPassIdentity = {
  service: 'spotify',
  kind: 'artist',
  value: 'HeldArtistSpotify00001',
}
const heldRecording: MusicBrainzIdPassIdentity = {
  service: 'musicbrainz',
  kind: 'recording',
  value: held,
}

function track(identities: MusicBrainzIdPassIdentity[]): MusicBrainzIdPassItem {
  return {
    kind: 'track',
    id: 'track-1',
    inLibrary: true,
    title: 'Night Kite',
    artist: 'Ondine Ferro',
    identities: identities.map((identity) => ({
      ...identity,
      origin: 'library',
    })),
    trackCount: null,
    trackIdentities: [],
  }
}

function match(
  input: MusicBrainzIdPassIdentity,
  target: string,
  entityType: 'recording' | 'artist' = 'recording',
): MusicBrainzIdPassMatch {
  return {
    entityType,
    mbid: target,
    method: input.service === 'musicbrainz' ? 'mbid' : 'isrc',
    ended: null,
    input,
    target: { entityType, mbid: target },
  }
}

/** The entity's own MBID as its only candidate. */
function resolution(
  item: MusicBrainzIdPassItem,
  matches: MusicBrainzIdPassMatch[],
): MusicBrainzIdPassResolution {
  return {
    kind: item.kind,
    id: item.id,
    matches,
    candidates: [...new Set(matches.map((found) => found.target.mbid))].map(
      (target) => ({
        service: 'musicbrainz',
        kind: item.kind === 'artist' ? 'artist' : 'recording',
        value: target,
        source: {
          entityType: item.kind === 'artist' ? 'artist' : 'recording',
          mbid: target,
        },
        linkType: null,
        ended: false,
        release: null,
        target,
      }),
    ),
  }
}

const facts = (
  name: string,
  length: number | null,
  comment = '',
): MusicBrainzIdPassRecordingFacts => ({ name, comment, length })

function context(
  sources: MusicBrainzIdPassHeldMbidSource[],
  recordings: [string, MusicBrainzIdPassRecordingFacts][] = [],
  value = held,
): MusicBrainzIdPassHeldMbidContext {
  return {
    held: new Map([[value, new Set(sources)]]),
    durationSec: 200,
    recordings: new Map(recordings),
  }
}

/** A track whose ISRC reaches `reached` and whose held MBID reaches `held`. */
function decideTrack(
  reached: string[],
  heldMbid?: MusicBrainzIdPassHeldMbidContext,
) {
  const item = track([isrc, heldRecording])
  return decideMusicBrainzIdPass(
    item,
    resolution(item, [
      ...reached.map((target) => match(isrc, target)),
      match(heldRecording, held),
    ]),
    { nameFallback: false, ...(heldMbid ? { heldMbid } : {}) },
  )
}

describe('held-MBID rule', () => {
  it('leaves decisions unchanged without the flag', () => {
    const decision = decideTrack([held, duplicate])
    expect(decision.unresolved).toBe('ambiguous-id')
    expect(decision).not.toHaveProperty('heldMbid')
  })

  it('narrows to a Sonovault recording among the ISRC recordings, even a marked version', () => {
    const decision = decideTrack(
      [held, marked],
      context(
        ['sonovault', 'lastfm-scrobble'],
        [
          [held, facts('Night Kite', 200000)],
          [marked, facts('Night Kite', 200000, 'clean')],
        ],
      ),
    )
    expect(decision).toMatchObject({
      basis: 'id',
      unresolved: null,
      identity: { target: { mbid: held }, input: heldRecording },
      heldMbid: { outcome: 'identified', source: 'sonovault' },
    })
    expect(decision.evidence.map((candidate) => candidate.value)).toEqual([
      held,
    ])
  })

  it('narrows to a Last.fm recording among unmarked duplicates and candidates that do not fit', () => {
    const decision = decideTrack(
      [held, duplicate, unfitting],
      context(
        ['lastfm-scrobble'],
        [
          [held, facts('Night Kite', 200000)],
          [duplicate, facts('Night Kite', 203000)],
          [unfitting, facts('Night Kite (Live)', 400000, 'live')],
        ],
      ),
    )
    expect(decision).toMatchObject({
      basis: 'id',
      identity: { target: { mbid: held } },
      heldMbid: { outcome: 'identified', source: 'lastfm-scrobble' },
    })
  })

  it('refuses a Last.fm recording when another fitting recording is marked differently', () => {
    for (const other of [
      facts('Night Kite', 199000, 'explicit'),
      facts('Night Kite (Remastered)', 200000),
    ]) {
      const decision = decideTrack(
        [held, marked],
        context(
          ['lastfm-reference'],
          [
            [held, facts('Night Kite', 200000)],
            [marked, other],
          ],
        ),
      )
      expect(decision).toMatchObject({
        basis: null,
        unresolved: 'ambiguous-id',
        heldMbid: {
          outcome: 'refused',
          source: 'lastfm-reference',
          reason: 'held-mbid-version-unclear',
        },
      })
    }
  })

  it('never identifies with a held MBID the other IDs do not reach', () => {
    const decision = decideTrack([duplicate], context(['sonovault']))
    expect(decision).toMatchObject({
      basis: null,
      unresolved: 'ids-disagree',
      heldMbid: {
        outcome: 'refused',
        source: 'sonovault',
        reason: 'held-mbid-contradicted',
      },
    })
  })

  it('refuses when the MBIDs the item holds lead to different recordings', () => {
    const other: MusicBrainzIdPassIdentity = {
      service: 'musicbrainz',
      kind: 'recording',
      value: elsewhere,
    }
    const item = track([isrc, heldRecording, other])
    const decision = decideMusicBrainzIdPass(
      item,
      resolution(item, [
        match(isrc, held),
        match(isrc, elsewhere),
        match(heldRecording, held),
        match(other, elsewhere),
      ]),
      { nameFallback: false, heldMbid: context(['sonovault']) },
    )
    expect(decision).toMatchObject({
      basis: null,
      heldMbid: { outcome: 'refused', reason: 'held-mbids-disagree' },
    })
  })

  it('ignores an item whose held MBID comes from no rule source', () => {
    const decision = decideTrack(
      [held, duplicate],
      context(['sonovault'], [], elsewhere),
    )
    expect(decision.unresolved).toBe('ambiguous-id')
    expect(decision).not.toHaveProperty('heldMbid')
  })

  it('narrows an artist to its Last.fm MBID among the artists its Spotify ID reaches', () => {
    const lastfm: MusicBrainzIdPassIdentity = {
      service: 'musicbrainz',
      kind: 'artist',
      value: held,
    }
    const item: MusicBrainzIdPassItem = {
      kind: 'artist',
      id: 'artist-1',
      inLibrary: true,
      title: null,
      artist: 'Juno Halde',
      identities: [spotifyArtist, lastfm].map((identity) => ({
        ...identity,
        origin: 'library',
      })),
      trackCount: null,
      trackIdentities: [],
    }
    const decide = (reached: string[]) =>
      decideMusicBrainzIdPass(
        item,
        resolution(item, [
          ...reached.map((target) => match(spotifyArtist, target, 'artist')),
          match(lastfm, held, 'artist'),
        ]),
        { nameFallback: false, heldMbid: context(['lastfm-artist']) },
      )
    expect(decide([duplicate, held])).toMatchObject({
      basis: 'id',
      identity: { target: { entityType: 'artist', mbid: held } },
      heldMbid: { outcome: 'identified', source: 'lastfm-artist' },
    })
    expect(decide([duplicate])).toMatchObject({
      basis: null,
      heldMbid: { outcome: 'refused', reason: 'held-mbid-contradicted' },
    })
  })
})
