import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { env } from '@/env'
import { createProviderResponseRecorder } from '@/lib/provider-response-history'
import { SpotifySavedPageSchema } from '@/lib/spotify-api'
import { spotifyAlbumFixture } from '@/plugins/builtin/__tests__/fixtures/spotify'
import * as schema from '@/schemas/db'
import {
  commitQueuedAlbumImportRow,
  prepareAlbumCsv,
  prepareAlbumCandidates,
} from '@/services/album-imports'
import { observeSpotifySavedAlbumPage } from '@/services/album-import-observations'
import {
  observeCatalogMedia,
  type CatalogMedia,
} from '@/services/catalog-discoveries'
import type { MusicBrainzCoreScope } from '@repo/schemas/musicbrainz-core'
import { backfillMusicCatalog } from '@/services/music-catalog-backfill'
import { linkScrobblesToAlbums } from '@/services/lastfm-album-links'
import { getAlbumDetail } from '@/services/media'
import {
  backfillPublicMusicResponses,
  backfillMusicAlbumSnapshots,
} from '@/services/music-provider-backfill'
import { saveProviderResponseCapture } from '@/services/provider-response-history'
import { observeSpotifyArtistAlbumPage } from '@/services/spotify-artist-album-discoveries'
import { normalizeSpotifyAlbum } from '@/lib/spotify-api'
import * as catalogue from '@/services/album-catalogue'
import { backfillCorePage } from '@/services/musicbrainz-core-backfill'
import {
  dismissCoreMatch,
  readMusicBrainzCoreStates,
} from '@/services/musicbrainz-core-state'
import type { JsonValue } from '@repo/media-plugin-sdk'

const database = `music_discoveries_${randomUUID().replaceAll('-', '')}`

it('refreshes an automatic match only for a verified same-scope redirect and keeps rejected album aliases excluded', async () => {
  const { matchCoreIdentity } =
    await import('@/services/musicbrainz-core-match')
  const { persistAutomaticCoreMatch, persistManualCoreMatch } =
    await import('@/services/musicbrainz-core-state')
  const { resolveCoreDiscoveries } =
    await import('@/services/catalog-core-discoveries')
  const title = 'Core Redirect Fixture'
  const artist = 'Core Redirect Credit'
  const oldId = randomUUID()
  const canonicalId = randomUUID()
  const artistId = randomUUID()
  const target = {
    kind: 'track',
    id: 'core-refresh-redirect',
  } satisfies MusicBrainzCoreScope
  const manual = {
    kind: 'track',
    id: 'core-refresh-manual',
  } satisfies MusicBrainzCoreScope
  const negative = {
    kind: 'album',
    id: 'core-rejected-redirect-album',
  } satisfies MusicBrainzCoreScope
  await fixture.insert(schema.artist).values({ id: artistId, name: artist })
  await fixture.insert(schema.mediaItem).values(
    [target, manual, negative].map(({ id, kind }) => ({
      id,
      slug: id,
      title,
      mediaType: kind,
    })),
  )
  await fixture
    .insert(schema.libraryTrack)
    .values([target, manual].map(({ id }) => ({ mediaItemId: id })))
  await fixture.insert(schema.album).values({ mediaItemId: negative.id })
  await fixture.insert(schema.mediaCredit).values(
    [target, manual, negative].map(({ id }) => ({
      mediaItemId: id,
      artistId,
      role: 'artist',
    })),
  )
  const recording = (id: string) => ({
    id,
    kind: 'recording',
    name: title,
    aliases: [],
    artists: [artist],
    durationMs: null,
    services: [],
    isrcs: [],
  })
  const group = (id: string) => ({
    kind: 'group',
    group: {
      id,
      title,
      'artist-credit': [{ artist: { id: artistId, name: artist } }],
    },
  })
  const getMatch = (kind: 'track' | 'album', redirected: boolean) => {
    const id = redirected ? canonicalId : oldId
    const value = kind === 'track' ? recording(id) : group(id)
    const keyType = kind === 'track' ? 'recording' : 'group'
    return matchCoreIdentity(
      {
        kind,
        title,
        artists: [artist],
        references: [
          {
            externalId: oldId,
            referenceType: kind === 'track' ? 'recording' : 'release-group',
            isPrimary: true,
            metadata: { sourceProvider: 'musicbrainz' },
          },
        ],
      },
      async (key) =>
        [oldId, id].some((mbid) => key === `${keyType}:${mbid}`)
          ? {
              value,
              snapshotDate: '2026-01-01',
              revision: redirected ? 'after-redirect' : 'before-redirect',
            }
          : null,
    )
  }
  const [oldTrack, nextTrack, oldAlbum, nextAlbum] = await Promise.all([
    getMatch('track', false),
    getMatch('track', true),
    getMatch('album', false),
    getMatch('album', true),
  ])
  if (!oldTrack || !nextTrack || !oldAlbum || !nextAlbum)
    throw new Error('Missing typed redirect fixture.')
  expect(
    await fixture.transaction((tx) =>
      persistAutomaticCoreMatch(tx, target, oldTrack),
    ),
  ).toBe(true)
  expect(
    await fixture.transaction((tx) =>
      persistManualCoreMatch(tx, manual, oldTrack),
    ),
  ).toBe(true)
  expect(
    await fixture.transaction((tx) =>
      persistAutomaticCoreMatch(tx, negative, oldAlbum),
    ),
  ).toBe(true)
  expect(
    await fixture.transaction((tx) =>
      persistAutomaticCoreMatch(tx, target, {
        ...nextTrack,
        redirects: [
          { referenceType: 'artist', externalId: oldId, canonicalId },
        ],
      }),
    ),
  ).toBe(false)
  expect(
    await fixture.transaction((tx) =>
      persistAutomaticCoreMatch(tx, manual, nextTrack),
    ),
  ).toBe(false)
  expect(
    await fixture.transaction((tx) =>
      persistAutomaticCoreMatch(tx, target, nextTrack),
    ),
  ).toBe(true)
  expect(
    (
      await readMusicBrainzCoreStates(fixture, { mediaItemIds: [target.id] })
    ).media.get(target.id),
  ).toMatchObject({
    status: 'automatic',
    evidence: {
      revision: 'after-redirect',
      identities: [{ externalId: canonicalId }],
    },
  })

  await fixture.insert(schema.providerReference).values({
    id: randomUUID(),
    mediaItemId: negative.id,
    provider: 'musicbrainz',
    referenceType: 'release-group',
    externalId: oldId,
  })
  await fixture.insert(schema.mediaOverride).values({
    id: randomUUID(),
    mediaItemId: negative.id,
    field: 'albumMatchRejection',
    value: {
      provider: 'musicbrainz',
      sourceProvider: 'musicbrainz',
      snapshotId: 'fixture-excluded',
      referenceType: 'release-group',
      identifier: oldId,
    },
  })
  expect(
    await fixture.transaction((tx) =>
      persistAutomaticCoreMatch(tx, negative, nextAlbum),
    ),
  ).toBe(false)
  const mock = vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation(
      () => async (keys) =>
        new Map(
          keys.flatMap((key) =>
            [oldId, canonicalId].some((id) => key === `group:${id}`)
              ? [
                  [
                    key,
                    {
                      revision: 'after-redirect',
                      snapshotDate: '2026-01-01',
                      value: group(canonicalId),
                    },
                  ],
                ]
              : [],
          ),
        ),
    )
  try {
    const candidate: CatalogMedia = {
      kind: 'album',
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: oldId,
      title,
      credits: [{ name: artist }],
    }
    expect(
      await fixture.transaction(async (tx) =>
        (await resolveCoreDiscoveries(tx, [candidate])).get(candidate),
      ),
    ).toBeUndefined()
    expect(
      await backfillCorePage({
        kind: 'album',
        after: 'core-rejected-redirect-albu',
        limit: 1,
        apply: true,
      }),
    ).toMatchObject({ inspected: 1, matched: 0, next: negative.id })
  } finally {
    mock.mockRestore()
  }
})

