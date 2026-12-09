import {
  ProviderItemAmbiguousError,
  ProviderItemNoIdentifierError,
  ProviderItemNotFoundError,
  recordMatchCandidates,
  type MatchCandidateInput,
  type MediaPluginScrapeContext,
  type MediaProviderPlugin,
  type PluginTrack,
} from '@repo/media-plugin-sdk'
import type { z } from 'zod'
import { JsonValueSchema } from '@repo/schemas/common'
import { TidalIdSchema } from '@repo/schemas/tidal'
import { UpcSchema } from '@/lib/spotify-api'
import {
  TIDAL_ALBUM_TRACK_LIMIT,
  TidalAlbumItemsDocumentSchema,
  TidalAlbumsDocumentSchema,
  includedArtists,
  includedTracks,
  nextPageCursor,
  tidalCatalogCredits,
  tidalCountry,
  tidalDurationSec,
  tidalJson,
  tidalToken,
  tidalTrackData,
  tidalUrl,
  type TidalAlbumResource,
  type TidalTrackResource,
} from '@/lib/tidal-api'
import {
  albumBarcode,
  albumNameMatches,
  albumReference,
} from './album-provider-helpers'
import {
  musicBrainzBarcode,
  musicBrainzStreamingHint,
} from './musicbrainz-catalogue'

const sameBarcode = (left: string, right: string) =>
  left.padStart(14, '0') === right.padStart(14, '0')

type AlbumLookup = { kind: 'id' | 'upc'; value: string }

/** The album's own TIDAL ID, or the UPC its Spotify album reported. */
function albumLookup(
  context: MediaPluginScrapeContext,
): AlbumLookup | undefined {
  const owned = albumReference(context, 'tidal', 'album')
  if (owned) {
    const id = TidalIdSchema.safeParse(owned.externalId.trim())
    if (!id.success) throw new Error('Invalid TIDAL album identifier')
    return { kind: 'id', value: id.data }
  }
  const upc = albumBarcode(context, 'spotify', true)
  if (upc) return { kind: 'upc', value: upc }
}

type AlbumRead = {
  kind: AlbumLookup['kind']
  document: z.infer<typeof TidalAlbumsDocumentSchema>
  found: TidalAlbumResource[]
}

/**
 * The albums a lookup read, as match candidates: an album the filter did not
 * match, a rejected one, or one of several that matched.
 */
function albumCandidates(
  context: MediaPluginScrapeContext,
  { kind, document, found }: AlbumRead,
  mismatch: (album: TidalAlbumResource) => string | null = () => null,
): MatchCandidateInput[] {
  const artists = includedArtists(document.included)
  return document.data.map((album) => {
    const reason = !found.includes(album)
      ? kind === 'id'
        ? 'id-mismatch'
        : 'barcode-mismatch'
      : context.isRejectedMatch?.({
            referenceType: 'album',
            externalId: album.id,
          })
        ? 'rejected-identity'
        : (mismatch(album) ?? 'several-matches')
    return {
      referenceType: 'album',
      externalId: album.id,
      title: album.attributes.title,
      credits: tidalCatalogCredits(album, artists).map(({ name }) => name),
      year: album.attributes.releaseDate ?? null,
      type: album.attributes.albumType ?? null,
      url: tidalUrl('album', album),
      reason,
      plausible: reason === 'several-matches',
    }
  })
}

type AlbumItem = { id: string; volumeNumber: number; trackNumber: number }

