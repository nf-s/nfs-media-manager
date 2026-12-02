import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type MusicBrainzIdPassItem,
  type MusicBrainzIdPassResolution,
} from '@repo/schemas/musicbrainz-id-pass'
import { env } from '@/env'
import { resolveMusicBrainzIdPass } from '@/services/musicbrainz-id-pass/resolve'
import { decideMusicBrainzIdPass } from '@/services/musicbrainz-id-pass/selection'
import {
  createMusicBrainzLocalFixture,
  fixtureExternalIds as ids,
  fixtureMbids as mbids,
  type MusicBrainzLocalFixture,
} from './fixtures/musicbrainz-local'

/** Invented rows of this test: row IDs 100–199. */
function mbid(prefix: string, n: number) {
  return `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`
}

const own = {
  artist: mbid('a1', 100),
  saltglass: mbid('b1', 100),
  copperWeather: mbid('b1', 101),
  otherCopperWeather: mbid('b1', 102),
  saltglassDigital: mbid('b2', 100),
  saltglassBootleg: mbid('b2', 101),
  spotifyAlbum: '5555555555555555555555',
  undertowIsrc: 'XXZZZ2600100',
  barcode: '5012345678900',
}

const extraSql = `
  insert into musicbrainz.area (id, gid, name) values
    (100, '${mbid('e4', 100)}', '[Worldwide]');
  insert into musicbrainz.iso_3166_1 (area, code) values (100, 'XW');
  insert into musicbrainz.release_status (id, name) values (100, 'Bootleg');
  insert into musicbrainz.artist (id, gid, name, sort_name, type) values
    (100, '${own.artist}', 'Velmont Arcade', 'Arcade, Velmont', 1);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (100, 'Velmont Arcade', 1, '${mbid('a2', 100)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values
    (100, 0, 100, 'Velmont Arcade', '');
  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (100, '${own.saltglass}', 'Saltglass Rooms', 100, 1),
    (101, '${own.copperWeather}', 'Copper Weather', 100, 1),
    (102, '${own.otherCopperWeather}', 'Copper Weather', 100, 1);
  insert into musicbrainz.release
    (id, gid, name, artist_credit, release_group, status, barcode) values
    (100, '${own.saltglassDigital}', 'Saltglass Rooms', 100, 100, 1, '${own.barcode}'),
    (101, '${own.saltglassBootleg}', 'Saltglass Rooms', 100, 100, 100, null);
  insert into musicbrainz.release_country
    (release, country, date_year, date_month, date_day) values
    (100, 100, 2019, 5, 2), (100, 1, 2019, 4, null);
  insert into musicbrainz.medium (id, release, position, format, track_count, gid) values
    (100, 100, 1, 2, 3, '${mbid('c3', 100)}'),
    (101, 100, 2, 1, 2, '${mbid('c3', 101)}'),
    (102, 101, 1, 1, 5, '${mbid('c3', 102)}');
  insert into musicbrainz.isrc (id, recording, isrc) values
    (100, 2, '${own.undertowIsrc}');
  insert into musicbrainz.url (id, gid, url) values
    (100, '${mbid('e1', 100)}', 'https://open.spotify.com/album/${own.spotifyAlbum}');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (100, 1, 0, false);
  insert into musicbrainz.l_release_url (id, link, entity0, entity1) values
    (100, 100, 100, 100);
`

let fixture: MusicBrainzLocalFixture | undefined

function database() {
  if (!fixture) throw new Error('The fixture database was not created')
  return fixture.pool
}

beforeAll(async () => {
  fixture = await createMusicBrainzLocalFixture(
    {
      host: env.DATABASE_HOST,
      port: env.DATABASE_PORT,
      user: env.DATABASE_USER,
      password: env.DATABASE_PASSWORD,
      database: env.DATABASE_NAME,
    },
    { extraSql },
  )
})
afterAll(async () => {
  await fixture?.end()
})

function album(
  id: string,
  fields: Partial<MusicBrainzIdPassItem> = {},
): MusicBrainzIdPassItem {
  return {
    kind: 'album',
    id,
    inLibrary: true,
    title: null,
    artist: null,
    identities: [],
    trackCount: null,
    trackIdentities: [],
    ...fields,
  }
}