it('backfills verified stored Sonovault track aliases and only a confirmed release barcode', async () => {
  const { resolveCoreDiscoveries } =
    await import('@/services/catalog-core-discoveries')
  const title = 'Synthetic Stored Evidence'
  const artist = 'Synthetic Stored Credit'
  const artistId = randomUUID()
  const spotify = ['3000000000000000000001', '3000000000000000000002']
  const tidal = ['540001', '540002']
  const recordings = [randomUUID(), randomUUID()]
  const group = randomUUID()
  const edition = randomUUID()
  const upc = '123456789012'
  const rows = new Map<string, JsonValue>()
  for (const [index, recording] of recordings.entries()) {
    const services = [
      { provider: 'spotify', id: spotify[index] ?? '' },
      { provider: 'tidal', id: tidal[index] ?? '' },
    ]
    for (const { provider, id } of services)
      rows.set(`${provider}-track:${id}`, {
        kind: 'identities',
        ids: [recording],
        truncated: false,
      })
    rows.set(`recording:${recording}`, {
      kind: 'recording',
      id: recording,
      name: title,
      aliases: [],
      artists: [artist],
      durationMs: null,
      services,
      isrcs: [],
    })
  }
  const credit = [{ artist: { id: artistId, name: artist } }]
  rows.set('barcode:00' + upc, {
    kind: 'candidates',
    groupIds: [group],
    editionIds: [edition],
    truncated: false,
  })
  rows.set(`group:${group}`, {
    kind: 'group',
    group: { id: group, title, 'artist-credit': credit },
  })
  rows.set(`edition:${edition}`, {
    kind: 'edition',
    groupId: group,
    edition: { id: edition, title, 'artist-credit': credit, barcode: upc },
  })
  const mock = vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation(
      () => async (keys) =>
        new Map(
          keys.flatMap((key) => {
            const value = rows.get(key)
            return value === undefined
              ? []
              : [
                  [
                    key,
                    {
                      revision: 'stored-cross-references',
                      snapshotDate: '2026-01-01',
                      value,
                    },
                  ],
                ]
          }),
        ),
    )
  const tracks = ['1-spotify', '2-tidal', '3-unverified', '4-conflicting'].map(
    (tail) => `sono-stored-track-${tail}`,
  )
  const albums = ['1-confirmed', '2-different-receipt'].map(
    (tail) => `sono-stored-album-${tail}`,
  )
  const addReference = (
    mediaItemId: string,
    referenceType: string,
    externalId: string,
    metadata: Record<string, JsonValue>,
  ) =>
    fixture.insert(schema.providerReference).values({
      id: randomUUID(),
      mediaItemId,
      provider: 'sonovault',
      referenceType,
      externalId,
      isPrimary: referenceType === 'sonovault-release',
      metadata,
    })
  try {
    await fixture.insert(schema.artist).values({ id: artistId, name: artist })
    await fixture.insert(schema.mediaItem).values([
      ...tracks.map((id): typeof schema.mediaItem.$inferInsert => ({
        id,
        slug: id,
        title,
        mediaType: 'track',
      })),
      ...albums.map((id): typeof schema.mediaItem.$inferInsert => ({
        id,
        slug: id,
        title,
        mediaType: 'album',
      })),
    ])
    await fixture
      .insert(schema.libraryTrack)
      .values(tracks.map((mediaItemId) => ({ mediaItemId })))
    await fixture
      .insert(schema.album)
      .values(albums.map((mediaItemId) => ({ mediaItemId })))
    await fixture.insert(schema.mediaCredit).values(
      [...tracks, ...albums].map((mediaItemId) => ({
        mediaItemId,
        artistId,
        role: 'artist',
      })),
    )
    const [spotifyTrack, tidalTrack, unverified, conflicting] = tracks
    if (!spotifyTrack || !tidalTrack || !unverified || !conflicting)
      throw new Error('Missing fixture tracks.')
    await addReference(spotifyTrack, 'spotify-track', spotify[0] ?? '', {
      verified: true,
    })
    await addReference(tidalTrack, 'tidal-track', tidal[1] ?? '', {
      verified: true,
    })
    await addReference(unverified, 'spotify-track', spotify[1] ?? '', {
      verified: false,
    })
    const candidate: CatalogMedia = {
      kind: 'track',
      provider: 'tidal',
      referenceType: 'track',
      externalId: tidal[0],
      title,
      credits: [{ name: artist }],
    }
    expect(
      await fixture.transaction(
        async (tx) =>
          (await resolveCoreDiscoveries(tx, [candidate])).get(candidate)?.id,
      ),
    ).toBe(spotifyTrack)
    const second = { ...candidate, provider: 'spotify', externalId: spotify[1] }
    expect(
      await fixture.transaction(
        async (tx) =>
          (await resolveCoreDiscoveries(tx, [second])).get(second)?.id,
      ),
    ).toBe(tidalTrack)
    await addReference(conflicting, 'spotify-track', spotify[0] ?? '', {
      verified: true,
    })
    await addReference(conflicting, 'tidal-track', tidal[1] ?? '', {
      verified: true,
    })
    expect(
      await backfillCorePage({
        kind: 'track',
        after: 'sono-stored-track-',
        limit: 4,
        apply: true,
      }),
    ).toMatchObject({ inspected: 4, matched: 2 })
    const trackStates = (
      await readMusicBrainzCoreStates(fixture, { mediaItemIds: tracks })
    ).media
    expect([...trackStates.keys()].sort()).toEqual([spotifyTrack, tidalTrack])

    for (const [index, id] of albums.entries()) {
      const metadata = {
        url: null,
        fetchedAt: '2026-01-01T00:00:00Z',
        jobId: `sono-fixture-job-${index}`,
        responseId: `sono-fixture-receipt-${index}`,
        editionId: null,
        matchedEdition: false,
      }
      await addReference(id, 'digital-upc', upc, metadata)
      await addReference(id, 'sonovault-release', String(80500 + index), {
        ...metadata,
        responseId: index ? 'another-response' : metadata.responseId,
        confirmedBy: ['upc'],
      })
    }
    expect(
      await backfillCorePage({
        kind: 'album',
        after: 'sono-stored-album-',
        limit: 2,
        apply: true,
      }),
    ).toMatchObject({ inspected: 2, matched: 1 })
    const albumStates = (
      await readMusicBrainzCoreStates(fixture, { mediaItemIds: albums })
    ).media
    expect([...albumStates.keys()]).toEqual([albums[0]])
    expect([...albumStates.values()][0]).toMatchObject({
      evidence: { matchedBy: 'barcode' },
    })
  } finally {
    mock.mockRestore()
  }
})

