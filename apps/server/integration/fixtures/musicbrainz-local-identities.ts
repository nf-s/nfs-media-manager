import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { MusicBrainzIdPassStep } from '@repo/schemas/musicbrainz-id-pass'
import * as schema from '@/schemas/db'

/**
 * Synthetic albums with what the local MusicBrainz ID pass stores: evidence
 * rows in `musicbrainz_local_identity` and working IDs as marked
 * `provider_reference` rows. All names and IDs are invented.
 */
const mbid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const exportName = '20260101-000000'
const runId = 'fixture-run'

export const identityFixture = {
  exportName,
  runId,
  /** Known only by its release group; one release carries four service links. */
  groupOnly: {
    id: 'fixture-mb-group-only',
    title: 'Harbour Lights',
    group: mbid(101),
    release: mbid(111),
    barcode: '0123456789012',
    spotify: 'HarbourLights000000001',
    applemusic: '1000000001',
    deezer: '2000000001',
    bleep: '3000000001',
  },
  /** Two candidates for Spotify and Deezer, decided at different steps. */
  editions: {
    id: 'fixture-mb-editions',
    title: 'Copper Season',
    group: mbid(201),
    standard: mbid(211),
    deluxe: mbid(212),
    reissue: mbid(213),
    spotifyStandard: 'CopperSeason0000000001',
    spotifyDeluxe: 'CopperSeason0000000002',
    deezerStandard: '2000000101',
    deezerDeluxe: '2000000102',
    tidalHeld: '4000000101',
  },
  /** One TIDAL link has ended; the other is the working ID. */
  ended: {
    id: 'fixture-mb-ended',
    title: 'Quiet Atlas',
    group: mbid(301),
    first: mbid(311),
    second: mbid(312),
    tidalEnded: '4000000201',
    tidalCurrent: '4000000202',
    discogsMaster: '5000001',
  },
} as const

type Evidence = {
  service: string
  kind: string
  value: string
  sourceType: 'release-group' | 'release'
  sourceMbid: string
  linkType?: string
  ended?: boolean
}

type Working = {
  provider: string
  referenceType: string
  externalId: string
  decidedBy: MusicBrainzIdPassStep
  source: { entityType: 'release-group' | 'release'; mbid: string }
  linkType: string | null
}

async function seedAlbum(
  database: NodePgDatabase<typeof schema>,
  album: { id: string; title: string; group: string },
  evidence: Evidence[],
  working: Working[],
) {
  await database.insert(schema.mediaItem).values({
    id: album.id,
    slug: album.id,
    mediaType: 'album',
    title: album.title,
    inLibrary: true,
  })
  await database.insert(schema.album).values({ mediaItemId: album.id })
  await database.insert(schema.musicBrainzLocalIdentity).values(
    evidence.map((row, index) => ({
      id: `${album.id}-evidence-${index}`,
      runId,
      itemKind: 'album',
      mediaItemId: album.id,
      exportName,
      basis: 'name',
      matchMethod: 'title-artist',
      entityType: 'release-group',
      entityMbid: album.group,
      service: row.service,
      kind: row.kind,
      value: row.value,
      sourceType: row.sourceType,
      sourceMbid: row.sourceMbid,
      linkType: row.linkType ?? null,
      ended: row.ended ?? false,
    })),
  )
  if (working.length)
    await database.insert(schema.providerReference).values(
      working.map((row, index) => ({
        id: `${album.id}-working-${index}`,
        mediaItemId: album.id,
        provider: row.provider,
        referenceType: row.referenceType,
        externalId: row.externalId,
        isPrimary: false,
        metadata: {
          musicBrainzLocal: {
            runId,
            jobId: null,
            exportName,
            basis: 'name',
            method: 'title-artist',
            entity: { entityType: 'release-group', mbid: album.group },
            source: row.source,
            linkType: row.linkType,
            ended: false,
            decidedBy: row.decidedBy,
            columns: [],
            supersedes: [],
          },
        },
      })),
    )
}