/** The album's items in volume and track order, with every track resource. */
async function albumTracks(
  context: MediaPluginScrapeContext,
  token: string,
  countryCode: string,
  album: TidalAlbumResource,
  firstIncluded: Map<string, TidalTrackResource>,
  pages: unknown[],
) {
  const relationship = album.relationships?.items
  const items: AlbumItem[] = []
  const tracks = new Map(firstIncluded)
  const addItems = (
    data: NonNullable<typeof relationship>['data'] = [],
  ): void => {
    for (const item of data) {
      if (item.type !== 'tracks') continue
      if (!item.meta) throw new Error('TIDAL album item has no position')
      items.push({ id: item.id, ...item.meta })
    }
  }
  addItems(relationship?.data)
  let cursor = nextPageCursor(relationship?.links)
  const expected = album.attributes.numberOfItems
  if (expected !== undefined && expected > TIDAL_ALBUM_TRACK_LIMIT)
    throw new Error(
      `TIDAL album exceeds the ${TIDAL_ALBUM_TRACK_LIMIT}-track safety limit`,
    )
  const seenCursors = new Set<string>()
  while (cursor) {
    if (seenCursors.has(cursor) || items.length >= TIDAL_ALBUM_TRACK_LIMIT)
      throw new Error('Invalid TIDAL track pagination')
    seenCursors.add(cursor)
    const raw = await tidalJson(
      context.request,
      token,
      `/albums/${album.id}/relationships/items`,
      [
        ['countryCode', countryCode],
        ['include', 'items'],
        ['page[cursor]', cursor],
      ],
    )
    pages.push(JsonValueSchema.parse(raw))
    const page = TidalAlbumItemsDocumentSchema.parse(raw)
    if (!page.data.length)
      throw new Error('TIDAL album changed during pagination; retry')
    addItems(page.data)
    for (const [id, track] of includedTracks(page.included))
      tracks.set(id, track)
    cursor = nextPageCursor(page.links)
  }
  items.sort(
    (left, right) =>
      left.volumeNumber - right.volumeNumber ||
      left.trackNumber - right.trackNumber,
  )
  if (
    new Set(items.map((item) => `${item.volumeNumber}:${item.trackNumber}`))
      .size !== items.length
  )
    throw new Error('Duplicate TIDAL track positions')
  if (!items.length) throw new Error('TIDAL album has no tracks')
  return items.map((item) => {
    const track = tracks.get(item.id)
    if (!track) throw new Error('Incomplete TIDAL track listing')
    return { item, track }
  })
}

function normalizedTrack(
  album: TidalAlbumResource,
  { item, track }: { item: AlbumItem; track: TidalTrackResource },
  index: number,
): PluginTrack {
  const data = tidalTrackData(track)
  const durationSec = tidalDurationSec(track.attributes.duration)
  return {
    externalId: track.id,
    title: data.version
      ? `${track.attributes.title} (${data.version})`
      : track.attributes.title,
    position: index + 1,
    ...(durationSec === null ? {} : { durationSec }),
    ...(data.version ? { version: data.version } : {}),
    ...(track.attributes.isrc ? { isrc: track.attributes.isrc } : {}),
    references: [
      {
        referenceType: 'track',
        externalId: track.id,
        isPrimary: true,
        metadata: {
          ...data,
          tidalAlbumId: album.id,
          volumeNumber: item.volumeNumber,
          trackNumber: item.trackNumber,
        },
      },
    ],
  }
}