it('reuses an artist whose Last.fm source stores the same typed artist MBID', async () => {
  const { resolveCoreArtistCredits } =
    await import('@/services/catalog-core-discoveries')
  const artistId = 'abdc4321-1111-4111-8111-111111111111'
  const spotifyId = '2000000000000000000001'
  const id = 'historical-core-artist-fixture'
  const name = 'Fixture Imported Artist'
  await fixture.insert(schema.artist).values({
    id,
    name,
    catalogProvider: 'lastfm',
    catalogExternalId: artistId.toUpperCase(),
  })
  const rows = new Map<string, JsonValue>([
    [
      'spotify-artist:' + spotifyId,
      { kind: 'identities', ids: [artistId], truncated: false },
    ],
    [
      'artist:' + artistId,
      {
        kind: 'artist',
        id: artistId,
        name,
        aliases: [],
        artists: [],
        durationMs: null,
        services: [{ provider: 'spotify', id: spotifyId }],
        isrcs: [],
      },
    ],
  ])
  const mock = vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation(
      () => async (keys) =>
        new Map(
          keys.flatMap((key) => {
            const value = rows.get(key)
            return value === undefined
              ? []
              : [
                  [
                    key,
                    {
                      revision: 'fixture-artist',
                      snapshotDate: '2026-01-01',
                      value,
                    },
                  ],
                ]
          }),
        ),
    )
  try {
    const owners = await fixture.transaction((tx) =>
      resolveCoreArtistCredits(tx, 'spotify', new Map([[spotifyId, name]])),
    )
    expect(owners.get(spotifyId)).toMatchObject({ id })
  } finally {
    mock.mockRestore()
  }
})