const groupMbid = (
  value: string,
): MusicBrainzIdPassItem['identities'][number] => ({
  service: 'musicbrainz',
  kind: 'release-group',
  value,
  origin: 'library',
})

/**
 * Resolves on one session, counting the statements it sends, then reads which
 * of its temporary tables are left on that session.
 */
async function resolve(
  items: MusicBrainzIdPassItem[],
  failOn?: (statement: string) => boolean,
) {
  const session = await database().connect()
  const statements: string[] = []
  try {
    const resolved = await resolveMusicBrainzIdPass(
      {
        query: async (text, values) => {
          statements.push(text)
          if (failOn?.(text)) throw new Error('Invented failure')
          return session.query(text, values)
        },
      },
      items,
    ).then(
      (resolutions) => ({ resolutions, error: null }),
      (error: unknown) => ({ resolutions: [], error }),
    )
    const left = await session.query(
      `select count(*)::integer as left
        from pg_class where relpersistence = 't'
          and relname like 'musicbrainz_id_pass_%'`,
    )
    return { ...resolved, statements, left: left.rows }
  } finally {
    session.release()
  }
}

function candidatesOf(
  resolution: MusicBrainzIdPassResolution | undefined,
  service: string,
  kind: string,
) {
  return (resolution?.candidates ?? []).filter(
    (candidate) => candidate.service === service && candidate.kind === kind,
  )
}