export const tidalPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'tidal',
    displayName: 'TIDAL',
    description:
      'Album and track matching by UPC and ISRC; catalogue data only, no playback',
    siteUrl: 'https://tidal.com',
    mediaTypes: ['album'],
    identifierTypes: ['album', 'upc'],
    requireExplicitSelection: true,
    maxItemsPerJob: 1,
    runsInRequest: true,
    rateLimit: {
      maxConcurrent: 1,
      minTimeMs: 1500,
      requestTimeoutMs: 30000,
      rateLimitCooldownMs: 300000,
    },
    secrets: [
      {
        key: 'clientId',
        label: 'Client ID',
        required: true,
        envVars: ['TIDAL_CLIENT_ID'],
      },
      {
        key: 'clientSecret',
        label: 'Client secret',
        required: true,
        envVars: ['TIDAL_CLIENT_SECRET'],
      },
      {
        key: 'countryCode',
        label: 'Country',
        required: false,
        helpText: 'Two-letter country code for catalogue lookups. Default AU.',
      },
    ],
  },
  async testConnection({ secrets, request }) {
    await tidalToken(secrets, request)
  },
  async scrapeMediaItem(context) {
    if (context.mediaType !== 'album')
      throw new Error('TIDAL supports albums only')
    const lookup = albumLookup(context)
    const hint =
      lookup?.kind === 'id'
        ? null
        : await musicBrainzStreamingHint(context, 'tidal')
    if (!lookup && !hint)
      throw new ProviderItemNoIdentifierError(
        'TIDAL needs the album UPC from Spotify',
      )
    const countryCode = tidalCountry(context.secrets)
    if (hint) context.recordCatalogueEvidence?.(hint.evidence)
    const token = await tidalToken(context.secrets, context.request)
    const read = async ({
      kind,
      value,
    }: AlbumLookup): Promise<AlbumRead & { raw: unknown }> => {
      const raw = await tidalJson(context.request, token, '/albums', [
        ['countryCode', countryCode],
        [kind === 'id' ? 'filter[id]' : 'filter[barcodeId]', value],
        ['include', 'items'],
      ])
      const document = TidalAlbumsDocumentSchema.parse(raw)
      const found = document.data.filter((album) =>
        kind === 'id'
          ? album.id === value
          : album.attributes.barcodeId &&
            sameBarcode(album.attributes.barcodeId, value),
      )
      return { kind, raw, document, found }
    }
    const hinted = hint ? await read({ kind: 'id', value: hint.id }) : null
    const expectedBarcode =
      musicBrainzBarcode(lookup?.kind === 'upc' ? lookup.value : undefined) ??
      hint?.barcode
    /** Why the album read by the MusicBrainz hint is not that release. */
    const hintMismatch = ({ attributes }: TidalAlbumResource) =>
      !hint
        ? null
        : !albumNameMatches(attributes.title, hint.title)
          ? 'title-mismatch'
          : expectedBarcode &&
              musicBrainzBarcode(attributes.barcodeId) !== expectedBarcode
            ? 'barcode-mismatch'
            : hint.trackCount &&
                attributes.numberOfItems &&
                hint.trackCount !== attributes.numberOfItems
              ? 'track-count-mismatch'
              : null
    const useHint =
      hint &&
      hinted?.found.length === 1 &&
      hinted.found.some((album) => !hintMismatch(album))
    const result = useHint ? hinted : lookup && (await read(lookup))
    const matchedBy = useHint ? 'musicbrainz' : lookup?.kind
    if (!result || !matchedBy) {
      if (hinted?.document.data.length) {
        const [only, ...others] = hinted.found
        recordMatchCandidates(context, {
          reason: !only
            ? 'id-mismatch'
            : others.length
              ? 'several-matches'
              : (hintMismatch(only) ?? 'not-exact'),
          candidates: albumCandidates(context, hinted, hintMismatch),
        })
      }
      throw new ProviderItemNotFoundError(
        'TIDAL has no matching album for the MusicBrainz release',
      )
    }
    const { raw, document, found } = result
    if (!found.length) {
      if (document.data.length)
        recordMatchCandidates(context, {
          reason: result.kind === 'id' ? 'id-mismatch' : 'barcode-mismatch',
          candidates: albumCandidates(context, result),
        })
      throw new ProviderItemNotFoundError(
        lookup?.kind === 'id'
          ? 'TIDAL has no album with this ID'
          : 'TIDAL has no album with this UPC',
      )
    }
    const candidates = found.filter(
      (album) =>
        !context.isRejectedMatch?.({
          referenceType: 'album',
          externalId: album.id,
        }),
    )
    if (!candidates.length) {
      recordMatchCandidates(context, {
        reason: 'rejected-identity',
        candidates: albumCandidates(context, result),
      })
      throw new ProviderItemNotFoundError(
        'The TIDAL album for this UPC was rejected',
      )
    }
    if (candidates.length > 1) {
      recordMatchCandidates(context, {
        reason: 'several-matches',
        candidates: albumCandidates(context, result),
      })
      throw new ProviderItemAmbiguousError(
        'Several TIDAL albums have this UPC; set the TIDAL album ID',
      )
    }
    const [album] = candidates
    if (!album) throw new ProviderItemNotFoundError('No TIDAL album match')
    const pages: unknown[] = []
    const tracks = await albumTracks(
      context,
      token,
      countryCode,
      album,
      includedTracks(document.included),
      pages,
    )
    const url = tidalUrl('album', album)
    const barcode = UpcSchema.safeParse(album.attributes.barcodeId?.trim())
    return {
      payload: JsonValueSchema.parse({
        album: raw,
        ...(useHint ? { catalogue: hint.evidence } : {}),
        ...(pages.length ? { itemPages: pages } : {}),
      }),
      normalized: {
        references: [
          {
            referenceType: 'album',
            externalId: album.id,
            isPrimary: true,
            metadata: {
              url,
              matchedBy,
              ...(album.attributes.barcodeId
                ? { barcodeId: album.attributes.barcodeId }
                : {}),
            },
          },
          ...(barcode.success
            ? [
                {
                  referenceType: 'upc',
                  externalId: barcode.data,
                  isPrimary: false,
                },
              ]
            : []),
        ],
        links: [{ provider: 'tidal', label: 'TIDAL', url }],
        tags: [],
        credits: [],
        tracks: tracks.map((entry, index) =>
          normalizedTrack(album, entry, index),
        ),
        playlists: [],
      },
    }
  },
}