it('links an incoming track by a verified typed recording or a unique historical Last.fm recording', async () => {
  const { resolveCoreDiscoveries } =
    await import('@/services/catalog-core-discoveries')
  const { persistAutomaticCoreMatch } =
    await import('@/services/musicbrainz-core-state')
  const { musicBrainzSourceMatches } =
    await import('@/services/musicbrainz-source-matches')
  const recordingId = 'abcd0123-1111-4111-8111-111111111111'
  const otherRecordingId = 'abcd0123-2222-4222-8222-222222222222'
  const priorRecordingId = 'abcd0123-3333-4333-8333-333333333333'
  const id = 'core-historical-recording-owner'
  const title = 'Synthetic Historical Recording'
  const artist = 'Synthetic Historical Credit'
  const candidate: CatalogMedia = {
    kind: 'track',
    provider: 'tidal',
    referenceType: 'track',
    externalId: '930002',
    title,
    credits: [{ name: artist }],
    durationSec: 180,
  }
  const refs = new Map<string, JsonValue>([
    [
      'tidal-track:' + candidate.externalId,
      { kind: 'identities', ids: [recordingId], truncated: false },
    ],
    [
      'recording:' + recordingId,
      {
        kind: 'recording',
        id: recordingId,
        name: title,
        aliases: [],
        artists: [artist],
        durationMs: 180000,
        services: [{ provider: 'tidal', id: candidate.externalId }],
        isrcs: [],
      },
    ],
  ])
  const mock = vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation(
      () => async (keys) =>
        new Map(
          keys.flatMap((key) => {
            const value = refs.get(key)
            return value === undefined
              ? []
              : [
                  [
                    key,
                    {
                      revision: 'fixture-historical',
                      snapshotDate: '2026-01-01',
                      value,
                    },
                  ],
                ]
          }),
        ),
    )
  try {
    await fixture
      .insert(schema.mediaItem)
      .values({ id, slug: id, title, mediaType: 'track' })
    await fixture
      .insert(schema.libraryTrack)
      .values({ mediaItemId: id, durationSec: 180 })
    const creditId = randomUUID()
    await fixture.insert(schema.artist).values({ id: creditId, name: artist })
    await fixture
      .insert(schema.mediaCredit)
      .values({ mediaItemId: id, artistId: creditId, role: 'artist' })
    const resolve = () =>
      fixture.transaction(
        async (tx) =>
          (await resolveCoreDiscoveries(tx, [candidate])).get(candidate)?.id,
      )
    const stored = {
      id: randomUUID(),
      mediaItemId: id,
      provider: 'sonovault',
      referenceType: 'musicbrainz-recording',
      externalId: ` ${recordingId.toUpperCase()} `,
    }
    await fixture
      .insert(schema.providerReference)
      .values({ ...stored, metadata: { verified: false } })
    expect(await resolve()).toBeUndefined()
    await fixture
      .update(schema.providerReference)
      .set({ metadata: { verified: true } })
      .where(eq(schema.providerReference.id, stored.id))
    expect(await resolve()).toBe(id)
    await fixture
      .delete(schema.providerReference)
      .where(eq(schema.providerReference.id, stored.id))

    const source = {
      username: 'historical-fixture',
      artistKey: 'synthetic historical credit',
      trackKey: 'synthetic historical recording',
    }
    await fixture
      .insert(schema.lastfmTrackSource)
      .values({ ...source, trackMediaItemId: id })
    const addScrobble = (trackMbid: string, day: number) =>
      fixture.insert(schema.lastfmScrobble).values({
        ...source,
        id: randomUUID(),
        artistName: artist,
        trackName: title,
        trackMbid,
        listenedAt: new Date(Date.UTC(2026, 0, day)),
      })
    await addScrobble(recordingId.toUpperCase(), 1)
    expect(await resolve()).toBe(id)
    await addScrobble(recordingId, 2)
    expect(await resolve()).toBe(id)
    await addScrobble(otherRecordingId, 3)
    expect(await resolve()).toBeUndefined()

    const canonical = refs.get('recording:' + recordingId)
    if (!canonical) throw new Error('Missing canonical recording fixture.')
    refs.set('recording:' + priorRecordingId, canonical)
    const historical = {
      ...candidate,
      reportedIdentities: [
        {
          provider: 'musicbrainz',
          referenceType: 'recording',
          externalId: priorRecordingId,
        },
      ],
    }
    await fixture.insert(schema.providerReference).values({
      ...stored,
      provider: 'musicbrainz',
      referenceType: 'recording',
      externalId: ` ${priorRecordingId.toUpperCase()} `,
    })
    const saved = await fixture.transaction(async (tx) => {
      const owner = (await resolveCoreDiscoveries(tx, [historical])).get(
        historical,
      )
      if (!owner) return false
      return persistAutomaticCoreMatch(
        tx,
        { kind: 'track', id: owner.id },
        owner.match,
      )
    })
    expect(saved).toBe(true)
    expect(await musicBrainzSourceMatches({ kind: 'track', id })).toMatchObject(
      {
        core: {
          evidence: {
            redirects: [
              {
                referenceType: 'recording',
                externalId: priorRecordingId,
                canonicalId: recordingId,
              },
            ],
          },
        },
        recording: { externalId: recordingId },
      },
    )

    // Both normalized reverse joins can use their partial indexes. This small
    // fixture favours sequential scans at normal planner settings.
    const plans = await fixture.transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`)
      return tx.execute(sql`explain (costs off)
        select id from provider_reference
        where reference_type in ('recording','recording-mbid','musicbrainz-recording')
          and lower(btrim(external_id))=${recordingId}
        union all
        select id from lastfm_scrobble
        where track_mbid is not null and lower(btrim(track_mbid))=${recordingId}`)
    })
    expect(JSON.stringify(plans.rows)).toContain('provider_reference_mbid_idx')
    expect(JSON.stringify(plans.rows)).toContain(
      'lastfm_scrobble_recording_mbid_idx',
    )
  } finally {
    mock.mockRestore()
  }
})

it.each(['album', 'track'] as const)(
  'clears a Spotify %s projection derived from Core before replay',
  async (kind) => {
    const id = 'core-inferred-' + kind
    const mbid = randomUUID(),
      groupId = randomUUID(),
      creditId = randomUUID()
    const spotify = '1234567890123456789012'
    const title = 'Synthetic ' + kind,
      name = 'Fixture Credit'
    const artistCredit = [{ artist: { id: creditId, name } }]
    const url = 'https://open.spotify.com/' + kind + '/' + spotify
    const refs = new Map<string, JsonValue>([
      [
        'spotify:' + spotify,
        {
          kind: 'candidates',
          groupIds: [groupId],
          editionIds: [mbid],
          truncated: false,
        },
      ],
      [
        'group:' + groupId,
        {
          kind: 'group',
          group: { title, id: groupId, 'artist-credit': artistCredit },
        },
      ],
      [
        'edition:' + mbid,
        {
          kind: 'edition',
          groupId,
          edition: {
            id: mbid,
            title,
            'artist-credit': artistCredit,
            relations: [
              {
                type: 'free streaming',
                'type-id': '08445ccf-7b99-4438-9f9a-fb9ac18099ee',
                'target-type': 'url',
                direction: 'forward',
                url: { resource: url },
              },
            ],
          },
        },
      ],
      [
        'spotify-track:' + spotify,
        { kind: 'identities', ids: [mbid], truncated: false },
      ],
      [
        'recording:' + mbid,
        {
          kind: 'recording',
          id: mbid,
          name: title,
          aliases: [],
          artists: [name],
          durationMs: 180000,
          services: [{ provider: 'spotify', id: spotify }],
          isrcs: [],
        },
      ],
    ])
    const mock = vi
      .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
      .mockImplementation(
        () => async (keys) =>
          new Map(
            keys.flatMap((key) => {
              const value = refs.get(key)
              return value === undefined
                ? []
                : [
                    [
                      key,
                      {
                        revision: 'fixture-r1',
                        snapshotDate: '2026-11-28',
                        value,
                      },
                    ],
                  ]
            }),
          ),
      )
    try {
      await fixture
        .insert(schema.mediaItem)
        .values({ id, slug: id, title, mediaType: kind, inLibrary: false })
      if (kind === 'album')
        await fixture.insert(schema.album).values({ mediaItemId: id })
      else await fixture.insert(schema.libraryTrack).values({ mediaItemId: id })
      await fixture.insert(schema.providerReference).values({
        id: id + '-mb',
        mediaItemId: id,
        provider: 'musicbrainz',
        referenceType: kind === 'album' ? 'release' : 'recording',
        externalId: mbid,
      })
      const observe = () =>
        fixture.transaction((tx) =>
          observeCatalogMedia(
            tx,
            {
              kind,
              title,
              credits: [{ name }],
              provider: 'spotify',
              referenceType: kind,
              externalId: spotify,
              spotifyUrl: url,
            },
            {
              provider: 'spotify',
              operation: 'search',
              occurrenceKey: id,
              position: 2,
            },
          ),
        )
      expect(await observe()).toBe(id)
      expect(await observe()).toBe(id)
      const state = (
        await readMusicBrainzCoreStates(fixture, { mediaItemIds: [id] })
      ).media.get(id)
      if (!state) throw Error('Missing fixture Core evidence')
      await fixture.transaction((tx) =>
        dismissCoreMatch(tx, { kind, id }, state.updatedAt),
      )
      if (kind === 'album')
        expect(
          (
            await fixture.query.album.findFirst({
              where: eq(schema.album.mediaItemId, id),
            })
          )?.spotifyUrl,
        ).toBeNull()
      else
        expect(
          (
            await fixture.query.libraryTrack.findFirst({
              where: eq(schema.libraryTrack.mediaItemId, id),
            })
          )?.spotifyTrackId,
        ).toBeNull()
      expect(await observe()).not.toBe(id)
    } finally {
      mock.mockRestore()
    }
  },
)

it('reuses a recording by its corroborated service ID, keeps its occurrence, and respects a Core dismissal on replay', async () => {
  const id = 'core-recording-fixture'
  const recording = randomUUID()
  const spotify = '1000000000000000000001'
  const tidal = '930001'
  const artist = 'Synthetic Recording Artist'
  const title = 'Synthetic Recording Title'
  const candidate = { kind: 'identities', ids: [recording], truncated: false }
  const rows = new Map<string, JsonValue>([
    ['tidal-track:' + tidal, candidate],
    ['spotify-track:' + spotify, candidate],
    [
      'recording:' + recording,
      {
        kind: 'recording',
        id: recording,
        name: title,
        aliases: [],
        artists: [artist],
        durationMs: 180000,
        services: [
          { provider: 'spotify', id: spotify },
          { provider: 'tidal', id: tidal },
        ],
        isrcs: [],
      },
    ],
  ])
  const mock = vi
    .spyOn(catalogue, 'musicBrainzCatalogueBatchLookup')
    .mockImplementation(
      () => async (keys) =>
        new Map(
          keys.flatMap((key) => {
            const value = rows.get(key)
            return value === undefined
              ? []
              : [
                  [
                    key,
                    {
                      revision: 'fixture-r1',
                      snapshotDate: '2026-11-28',
                      value,
                    },
                  ],
                ]
          }),
        ),
    )
  try {
    await fixture
      .insert(schema.mediaItem)
      .values({ id, mediaType: 'track', title, slug: id })
    await fixture
      .insert(schema.libraryTrack)
      .values({ mediaItemId: id, spotifyTrackId: spotify, durationSec: 180 })
    const creditId = randomUUID()
    await fixture
      .insert(schema.artist)
      .values({ id: creditId, name: artist, sortName: artist })
    await fixture.insert(schema.mediaCredit).values({
      mediaItemId: id,
      artistId: creditId,
      role: 'artist',
      billingOrder: 0,
    })
    expect(
      await backfillCorePage({
        kind: 'track',
        after: 'core-recording-fixtur',
        limit: 1,
        apply: false,
      }),
    ).toMatchObject({ inspected: 1, matched: 1, next: id })
    expect(
      (await readMusicBrainzCoreStates(fixture, { mediaItemIds: [id] })).media
        .size,
    ).toBe(0)
    const origin = {
      provider: 'tidal',
      operation: 'similar',
      occurrenceKey: 'core-test',
      position: 4,
    }
    const observe = () =>
      fixture.transaction((tx) =>
        observeCatalogMedia(
          tx,
          {
            kind: 'track',
            title,
            credits: [{ name: artist }],
            provider: 'tidal',
            referenceType: 'track',
            externalId: tidal,
            durationSec: 180,
          },
          origin,
        ),
      )
    expect(await observe()).toBe(id)
    expect(await observe()).toBe(id)
    const observations = await fixture.query.catalogObservation.findMany({
      where: eq(schema.catalogObservation.targetId, id),
    })
    expect(
      observations.filter(
        (row) =>
          row.operation === origin.operation &&
          row.position === origin.position,
      ),
    ).toHaveLength(1)
    const state = (
      await readMusicBrainzCoreStates(fixture, { mediaItemIds: [id] })
    ).media.get(id)
    expect(state?.evidence).toMatchObject({
      revision: 'fixture-r1',
      matchedBy: 'tidal-track',
    })
    if (!state) throw new Error('Core evidence was not saved.')
    await fixture.transaction((tx) =>
      dismissCoreMatch(tx, { kind: 'track', id }, state.updatedAt),
    )
    expect(await observe()).not.toBe(id)
    expect(
      await backfillCorePage({
        kind: 'track',
        after: 'core-recording-fixtur',
        limit: 1,
        apply: true,
      }),
    ).toMatchObject({ matched: 0 })
    const current = (
      await readMusicBrainzCoreStates(fixture, { mediaItemIds: [id] })
    ).media.get(id)
    expect(current?.status).toBe('dismissed')
  } finally {
    mock.mockRestore()
  }
})
const connection = {
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  user: env.DATABASE_USER,
  password: env.DATABASE_PASSWORD,
}
const admin = new pg.Client({ ...connection, database: env.DATABASE_NAME })
const pool = new pg.Pool({ ...connection, database })
const fixture = drizzle(pool, { schema })
const ownerId = 'music-fixture-owner'
let created = false

vi.mock('@/lib/db', () => ({
  get db() {
    return fixture
  },
}))

beforeAll(async () => {
  await admin.connect()
  await admin.query(`create database ${database}`)
  created = true
  await migrate(fixture, { migrationsFolder: './drizzle' })
  await fixture.insert(schema.user).values({
    id: ownerId,
    name: 'Fixture Owner',
    email: 'fixture@example.test',
  })
})
afterAll(async () => {
  await pool.end()
  if (created) await admin.query(`drop database ${database}`)
  await admin.end()
})

async function capture(
  provider: string,
  jobId: string,
  path: string,
  payload: unknown,
  artistId?: string,
) {
  await fixture.insert(schema.scrapeJob).values({
    id: jobId,
    provider,
    status: 'failed',
    scope: {},
    options: { task: 'fixture-discovery' },
  })
  const recorder = createProviderResponseRecorder(
    (entry) =>
      saveProviderResponseCapture({
        jobId,
        artistId,
        provider,
        attempt: 1,
        capture: entry,
      }),
    [],
  )
  const record = recorder(artistId ? 'artist' : 'task')(path)
  if (!record) throw new Error('Missing fixture recorder')
  await record({
    status: 200,
    receivedAt: '2026-01-02T00:00:00Z',
    contentType: 'application/json',
    body: { state: 'captured', text: JSON.stringify(payload) },
  })
}

it('keeps raw evidence from failed jobs, replays idempotently and opens noncanonical release positions', async () => {
  const job = 'failed-discogs-discovery'
  await capture('discogs', job, 'https://api.discogs.com/releases/4096', {
    id: 4096,
    title: 'Orbit Pressing',
    artists: [{ id: 713, name: 'Orbit Ensemble' }],
    tracklist: [
      { title: 'Reprise', position: 'A1', duration: '2:31' },
      { title: 'Reprise', position: 'B1', duration: '2:40' },
    ],
  })
  const [response] = await fixture
    .select()
    .from(schema.providerResponse)
    .where(eq(schema.providerResponse.jobId, job))
  const [record] = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.jobId, job),
        eq(schema.catalogObservation.targetKind, 'album'),
      ),
    )
  if (!response || !record) throw new Error('Missing failed job discoveries')
  expect(record.responseId).toBe(response.id)
  const album = await getAlbumDetail(record.targetId)
  expect(album?.inLibrary).toBe(false)
  expect(album?.tracks).toMatchObject([
    {
      position: 1,
      track: { title: 'Reprise', durationSec: 151, inLibrary: false },
    },
    {
      position: 2,
      track: { title: 'Reprise', durationSec: 160, inLibrary: false },
    },
  ])
  expect(album?.tracks[0]?.track.id).not.toBe(album?.tracks[1]?.track.id)
  const before = await fixture.$count(
    schema.catalogObservation,
    eq(schema.catalogObservation.jobId, job),
  )
  await backfillPublicMusicResponses({ apply: true, limit: 12 })
  expect(
    await fixture.$count(
      schema.catalogObservation,
      eq(schema.catalogObservation.jobId, job),
    ),
  ).toBe(before)
})

it('retains Spotify verification recordings and reuses a musician verified by multiple providers', async () => {
  const artistId = 'confirmed-musician'
  const spotifyId = 'fixtureArtist'.padEnd(22, '0')
  const discogsId = '5719'
  const trackId = 'fixtureVerify'.padEnd(22, '0')
  await fixture
    .insert(schema.artist)
    .values({ id: artistId, name: 'Confirmed Musician' })
  for (const [provider, externalId] of [
    ['spotify', spotifyId],
    ['discogs', discogsId],
  ]) {
    if (!provider || !externalId) throw new Error('Missing fixture profile')
    const latestSnapshotId = `${artistId}-${provider}`
    await fixture.insert(schema.artistProviderSnapshot).values({
      id: latestSnapshotId,
      artistId,
      provider,
      normalizedData: { name: 'Confirmed Musician', externalId, tags: [] },
      payload: {},
    })
    await fixture
      .insert(schema.artistProviderCurrentState)
      .values({ artistId, provider, latestSnapshotId })
  }
  const job = 'failed-artist-verification'
  await capture(
    'spotify',
    job,
    'https://api.spotify.com/v1/search?type=track&q=fixture',
    {
      tracks: {
        offset: 0,
        items: [
          {
            id: trackId,
            name: 'Verification Recording',
            artists: [{ id: spotifyId, name: 'Confirmed Musician' }],
          },
        ],
      },
    },
    artistId,
  )
  const [observed] = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.targetKind, 'track'),
        eq(schema.catalogObservation.jobId, job),
      ),
    )
  if (!observed) throw new Error('Missing verification result')
  expect(observed.subjectId).toBe(artistId)
  expect(
    await fixture
      .select()
      .from(schema.mediaCredit)
      .where(eq(schema.mediaCredit.mediaItemId, observed.targetId)),
  ).toMatchObject([{ artistId }])
  const outsideAlbum = await fixture.transaction((tx) =>
    observeCatalogMedia(
      tx,
      {
        kind: 'album',
        title: 'Music Profile Fixture',
        provider: 'discogs',
        referenceType: 'release',
        externalId: '7159',
        credits: [{ externalId: discogsId, name: 'Confirmed Musician' }],
      },
      {
        provider: 'discogs',
        operation: 'test',
        occurrenceKey: 'verified-credits',
      },
    ),
  )
  expect(
    await fixture
      .select()
      .from(schema.mediaCredit)
      .where(eq(schema.mediaCredit.mediaItemId, outsideAlbum)),
  ).toMatchObject([{ artistId }])
  expect(
    await fixture.$count(
      schema.artist,
      eq(schema.artist.name, 'Confirmed Musician'),
    ),
  ).toBe(1)
})

it('rolls back a failed CSV batch and retries with the same exact release for duplicate rows', async () => {
  const externalId = 'previewRollbackRelease'.padEnd(22, '0')
  const preview = () =>
    prepareAlbumCsv(
      {
        format: 'album-csv',
        fileName: 'fixture.csv',
        content: [
          'title,artist,spotify',
          `Rollback release,Preview credit,${externalId}`,
          'Rollback provisional,Preview credit,',
          `Rollback duplicate,Preview credit,${externalId}`,
        ].join('\n'),
      },
      ownerId,
    )
  await fixture.execute(sql`
    alter table catalog_observation add constraint reject_preview_row
    check (not (operation = 'album-import-preview' and target_kind = 'album' and position = 3)) not valid
  `)
  try {
    await expect(preview()).rejects.toThrow()
  } finally {
    await fixture.execute(
      sql`alter table catalog_observation drop constraint reject_preview_row`,
    )
  }
  const references = () =>
    fixture
      .select({ id: schema.providerReference.mediaItemId })
      .from(schema.providerReference)
      .where(eq(schema.providerReference.externalId, externalId))
  expect(await references()).toEqual([])
  expect(
    await fixture.$count(
      schema.mediaItem,
      sql`${schema.mediaItem.title} like 'Rollback %'`,
    ),
  ).toBe(0)
  const result = await preview()
  expect(result.skipped).toBe(1)
  const ids = result.items.map(({ catalogMediaItemId }) => catalogMediaItemId)
  expect(ids).toHaveLength(2)
  expect(await references()).toEqual([{ id: ids[0] }])
  const saved = await fixture
    .select({ id: schema.catalogObservation.targetId })
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.importId, result.id),
        eq(schema.catalogObservation.targetKind, 'album'),
      ),
    )
    .orderBy(schema.catalogObservation.position)
  expect(saved.map(({ id }) => id)).toEqual([ids[0], ids[1], ids[0]])
  expect((await preview()).items).toEqual(result.items)
})

it('keeps filtered CSV rows and promotes the stable UPC preview with its saved date', async () => {
  await fixture.insert(schema.mediaItem).values([
    {
      id: 'ambiguous-a',
      slug: 'ambiguous-a',
      title: 'Uncertain Edition',
      mediaType: 'album',
    },
    {
      id: 'ambiguous-b',
      slug: 'ambiguous-b',
      title: 'Uncertain Edition',
      mediaType: 'album',
    },
  ])
  await fixture
    .insert(schema.album)
    .values([{ mediaItemId: 'ambiguous-a' }, { mediaItemId: 'ambiguous-b' }])
  await fixture.insert(schema.providerReference).values([
    {
      id: 'ambiguous-upc-a',
      mediaItemId: 'ambiguous-a',
      provider: 'fixture',
      referenceType: 'upc',
      externalId: '123456789012',
    },
    {
      id: 'ambiguous-upc-b',
      mediaItemId: 'ambiguous-b',
      provider: 'fixture',
      referenceType: 'upc',
      externalId: '123456789012',
    },
  ])
  const preview = await prepareAlbumCsv(
    {
      format: 'upc-csv',
      fileName: 'fixture.csv',
      content:
        'title,artist,upc,date\nNew Edition,Fixture Artist,098765432109,2021-03-04\nNew Edition,Fixture Artist,098765432109,2021-03-04\nUncertain Edition,Fixture Artist,123456789012,',
    },
    ownerId,
  )
  expect(preview.items).toHaveLength(1)
  expect(preview.skipped).toBe(2)
  const id = preview.items[0]?.catalogMediaItemId
  if (!id) throw new Error('Missing preview item ID')
  const discoveries = await fixture
    .select()
    .from(schema.catalogObservation)
    .where(
      and(
        eq(schema.catalogObservation.importId, preview.id),
        eq(schema.catalogObservation.targetKind, 'album'),
      ),
    )
    .orderBy(schema.catalogObservation.position)
  expect(
    discoveries.map(({ targetId, position }) => [targetId, position]),
  ).toEqual([
    [id, 1],
    [id, 2],
    [expect.any(String), 3],
  ])
  expect(['ambiguous-a', 'ambiguous-b']).not.toContain(discoveries[2]?.targetId)
  const stored = await fixture.query.filmImportPreview.findFirst({
    where: eq(schema.filmImportPreview.id, preview.id),
  })
  expect(
    await fixture.transaction((tx) =>
      commitQueuedAlbumImportRow(stored?.records, 0, tx, ownerId),
    ),
  ).toEqual({ id, action: 'new' })
  expect(
    await fixture.query.catalogAddition.findFirst({
      where: eq(schema.catalogAddition.mediaItemId, id),
    }),
  ).toMatchObject({ ownerId })
  expect(
    await fixture.query.album.findFirst({
      where: eq(schema.album.mediaItemId, id),
    }),
  ).toMatchObject({ dateAdded: new Date('2021-03-04') })
  expect(
    await fixture.$count(
      schema.catalogObservation,
      and(
        eq(schema.catalogObservation.targetId, id),
        eq(schema.catalogObservation.operation, 'import'),
      ),
    ),
  ).toBe(1)
  await backfillMusicAlbumSnapshots({ apply: true, limit: 12 })
  expect(
    await fixture.$count(
      schema.catalogObservation,
      and(
        eq(schema.catalogObservation.targetId, id),
        eq(schema.catalogObservation.operation, 'import'),
      ),
    ),
  ).toBe(1)
})

it('retains tracklists for Spotify saved albums outside the selected preview and promotes only the selected album', async () => {
  const previewId = 'spotify-saved-fixture'
  const release = spotifyAlbumFixture()
  const otherId = 'anotherRelease'.padEnd(22, '0')
  const page = SpotifySavedPageSchema.parse({
    items: [
      { album: release, added_at: '2021-02-03T00:00:00Z' },
      {
        album: { ...release, id: otherId, name: 'Another Release' },
        added_at: '2020-08-09T00:00:00Z',
      },
    ],
    offset: 0,
    total: 2,
    next: null,
  })
  const ids = await observeSpotifySavedAlbumPage(fixture, page, previewId)
  const preview = await prepareAlbumCandidates(
    {
      records: [
        {
          provider: 'spotify',
          source: 'Spotify saved albums',
          result: normalizeSpotifyAlbum(release, '2021-02-03T00:00:00Z'),
        },
      ],
      skipped: 0,
      warnings: [],
    },
    ownerId,
    {
      kind: 'spotify',
      source: 'Spotify saved albums',
      previewId,
      catalogIds: ids,
    },
  )
  const id = preview.items[0]?.catalogMediaItemId
  const other = ids.get(otherId)
  if (!id || !other) throw new Error('Missing Spotify preview IDs')
  expect((await getAlbumDetail(other))?.tracks).toMatchObject([
    { position: 1, track: { title: 'Opening', inLibrary: false } },
  ])
  const stored = await fixture.query.filmImportPreview.findFirst({
    where: eq(schema.filmImportPreview.id, previewId),
  })
  expect(
    await fixture.transaction((tx) =>
      commitQueuedAlbumImportRow(stored?.records, 0, tx, ownerId),
    ),
  ).toEqual({ id, action: 'new' })
  expect(await getAlbumDetail(other)).toMatchObject({ inLibrary: false })
  expect(await getAlbumDetail(id)).toMatchObject({
    inLibrary: true,
    storedDateAdded: '2021-02-03T00:00:00.000Z',
  })
})

it('excludes scrobbles from catalog backfill and links them only to library albums', async () => {
  const username = 'fixture-listener'
  const id = 'lastfm-fixture-event'
  const row = {
    id,
    artistName: 'Logging Ensemble',
    albumName: 'Logging Release',
    trackName: 'Logging Track',
    artistMbid: null,
    albumMbid: null,
    trackMbid: null,
  }
  await fixture.insert(schema.lastfmScrobble).values({
    ...row,
    username,
    listenedAt: new Date('2021-01-01'),
    artistKey: 'logging ensemble',
    albumKey: 'logging release',
    trackKey: 'logging track',
  })
  expect(await backfillMusicCatalog(true)).toMatchObject({
    lastfmScrobbles: { candidates: 0, skipped: 0 },
  })
  expect(
    await fixture.$count(
      schema.catalogObservation,
      eq(schema.catalogObservation.operation, 'scrobble'),
    ),
  ).toBe(0)
  const albumId = await fixture.transaction((tx) =>
    observeCatalogMedia(
      tx,
      {
        kind: 'album',
        title: row.albumName,
        provider: 'lastfm',
        referenceType: 'mbid',
        credits: [{ name: row.artistName }],
      },
      {
        provider: 'lastfm',
        operation: 'album-profile',
        occurrenceKey: 'outside-album',
      },
    ),
  )
  await linkScrobblesToAlbums(username)
  expect(
    await fixture.query.lastfmScrobble.findFirst({
      where: eq(schema.lastfmScrobble.id, id),
    }),
  ).toMatchObject({ albumMediaItemId: null })
  await fixture.execute(
    sql`update media_item set in_library = true where id = ${albumId}`,
  )
  await linkScrobblesToAlbums(username)
  const result = await fixture.query.lastfmScrobble.findFirst({
    where: eq(schema.lastfmScrobble.id, id),
  })
  expect(result?.albumMediaItemId).toBe(albumId)
})

it('requires a Spotify album address before using the legacy URL as its owner', async () => {
  const externalId = 'ForeignAlbum'.padEnd(22, '0')
  const target = 'other-site-album-url'
  await fixture.insert(schema.mediaItem).values({
    id: target,
    slug: target,
    title: 'Outside site',
    mediaType: 'album',
  })
  await fixture.insert(schema.album).values({
    mediaItemId: target,
    spotifyUrl: 'https://example.test/album/' + externalId,
  })
  const projected = await fixture.transaction((tx) =>
    observeCatalogMedia(
      tx,
      {
        kind: 'album',
        provider: 'spotify',
        referenceType: 'album',
        externalId,
        title: 'Incoming Spotify album',
      },
      { provider: 'spotify', operation: 'test', occurrenceKey: 'foreign-url' },
    ),
  )
  expect(projected).not.toBe(target)
})

it('keeps rejected and uncertain Spotify references off the linked library album', async () => {
  const ids = ['rejectedRelease', 'uncertainRelease'].map((id) =>
    id.padEnd(22, '0'),
  )
  for (const [index, externalId] of ids.entries()) {
    const member = `spotify-reference-member-${index}`
    const spotifyUrl = `https://open.spotify.com/album/${externalId}`
    await fixture.insert(schema.mediaItem).values({
      id: member,
      slug: member,
      title: 'Incorrect Local Match',
      mediaType: 'album',
    })
    await fixture
      .insert(schema.album)
      .values({ mediaItemId: member, spotifyUrl })
    await fixture.insert(schema.providerReference).values({
      id: `${member}-reference`,
      mediaItemId: member,
      provider: 'spotify',
      referenceType: 'spotify',
      externalId,
      metadata: index ? { verified: false } : { rejected: true },
    })
    const projected = await fixture.transaction((tx) =>
      observeCatalogMedia(
        tx,
        {
          kind: 'album',
          title: 'External Album',
          provider: 'spotify',
          referenceType: 'spotify',
          externalId,
          spotifyUrl,
        },
        {
          provider: 'spotify',
          operation: 'test',
          occurrenceKey: `rejected-${index}`,
        },
      ),
    )
    expect(projected).not.toBe(member)
    const batched = await fixture.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(614106)`)
      return observeSpotifyArtistAlbumPage(
        tx,
        [
          {
            externalId,
            spotifyUrl,
            title: 'External Album',
            position: 1,
            relationshipRole: 'album',
            primary: false,
            credits: [],
          },
        ],
        { occurrencePrefix: `reference-${index}`, page: 1 },
      )
    })
    expect(batched.get(externalId)).toBe(projected)
    expect(await getAlbumDetail(projected)).toMatchObject({ inLibrary: false })
  }
})

it('resolves typed historical Spotify references without letting stale URLs or superseded track IDs claim an owner', async () => {
  const { resolveCatalogReferences } =
    await import('@/services/catalog-discoveries')
  const albumId = 'SpotifyHistoryAlbum000001'.slice(-22)
  const oldAlbumId = 'SpotifyHistoryAlbum000002'.slice(-22)
  const trackId = 'SpotifyHistoryTrack000001'.slice(-22)
  const oldTrackId = 'SpotifyHistoryTrack000002'.slice(-22)
  const owner = 'spotify-history-album-owner'
  const history = 'spotify-history-track-owner'
  const title = 'Historical Identity Fixture'
  const oldUrl = `https://open.spotify.com/album/${oldAlbumId}`
  await fixture.insert(schema.mediaItem).values([
    { id: owner, slug: owner, title, mediaType: 'album' },
    { id: history, slug: history, title, mediaType: 'track' },
  ])
  await fixture
    .insert(schema.album)
    .values({ mediaItemId: owner, spotifyUrl: oldUrl })
  await fixture
    .insert(schema.libraryTrack)
    .values({ mediaItemId: history, spotifyTrackId: oldTrackId })
  await fixture.insert(schema.providerReference).values([
    {
      id: randomUUID(),
      mediaItemId: owner,
      provider: 'spotify',
      referenceType: 'spotify_album',
      externalId: `spotify:album:${albumId}`,
    },
    {
      id: randomUUID(),
      mediaItemId: history,
      provider: 'spotify',
      referenceType: 'spotify-track',
      externalId: trackId,
    },
    {
      id: randomUUID(),
      mediaItemId: history,
      provider: 'spotify',
      referenceType: 'spotify-track',
      externalId: oldTrackId,
      metadata: { superseded: true },
    },
  ])
  const music = (kind: 'album' | 'track', externalId: string) => ({
    kind,
    externalId,
    title,
    provider: 'spotify',
    referenceType: kind,
  })
  const read = (kind: 'album' | 'track', native: string, old: string) =>
    fixture.transaction((tx) =>
      resolveCatalogReferences(tx, [music(kind, native), music(kind, old)]),
    )
  const albums = await read('album', albumId, oldAlbumId)
  expect(albums.get(albumId)?.references).toEqual(new Set([owner]))
  expect(albums.get(oldAlbumId)?.references).toEqual(new Set())
  const tracks = await read('track', trackId, oldTrackId)
  expect(tracks.get(trackId)?.references).toEqual(new Set([history]))
  expect(tracks.get(oldTrackId)?.references).toEqual(new Set())
  expect(
    await fixture.transaction((tx) =>
      observeCatalogMedia(tx, music('track', oldTrackId), {
        provider: 'spotify',
        operation: 'test',
        occurrenceKey: 'superseded-track',
      }),
    ),
  ).not.toBe(history)
  const observed = await fixture.transaction((tx) =>
    observeSpotifyArtistAlbumPage(
      tx,
      [albumId, oldAlbumId].map((externalId, position) => ({
        externalId,
        title,
        position: position + 1,
        relationshipRole: 'album',
        primary: false,
        credits: [],
        spotifyUrl: `https://open.spotify.com/album/${externalId}`,
      })),
      { occurrencePrefix: 'historical-spotify', page: 1 },
    ),
  )
  expect(observed.get(albumId)).toBe(owner)
  expect(observed.get(oldAlbumId)).not.toBe(owner)
})