/** Inserts the three fixture albums into an empty, migrated database. */
export async function seedMusicBrainzLocalIdentityFixture(
  database: NodePgDatabase<typeof schema>,
) {
  const { groupOnly, editions, ended } = identityFixture
  const fromRelease = (
    release: string,
    service: string,
    kind: string,
    value: string,
    linkType = 'streaming',
    isEnded = false,
  ): Evidence => ({
    service,
    kind,
    value,
    sourceType: 'release',
    sourceMbid: release,
    linkType,
    ended: isEnded,
  })
  const working = (
    provider: string,
    referenceType: string,
    externalId: string,
    decidedBy: MusicBrainzIdPassStep,
    source: Working['source'],
    linkType: string | null = 'streaming',
  ): Working => ({
    provider,
    referenceType,
    externalId,
    decidedBy,
    source,
    linkType,
  })
  const release = (id: string): Working['source'] => ({
    entityType: 'release',
    mbid: id,
  })
  const group = (id: string): Working['source'] => ({
    entityType: 'release-group',
    mbid: id,
  })

  await seedAlbum(
    database,
    groupOnly,
    [
      {
        service: 'musicbrainz',
        kind: 'release-group',
        value: groupOnly.group,
        sourceType: 'release-group',
        sourceMbid: groupOnly.group,
      },
      {
        service: 'musicbrainz',
        kind: 'release',
        value: groupOnly.release,
        sourceType: 'release',
        sourceMbid: groupOnly.release,
      },
      {
        service: 'barcode',
        kind: 'barcode',
        value: groupOnly.barcode,
        sourceType: 'release',
        sourceMbid: groupOnly.release,
      },
      fromRelease(groupOnly.release, 'spotify', 'album', groupOnly.spotify),
      fromRelease(
        groupOnly.release,
        'applemusic',
        'album',
        groupOnly.applemusic,
      ),
      fromRelease(groupOnly.release, 'deezer', 'album', groupOnly.deezer),
      fromRelease(
        groupOnly.release,
        'bleep',
        'release',
        groupOnly.bleep,
        'purchase for download',
      ),
    ],
    [
      working(
        'musicbrainz',
        'release-group',
        groupOnly.group,
        'only',
        group(groupOnly.group),
        null,
      ),
      working(
        'spotify',
        'album',
        groupOnly.spotify,
        'only',
        release(groupOnly.release),
      ),
      working(
        'applemusic',
        'album',
        groupOnly.applemusic,
        'only',
        release(groupOnly.release),
      ),
      working(
        'deezer',
        'album',
        groupOnly.deezer,
        'only',
        release(groupOnly.release),
      ),
    ],
  )

  await seedAlbum(
    database,
    editions,
    [
      fromRelease(
        editions.standard,
        'spotify',
        'album',
        editions.spotifyStandard,
      ),
      fromRelease(editions.deluxe, 'spotify', 'album', editions.spotifyDeluxe),
      fromRelease(
        editions.standard,
        'deezer',
        'album',
        editions.deezerStandard,
      ),
      fromRelease(editions.reissue, 'deezer', 'album', editions.deezerStandard),
      fromRelease(editions.deluxe, 'deezer', 'album', editions.deezerDeluxe),
      fromRelease(editions.standard, 'tidal', 'album', editions.tidalHeld),
    ],
    [
      working(
        'spotify',
        'album',
        editions.spotifyDeluxe,
        'edition',
        release(editions.deluxe),
      ),
      working(
        'deezer',
        'album',
        editions.deezerStandard,
        'most-linked',
        release(editions.standard),
      ),
    ],
  )
  // The library held this TIDAL ID before the pass.
  await database.insert(schema.providerReference).values({
    id: `${editions.id}-tidal`,
    mediaItemId: editions.id,
    provider: 'tidal',
    referenceType: 'album',
    externalId: editions.tidalHeld,
    isPrimary: true,
    metadata: {},
  })

  await seedAlbum(
    database,
    ended,
    [
      fromRelease(
        ended.first,
        'tidal',
        'album',
        ended.tidalEnded,
        'streaming',
        true,
      ),
      fromRelease(ended.second, 'tidal', 'album', ended.tidalCurrent),
      {
        service: 'discogs',
        kind: 'master',
        value: ended.discogsMaster,
        sourceType: 'release-group',
        sourceMbid: ended.group,
        linkType: 'discogs',
      },
    ],
    [
      working(
        'tidal',
        'album',
        ended.tidalCurrent,
        'official',
        release(ended.second),
      ),
      working(
        'discogs',
        'master',
        ended.discogsMaster,
        'only',
        group(ended.group),
        'discogs',
      ),
    ],
  )
}