describe('resolveMusicBrainzIdPass', () => {
  it('returns IDs found on one release with that release as source', async () => {
    const item = album('saltglass', {
      identities: [groupMbid(own.saltglass)],
    })
    const { resolutions } = await resolve([item])
    const [resolution] = resolutions
    expect(resolution?.matches).toEqual([
      {
        entityType: 'release-group',
        mbid: own.saltglass,
        method: 'mbid',
        ended: null,
        input: {
          service: 'musicbrainz',
          kind: 'release-group',
          value: own.saltglass,
        },
        target: { entityType: 'release-group', mbid: own.saltglass },
      },
    ])
    const digital = {
      mbid: own.saltglassDigital,
      rowId: 100,
      status: 'Official',
      formats: ['CD', 'Digital Media'],
      trackCount: 5,
      firstDate: '2019-04',
      countries: ['XA', 'XW'],
      barcode: own.barcode,
      sharedTrackIdentities: 0,
    }
    expect(candidatesOf(resolution, 'spotify', 'album')).toEqual([
      {
        service: 'spotify',
        kind: 'album',
        value: own.spotifyAlbum,
        source: { entityType: 'release', mbid: own.saltglassDigital },
        linkType: 'streaming',
        ended: false,
        release: digital,
        target: own.saltglass,
      },
    ])
    expect(candidatesOf(resolution, 'musicbrainz', 'release')).toEqual([
      {
        service: 'musicbrainz',
        kind: 'release',
        value: own.saltglassDigital,
        source: { entityType: 'release', mbid: own.saltglassDigital },
        linkType: null,
        ended: false,
        release: digital,
        target: own.saltglass,
      },
      {
        service: 'musicbrainz',
        kind: 'release',
        value: own.saltglassBootleg,
        source: { entityType: 'release', mbid: own.saltglassBootleg },
        linkType: null,
        ended: false,
        release: {
          mbid: own.saltglassBootleg,
          rowId: 101,
          status: 'Bootleg',
          formats: ['CD'],
          trackCount: 5,
          firstDate: null,
          countries: [],
          barcode: null,
          sharedTrackIdentities: 0,
        },
        target: own.saltglass,
      },
    ])
    expect(candidatesOf(resolution, 'barcode', 'barcode')).toMatchObject([
      { value: own.barcode, source: { mbid: own.saltglassDigital } },
    ])
    expect(candidatesOf(resolution, 'musicbrainz', 'release-group')).toEqual([
      {
        service: 'musicbrainz',
        kind: 'release-group',
        value: own.saltglass,
        source: { entityType: 'release-group', mbid: own.saltglass },
        linkType: null,
        ended: false,
        release: null,
        target: own.saltglass,
      },
    ])
    if (!resolution) throw new Error('No resolution')
    const decision = decideMusicBrainzIdPass(item, resolution, {
      nameFallback: false,
    })
    expect(decision).toMatchObject({ basis: 'id', unresolved: null })
    expect(decision.evidence).toHaveLength(5)
    expect(decision.selections).toMatchObject([
      { service: 'musicbrainz', kind: 'release-group', state: 'confirmed' },
      {
        service: 'spotify',
        kind: 'album',
        state: 'new',
        value: own.spotifyAlbum,
        decidedBy: 'only',
        candidate: {
          source: { entityType: 'release', mbid: own.saltglassDigital },
        },
      },
    ])
  })

  it('returns each release’s own album ID with its release facts and shared track identities', async () => {
    const item = album('glass-harbour', {
      identities: [groupMbid(mbids.releaseGroup.glassHarbour)],
      trackCount: 2,
      trackIdentities: [
        { service: 'isrc', kind: 'isrc', value: ids.isrc },
        { service: 'isrc', kind: 'isrc', value: own.undertowIsrc },
        { service: 'spotify', kind: 'track', value: ids.spotifyTrack },
        { service: 'isrc', kind: 'isrc', value: 'XXZZZ2699999' },
      ],
    })
    const { resolutions } = await resolve([item])
    const [resolution] = resolutions
    expect(candidatesOf(resolution, 'spotify', 'album')).toEqual([
      {
        service: 'spotify',
        kind: 'album',
        value: ids.spotifyCdAlbum,
        source: { entityType: 'release', mbid: mbids.release.glassHarbourCd },
        linkType: 'streaming',
        ended: false,
        release: {
          mbid: mbids.release.glassHarbourCd,
          rowId: 1,
          status: 'Official',
          formats: ['CD'],
          trackCount: 2,
          firstDate: '2026-03-14',
          countries: ['XA'],
          barcode: ids.barcode,
          sharedTrackIdentities: 3,
        },
        target: mbids.releaseGroup.glassHarbour,
      },
      {
        service: 'spotify',
        kind: 'album',
        value: ids.spotifyDigitalAlbum,
        source: {
          entityType: 'release',
          mbid: mbids.release.glassHarbourDigital,
        },
        linkType: 'streaming',
        ended: false,
        release: {
          mbid: mbids.release.glassHarbourDigital,
          rowId: 2,
          status: 'Official',
          formats: ['Digital Media'],
          trackCount: 1,
          firstDate: '2026',
          countries: [],
          barcode: null,
          sharedTrackIdentities: 2,
        },
        target: mbids.releaseGroup.glassHarbour,
      },
    ])
    expect(candidatesOf(resolution, 'deezer', 'album')).toMatchObject([
      { value: ids.deezerAlbum, ended: true, linkType: 'free streaming' },
    ])
    expect(candidatesOf(resolution, 'discogs', 'master')).toMatchObject([
      {
        value: ids.discogsMaster,
        source: {
          entityType: 'release-group',
          mbid: mbids.releaseGroup.glassHarbour,
        },
        release: null,
      },
    ])
    // The empty barcode of the digital release is not a candidate.
    expect(candidatesOf(resolution, 'barcode', 'barcode')).toMatchObject([
      { value: ids.barcode },
    ])
    if (!resolution) throw new Error('No resolution')
    const spotify = decideMusicBrainzIdPass(item, resolution, {
      nameFallback: false,
    }).selections.find((selection) => selection.service === 'spotify')
    expect(spotify).toMatchObject({
      value: ids.spotifyCdAlbum,
      decidedBy: 'edition',
      candidateValues: [ids.spotifyCdAlbum, ids.spotifyDigitalAlbum],
    })
  })

  it('resolves redirects, folded names, ambiguous names, ISRCs and artist IDs in one batch', async () => {
    const items: MusicBrainzIdPassItem[] = [
      album('redirected', {
        identities: [groupMbid(mbids.redirect.releaseGroup)],
      }),
      album('folded', { artist: 'Fjord Aesthetik', title: 'Glass Harbour' }),
      album('ambiguous', { artist: 'Velmont Arcade', title: 'Copper Weather' }),
      {
        kind: 'track',
        id: 'track',
        inLibrary: true,
        title: 'Harbour Lights',
        artist: 'Fjørd Æsthetik',
        identities: [
          { service: 'isrc', kind: 'isrc', value: ids.isrc, origin: 'library' },
        ],
        trackCount: null,
        trackIdentities: [],
      },
      {
        kind: 'artist',
        id: 'artist',
        inLibrary: true,
        title: null,
        artist: 'Fjørd Æsthetik',
        identities: [
          {
            service: 'spotify',
            kind: 'artist',
            value: ids.spotifyArtist,
            origin: 'library',
          },
        ],
        trackCount: null,
        trackIdentities: [],
      },
    ]
    const { resolutions } = await resolve(items)
    expect(resolutions.map((found) => found.id)).toEqual(
      items.map((item) => item.id),
    )
    const decisions = items.map((item, index) => {
      const resolution = resolutions[index]
      if (!resolution) throw new Error(`No resolution for ${item.id}`)
      return decideMusicBrainzIdPass(item, resolution, { nameFallback: false })
    })
    const [redirected, folded, ambiguous, track, artist] = decisions

    expect(resolutions[0]?.matches).toMatchObject([
      {
        method: 'mbid-redirect',
        target: {
          entityType: 'release-group',
          mbid: mbids.releaseGroup.glassHarbour,
        },
      },
    ])
    expect(redirected).toMatchObject({ basis: 'id' })
    expect(
      redirected?.selections.find(
        (selection) => selection.service === 'musicbrainz',
      ),
    ).toMatchObject({
      service: 'musicbrainz',
      kind: 'release-group',
      state: 'confirmed',
      value: mbids.releaseGroup.glassHarbour,
    })

    expect(folded).toMatchObject({
      basis: 'name',
      identity: {
        method: 'name',
        input: null,
        target: { mbid: mbids.releaseGroup.glassHarbour },
      },
    })
    expect(folded?.selections.map((selection) => selection.service)).toEqual([
      'deezer',
      'discogs',
      'musicbrainz',
      'spotify',
    ])

    expect(
      new Set(resolutions[2]?.matches.map((found) => found.target.mbid)),
    ).toEqual(new Set([own.copperWeather, own.otherCopperWeather]))
    expect(ambiguous).toMatchObject({
      unresolved: 'ambiguous-name',
      evidence: [],
    })

    expect(resolutions[3]?.matches).toMatchObject([
      {
        entityType: 'recording',
        method: 'isrc',
        input: { service: 'isrc', kind: 'isrc', value: ids.isrc },
        target: {
          entityType: 'recording',
          mbid: mbids.recording.harbourLights,
        },
      },
    ])
    expect(track).toMatchObject({ basis: 'id' })
    expect(track?.selections).toMatchObject([
      {
        service: 'isrc',
        kind: 'isrc',
        state: 'confirmed',
        value: ids.isrc,
        decidedBy: 'library',
        candidateValues: [ids.isrc, ids.secondIsrc],
      },
      {
        service: 'musicbrainz',
        kind: 'recording',
        value: mbids.recording.harbourLights,
        decidedBy: 'only',
      },
      {
        service: 'spotify',
        kind: 'track',
        state: 'new',
        value: ids.spotifyTrack,
        decidedBy: 'only',
        candidate: {
          linkType: 'streaming',
          source: {
            entityType: 'recording',
            mbid: mbids.recording.harbourLights,
          },
        },
      },
    ])

    expect(resolutions[4]?.matches).toMatchObject([
      {
        entityType: 'artist',
        mbid: mbids.artist.fjord,
        method: 'external-id',
      },
    ])
    expect(artist).toMatchObject({ basis: 'id' })
    expect(artist?.selections).toMatchObject([
      {
        service: 'musicbrainz',
        kind: 'artist',
        state: 'new',
        value: mbids.artist.fjord,
      },
      {
        service: 'spotify',
        kind: 'artist',
        state: 'confirmed',
        value: ids.spotifyArtist,
      },
    ])
  })

  it('matches names only for items that no ID identified', async () => {
    const named = { artist: 'Strassenlicht', title: 'Paper Lanterns' }
    const items = [
      album('unknown-id', {
        ...named,
        identities: [groupMbid(mbid('ff', 1))],
      }),
      album('known-id', { ...named, identities: [groupMbid(own.saltglass)] }),
    ]
    const { resolutions } = await resolve(items)
    const [unknown, known] = resolutions
    expect(unknown?.matches).toMatchObject([
      {
        method: 'name',
        input: null,
        target: { mbid: mbids.releaseGroup.paperLanterns },
      },
    ])
    expect(known?.matches).toMatchObject([
      { method: 'mbid', target: { mbid: own.saltglass } },
    ])
    const [first, second] = items
    if (!first || !second || !unknown || !known) {
      throw new Error('Missing items')
    }
    expect(
      decideMusicBrainzIdPass(first, unknown, { nameFallback: false }),
    ).toMatchObject({ unresolved: 'name-not-accepted' })
    expect(
      decideMusicBrainzIdPass(first, unknown, { nameFallback: true }),
    ).toMatchObject({
      basis: 'name-fallback',
      identity: { target: { mbid: mbids.releaseGroup.paperLanterns } },
    })
    expect(
      decideMusicBrainzIdPass(second, known, { nameFallback: true }),
    ).toMatchObject({ basis: 'id' })
  })

  it('sends the same statements for 2,000 items as for one, and drops its tables', async () => {
    const one = await resolve([
      album('one', {
        identities: [groupMbid(own.saltglass)],
        trackIdentities: [{ service: 'isrc', kind: 'isrc', value: ids.isrc }],
      }),
    ])
    const kinds = [
      (n: number) =>
        album(`cd-${String(n)}`, {
          identities: [
            {
              service: 'spotify',
              kind: 'album',
              value: ids.spotifyCdAlbum,
              origin: 'library',
            },
          ],
          trackCount: 2,
          trackIdentities: [
            { service: 'isrc', kind: 'isrc', value: ids.isrc },
            { service: 'isrc', kind: 'isrc', value: own.undertowIsrc },
          ],
        }),
      (n: number) =>
        album(`named-${String(n)}`, {
          artist: 'Strassenlicht',
          title: 'Paper Lanterns',
        }),
      (n: number) =>
        album(`unknown-${String(n)}`, {
          artist: 'Nobody Invented',
          title: `Nothing ${String(n)}`,
          identities: [groupMbid(mbid('ff', n))],
        }),
      (n: number) =>
        album(`saltglass-${String(n)}`, {
          identities: [groupMbid(own.saltglass)],
        }),
    ]
    const items = Array.from({ length: 2000 }, (_, n) => {
      const make = kinds[n % kinds.length]
      if (!make) throw new Error('No item kind')
      return make(n)
    })
    const many = await resolve(items)
    expect(many.statements).toHaveLength(one.statements.length)
    expect(many.statements).toHaveLength(19)
    expect(many.left).toEqual([{ left: 0 }])
    expect(many.resolutions).toHaveLength(2000)
    const decisions = items.map((item, index) => {
      const resolution = many.resolutions[index]
      if (!resolution) throw new Error(`No resolution for ${item.id}`)
      return decideMusicBrainzIdPass(item, resolution, { nameFallback: false })
    })
    expect(
      decisions.slice(0, 4).map((decision) => ({
        id: decision.id,
        basis: decision.basis,
        unresolved: decision.unresolved,
      })),
    ).toEqual([
      { id: 'cd-0', basis: 'id', unresolved: null },
      { id: 'named-1', basis: 'name', unresolved: null },
      { id: 'unknown-2', basis: null, unresolved: 'no-match' },
      { id: 'saltglass-3', basis: 'id', unresolved: null },
    ])
    const outcomes = new Map<string, number>()
    for (const decision of decisions) {
      const outcome = decision.basis ?? decision.unresolved ?? 'none'
      outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1)
    }
    expect(Object.fromEntries(outcomes)).toEqual({
      id: 1000,
      name: 500,
      'no-match': 500,
    })
    const cd = many.resolutions[0]
    expect(
      candidatesOf(cd, 'spotify', 'album').map((candidate) => [
        candidate.value,
        candidate.release?.sharedTrackIdentities,
      ]),
    ).toEqual([
      [ids.spotifyCdAlbum, 2],
      [ids.spotifyDigitalAlbum, 1],
    ])
  })

  it('drops its tables when a statement fails', async () => {
    const failed = await resolve(
      [album('failing', { identities: [groupMbid(own.saltglass)] })],
      (statement) => statement.startsWith('with release_facts'),
    )
    expect(failed.error).toEqual(new Error('Invented failure'))
    expect(failed.statements.at(-1)).toMatch(/^drop table if exists/)
    expect(failed.left).toEqual([{ left: 0 }])
  })
})
