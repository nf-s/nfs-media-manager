import {
  PluginResultSchema,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  scrubText,
  type AlbumCollectionGroup,
  type AlbumReleaseTrackEvidence,
  type MediaProviderPlugin,
  type MediaPluginScrapeContext,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import {
  DISCOGS_API_ORIGIN,
  DiscogsListIdentitySchema,
  DiscogsListSchema,
  discogsListIdFromApiUrl,
  discogsListWebUrl,
  sanitizeDiscogsListBody,
} from '@repo/media-plugin-sdk/local-worker'
import { z } from 'zod'
import { albumNameKey } from '@/lib/album-import-candidates'
import { albumTrackTitleKey } from '@/lib/lastfm-album-matching'
import {
  DiscogsRecordSchema,
  albumProviderDetailBrowseFields,
  albumProviderDetailsMetadata,
} from '@/lib/album-provider-details'
import type { PublicProviderCapturePolicy } from '@/lib/provider-response-history'
import {
  DiscogsReferenceIdSchema,
  albumBarcode,
  albumNameMatches,
  albumNames,
  albumReference,
  requestAlbumJson,
  requireAlbum,
} from './album-provider-helpers'

const IdSchema = z.number().int().positive().safe()
const SearchSchema = z.object({
  pagination: z.object({ items: z.number().int().nonnegative() }).optional(),
  results: z.array(
    z.object({
      id: IdSchema,
      type: z.enum(['master', 'release']),
      title: z.string().min(1),
      master_id: z.number().int().nonnegative().optional(),
      // Shown by Find match only; never fails the scrape's parse.
      year: z.union([z.string(), z.number()]).optional().catch(undefined),
      thumb: z.string().optional().catch(undefined),
    }),
  ),
})

/** The bounded name search the scrape uses, for one Discogs type. */
async function searchDiscogs(
  context: MediaPluginTestContext,
  type: 'master' | 'release',
  terms: Record<string, string>,
) {
  return SearchSchema.parse(
    await discogsRequest(context, 'database/search', {
      type,
      ...terms,
      per_page: '5',
      page: '1',
    }),
  )
}

const DiscogsThumbSchema = z
  .string()
  .url()
  .refine((value) => value.startsWith('https://'))

export const discogsListCapturePolicy: PublicProviderCapturePolicy = (
  url,
  init,
) => {
  const id = discogsListIdFromApiUrl(url)
  if (!id || (init?.method ?? 'GET').toUpperCase() !== 'GET' || init?.body)
    return null
  return {
    sanitizeBody: (body, _contentType, secrets) =>
      sanitizeDiscogsListBody(body, id, secrets),
  }
}

export async function discogsRequest(
  context: MediaPluginTestContext,
  path: string,
  params: Record<string, string> = {},
) {
  const url = new URL(`${DISCOGS_API_ORIGIN}/${path}`)
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value)
  const token = context.secrets['token']?.trim()
  const hasToken = !!token && !/[\r\n]/.test(token)
  const payload = await requestAlbumJson(
    context,
    'Discogs',
    url,
    {
      headers: {
        ...(hasToken ? { Authorization: `Discogs token=${token}` } : {}),
        'User-Agent': 'NfsMediaScraper/0.1',
        Accept: 'application/json',
      },
    },
    undefined,
    hasToken ? undefined : { requireLocalTransport: true },
  )
  if ('message' in payload || 'error' in payload)
    throw new Error('Discogs returned a service error.')
  return payload
}

const fetchDiscogsList: NonNullable<
  MediaProviderPlugin['fetchAlbumCollectionPage']
> = async ({ externalId, page, request, secrets }) => {
  DiscogsReferenceIdSchema.parse(externalId)
  if (page !== 1) throw new Error('Discogs lists have only one page.')
  const payload = await discogsRequest(
    { request, secrets },
    `lists/${externalId}`,
  ).catch((error: unknown) => {
    if (error instanceof SyntaxError)
      throw new Error('Discogs returned invalid list JSON.')
    throw error
  })
  const identity = DiscogsListIdentitySchema.parse(payload)
  if (String(identity.id) !== externalId)
    throw new Error('Discogs returned a different list identifier.')
  if (!identity.public) throw new Error('This Discogs list is private.')
  const list = DiscogsListSchema.parse(payload)
  const sensitiveValues = Object.values(secrets)
    .map((value) => value.trim())
    .filter(Boolean)
  const groups = new Map<string, AlbumCollectionGroup>()
  for (const [index, item] of list.items.entries()) {
    if (item.type !== 'master' && item.type !== 'release') continue
    const id = `${item.type}:${item.id}`
    if (groups.has(id)) continue
    const displayTitle = scrubText(item.display_title, sensitiveValues)
    const separator = displayTitle.indexOf(' - ')
    const artist = separator > 0 ? displayTitle.slice(0, separator).trim() : ''
    const title = separator > 0 ? displayTitle.slice(separator + 3).trim() : ''
    groups.set(id, {
      externalId: id,
      title: artist && title ? title : displayTitle,
      artists: artist && title ? [artist] : [],
      position: index + 1,
      torrents: [],
    })
  }
  return {
    externalId,
    referenceType: 'discogs-list-item',
    name: scrubText(list.name, sensitiveValues),
    sourceUrl: discogsListWebUrl(list.uri, externalId, sensitiveValues),
    page,
    pages: 1,
    groupIds: [...groups.keys()],
    totalGroups: groups.size,
    groups: [...groups.values()],
  }
}

function hasRejectedMaster(
  context: MediaPluginScrapeContext,
  masterId: number | undefined,
) {
  return (
    !!masterId &&
    context.isRejectedMatch?.({
      referenceType: 'master',
      externalId: String(masterId),
    })
  )
}

async function resolveDiscogsReference(
  context: MediaPluginScrapeContext,
): Promise<{
  type: 'master' | 'release'
  id: string
  fromSearch: boolean
  previousSearchMatch?: boolean
}> {
  const reference = albumReference(context, 'discogs', 'master', 'release')
  if (reference)
    return {
      type: reference.referenceType === 'master' ? 'master' : 'release',
      id: DiscogsReferenceIdSchema.parse(reference.externalId),
      fromSearch: false,
      previousSearchMatch: reference.metadata?.['discogsSearchMatch'] === true,
    }
  const isRejected = (item: z.infer<typeof SearchSchema>['results'][number]) =>
    context.isRejectedMatch?.({
      referenceType: item.type,
      externalId: String(item.id),
    }) ||
    (item.type === 'release' && hasRejectedMaster(context, item.master_id))
  const barcode = albumBarcode(context)
  if (barcode) {
    const payload = await discogsRequest(context, 'database/search', {
      type: 'release',
      barcode,
      per_page: '5',
      page: '1',
    })
    const { results, pagination } = SearchSchema.parse(payload)
    const eligible = results.filter((item) => !isRejected(item))
    if (
      eligible.length === 1 &&
      eligible[0]?.type === 'release' &&
      (pagination === undefined || pagination.items === results.length)
    )
      return { type: 'release', id: String(eligible[0].id), fromSearch: true }
    if (!context.media?.title || !context.media.artists.length) {
      if (eligible.length || (pagination && pagination.items > results.length))
        throw new ProviderItemAmbiguousError(
          'Discogs barcode match is ambiguous. Set a master or release ID.',
        )
      throw new ProviderItemNotFoundError('Discogs found no barcode match.')
    }
  }
  const names = albumNames(context)
  for (const type of ['master', 'release'] satisfies Array<
    'master' | 'release'
  >) {
    const { results, pagination } = await searchDiscogs(context, type, {
      artist: names.artist,
      release_title: names.title,
    })
    if (pagination && pagination.items > results.length)
      throw new ProviderItemAmbiguousError(
        'Discogs search exceeds the bounded matching window. Set a master or release ID.',
      )
    const matches = results.filter(
      (item) =>
        item.type === type &&
        !isRejected(item) &&
        albumNameMatches(
          item.title.replace(/ \(\d+\)(?= - )/, ''),
          `${names.artist} - ${names.title}`,
        ),
    )
    if (matches.length === 1 && matches[0])
      return { type, id: String(matches[0].id), fromSearch: true }
    if (matches.length > 1)
      throw new ProviderItemAmbiguousError(
        'Discogs search is ambiguous. Set a master or release ID.',
      )
  }
  throw new ProviderItemNotFoundError('Discogs found no matching album.')
}

function isLargerLaterCompilation(
  context: MediaPluginScrapeContext,
  record: z.infer<typeof DiscogsRecordSchema>,
  release: z.infer<typeof DiscogsRecordSchema>,
) {
  const year = record.year
  if (
    !year ||
    !release.formats?.some((format) =>
      format.descriptions?.some((label) =>
        albumNameMatches(label, 'Compilation'),
      ),
    )
  )
    return false
  const trackCount = record.tracklist?.filter(
    (track) => track.type_ === 'track',
  ).length
  if (!trackCount) return false
  return context.media?.releaseHints?.some(
    (hint) =>
      hint.source === 'spotify' &&
      hint.releaseType === 'album' &&
      albumNameMatches(hint.title, record.title) &&
      hint.year !== undefined &&
      hint.year < year &&
      hint.trackEvidence?.exactSequence &&
      hint.trackEvidence.libraryTracks > 0 &&
      trackCount > 2 * hint.trackEvidence.libraryTracks,
  )
}

function durationSeconds(value: string | undefined) {
  if (!value || !/^\d+:[0-5]\d$/.test(value)) return undefined
  const [minutes, seconds] = value.split(':').map(Number)
  return minutes === undefined || seconds === undefined
    ? undefined
    : minutes * 60 + seconds
}

function comparableTrackRows(record: z.infer<typeof DiscogsRecordSchema>) {
  const rows = record.tracklist?.filter((track) => track.type_ !== 'heading')
  if (
    rows?.every(
      (row) =>
        row.type_ === 'track' &&
        !(Array.isArray(row.sub_tracks) && row.sub_tracks.length > 0),
    )
  )
    return rows
}

function albumIncludesSingle(
  record: z.infer<typeof DiscogsRecordSchema>,
  track: NonNullable<AlbumReleaseTrackEvidence['tracks']>[number],
) {
  const rows = comparableTrackRows(record)
  if (!rows) return false
  const name = albumNameKey(track.title)
  const titles = new Set(
    rows.map((row) => albumNameKey(row.title)).filter(Boolean),
  )
  return (
    name.length > 0 &&
    titles.size >= 5 &&
    rows.some((row) => {
      const seconds = durationSeconds(row.duration)
      return (
        seconds !== undefined &&
        albumNameKey(row.title) === name &&
        Math.abs(seconds - track.durationSec) <= 10
      )
    })
  )
}

function conflictingTrackList(
  library: NonNullable<AlbumReleaseTrackEvidence['tracks']>,
  record: z.infer<typeof DiscogsRecordSchema>,
) {
  const rows = comparableTrackRows(record)
  if (!rows || rows.length < 5 || library.length < 5) return false
  const titles = new Set(library.map((track) => albumNameKey(track.title)))
  if (rows.some((row) => titles.has(albumNameKey(row.title)))) return false
  const names = new Set(library.map((track) => albumTrackTitleKey(track.title)))
  const sharedNames = new Set(
    rows
      .map((row) => albumTrackTitleKey(row.title))
      .filter((name) => names.has(name)),
  )
  // Several mixes of one song count as one shared title.
  if (sharedNames.size * 2 >= Math.min(rows.length, library.length))
    return false

  const durations: number[] = []
  for (const row of rows) {
    const seconds = durationSeconds(row.duration)
    if (!seconds) return false
    durations.push(seconds)
  }
  // Match durations without assuming the same language, order, or number of bonus tracks.
  const libraryTimes = library
    .map((track) => track.durationSec)
    .sort((a, b) => a - b)
  const sourceTimes = durations.sort((a, b) => a - b).values()
  let source = sourceTimes.next()
  let matches = 0
  for (const seconds of libraryTimes) {
    while (!source.done && source.value < seconds - 10)
      source = sourceTimes.next()
    if (source.done) break
    if (source.value <= seconds + 10) {
      matches += 1
      source = sourceTimes.next()
    }
  }
  return matches * 2 < Math.min(durations.length, library.length)
}

const physicalFormats = new Set(['vinyl', 'cd', 'cassette'])
const fullReleaseDate = z.iso.date()

function conflictingPhysicalEdition(
  library: NonNullable<AlbumReleaseTrackEvidence['tracks']>,
  spotifyDay: string | undefined,
  release: z.infer<typeof DiscogsRecordSchema>,
) {
  const nativeDay = fullReleaseDate.safeParse(release.released).data
  if (
    !nativeDay ||
    !fullReleaseDate.safeParse(spotifyDay).success ||
    nativeDay === spotifyDay
  )
    return false
  if (
    !release.formats?.some((format) =>
      physicalFormats.has(albumNameKey(format.name)),
    )
  )
    return false
  const rows = comparableTrackRows(release)
  if (!rows || rows.length < 5 || rows.length !== library.length) return false
  const names = library.map((track) => albumNameKey(track.title))
  if (names.includes('') || new Set(names).size !== names.length) return false

  return rows.every((row, index) => {
    const expected = library[index]
    const seconds = durationSeconds(row.duration)
    return (
      !!expected &&
      !!seconds &&
      Number.isFinite(seconds) &&
      albumNameKey(row.title) === names[index] &&
      seconds - expected.durationSec >= 60 &&
      seconds >= expected.durationSec * 1.3
    )
  })
}

const extendedMixSuffix =
  /(?:\(extended mix\)|\[extended mix\]|\s[-–—]\s+extended mix)\s*$/i

function conflictingExtendedMixProgram(
  library: NonNullable<AlbumReleaseTrackEvidence['tracks']>,
  record: z.infer<typeof DiscogsRecordSchema>,
) {
  const rows = comparableTrackRows(record)
  if (!rows || rows.length < 4 || rows.length !== library.length) return false

  const durations = new Map<string, number>()
  for (const track of library) {
    const title = albumTrackTitleKey(track.title)
    if (!title || durations.has(title) || /\bextended\b/i.test(track.title))
      return false
    durations.set(title, track.durationSec)
  }

  return rows.every((row) => {
    if (!extendedMixSuffix.test(row.title)) return false
    const title = albumTrackTitleKey(row.title)
    const original = durations.get(title)
    const extended = durationSeconds(row.duration)
    if (!original || !extended || !Number.isFinite(extended)) return false
    durations.delete(title)
    // A whole program of extended mixes is different from a timing variant.
    return extended - original >= 90 && extended >= original * 1.4
  })
}

export const discogsPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'discogs',
    displayName: 'Discogs',
    description:
      'Album metadata and single-release community ratings (no versions fanout)',
    siteUrl: 'https://www.discogs.com',
    sourceNavigation: {
      collectionUrlTemplate: 'https://www.discogs.com/lists/{name}/{id}',
    },
    mediaTypes: ['album'],
    identifierTypes: ['master', 'release', 'upc'],
    supportsNameLookup: true,
    albumReleaseHints: true,
    localWorkerDefaultMode: 'local',
    localWorker: {
      origin: DISCOGS_API_ORIGIN,
      paths: [
        '/database/search',
        '/masters/{id}',
        '/releases/{id}',
        '/artists/{id}',
        '/lists/{id}',
      ],
      discogsListRedaction: true,
      credentialHeaders: ['authorization', 'user-agent'],
      queryParameters: [
        'type',
        'q',
        'barcode',
        'artist',
        'release_title',
        'per_page',
        'page',
      ],
    },
    rateLimit: { maxConcurrent: 1, minTimeMs: 1050 },
    secrets: [
      {
        key: 'token',
        label: 'User Token',
        required: true,
        envVars: ['DISCOGS_TOKEN'],
      },
    ],
    browseFields: [
      ...albumProviderDetailBrowseFields.discogs,
      {
        key: 'plugin.discogs.ratingScope',
        label: 'Discogs rating scope',
        type: 'text',
        filterable: true,
      },
    ],
  },
  fetchAlbumCollectionPage: fetchDiscogsList,
  async searchMatchCandidates(context) {
    if (context.mediaType !== 'album')
      throw new Error('Discogs scraping only supports albums.')
    const artist = context.media.artists.find((name) => name.trim())?.trim()
    const terms: Record<string, string> =
      context.query === undefined && artist
        ? { artist, release_title: context.media.title.trim() }
        : { q: context.query ?? context.media.title }
    const candidates = []
    for (const type of ['master', 'release'] satisfies Array<
      'master' | 'release'
    >) {
      const { results } = await searchDiscogs(context, type, terms)
      for (const item of results) {
        if (item.type !== type) continue
        // Discogs titles read "Artist - Title".
        const separator = item.title.indexOf(' - ')
        const artistName =
          separator > 0 ? item.title.slice(0, separator).trim() : ''
        const title =
          separator > 0 ? item.title.slice(separator + 3).trim() : ''
        const thumb = DiscogsThumbSchema.safeParse(item.thumb)
        candidates.push({
          referenceType: type,
          externalId: String(item.id),
          title: (artistName && title) || item.title,
          subtitle: (title && artistName) || undefined,
          releaseDate:
            item.year === undefined
              ? undefined
              : String(item.year).trim() || undefined,
          artworkUrl: thumb.success ? thumb.data : undefined,
          url: `https://www.discogs.com/${type}/${item.id}`,
        })
      }
    }
    return candidates
  },
  async scrapeMediaItem(context) {
    requireAlbum(context, 'Discogs')
    const reference = await resolveDiscogsReference(context)
    const payload = await discogsRequest(
      context,
      `${reference.type === 'master' ? 'masters' : 'releases'}/${reference.id}`,
    )
    const record = DiscogsRecordSchema.parse(payload)
    if (String(record.id) !== reference.id)
      throw new Error('Discogs returned a different identifier.')
    if (
      reference.fromSearch &&
      reference.type === 'release' &&
      hasRejectedMaster(context, record.master_id)
    )
      throw new ProviderItemAmbiguousError(
        'This Discogs edition belongs to a rejected master. Review the edition before selecting it.',
      )
    let releasePayload = reference.type === 'release' ? payload : undefined
    if (reference.type === 'master') {
      if (!record.main_release)
        throw new Error('Discogs master is missing its main release.')
      if (
        context.isRejectedMatch?.({
          referenceType: 'release',
          externalId: String(record.main_release),
        })
      )
        throw new ProviderItemAmbiguousError(
          'This Discogs master uses a main release already rejected for this album. Select a different edition.',
        )
      releasePayload = await discogsRequest(
        context,
        `releases/${record.main_release}`,
      )
    }
    const release = DiscogsRecordSchema.parse(releasePayload)
    if (
      reference.type === 'master' &&
      (release.id !== record.main_release ||
        (release.master_id !== undefined && release.master_id !== record.id))
    )
      throw new Error('Discogs returned an unrelated main release.')
    if (
      reference.fromSearch &&
      isLargerLaterCompilation(context, record, release)
    )
      throw new ProviderItemAmbiguousError(
        'This later Discogs compilation has more than twice the tracks on the library album. Review its contents before selecting it.',
      )
    const spotifyHint = context.media?.releaseHints?.find(
      (hint) =>
        hint.source === 'spotify' &&
        hint.trackEvidence?.exactSequence &&
        hint.trackEvidence.tracks?.length === hint.trackEvidence.libraryTracks,
    )
    const tracks = spotifyHint?.trackEvidence?.tracks
    if (reference.fromSearch && tracks) {
      const single =
        spotifyHint?.releaseType === 'single' && tracks.length === 1
          ? tracks[0]
          : undefined
      if (
        single &&
        release.formats?.some((format) =>
          format.descriptions?.some((label) =>
            albumNameMatches(label, 'Album'),
          ),
        ) &&
        albumIncludesSingle(record, single) &&
        (reference.type === 'release' || albumIncludesSingle(release, single))
      )
        throw new ProviderItemAmbiguousError(
          'This Discogs album includes the library’s one-track single alongside other recordings. Review the release scope.',
        )
      if (
        reference.type === 'release' &&
        conflictingPhysicalEdition(tracks, spotifyHint?.releaseDate, release)
      )
        throw new ProviderItemAmbiguousError(
          'Every track on this separately dated physical release runs substantially longer than the matching library recording. Review the edition.',
        )
      if (
        conflictingTrackList(tracks, record) &&
        (reference.type === 'release' || conflictingTrackList(tracks, release))
      )
        throw new ProviderItemAmbiguousError(
          'The Discogs track titles and durations conflict with the verified library album. Review this match.',
        )
      if (
        conflictingExtendedMixProgram(tracks, record) &&
        (reference.type === 'release' ||
          conflictingExtendedMixProgram(tracks, release))
      )
        throw new ProviderItemAmbiguousError(
          'The Discogs release contains substantially longer extended mixes for every verified track. Review this match.',
        )
    }
    const rating = release.community?.rating
    const have = release.community?.have
    const want = release.community?.want
    const storedPayload =
      reference.type === 'master'
        ? { master: payload, mainRelease: releasePayload }
        : { release: payload }
    const metadata = albumProviderDetailsMetadata('discogs', storedPayload)
    return PluginResultSchema.parse({
      payload: storedPayload,
      normalized: {
        mediaPatch: {
          artworkUrl:
            record.images?.find((image) => image.type === 'primary')?.uri ??
            record.images?.[0]?.uri,
          metadata: {
            ...metadata,
            browse: {
              ...metadata.browse,
              ...(rating
                ? {
                    ratingDiscogsValue: rating.average,
                    ratingDiscogsVotes: rating.count,
                  }
                : {}),
              ...(have === undefined || want === undefined
                ? {}
                : { popularityDiscogs: have + want }),
              'plugin.discogs.ratingScope':
                reference.type === 'master'
                  ? `Main release ${release.id} only`
                  : `Release ${release.id} only`,
            },
          },
        },
        references: [
          {
            referenceType: reference.type,
            externalId: String(record.id),
            isPrimary: true,
            ...((reference.fromSearch || reference.previousSearchMatch) && {
              metadata: { discogsSearchMatch: true },
            }),
          },
        ],
        links: [
          {
            provider: 'discogs',
            label: 'Discogs',
            url: `https://www.discogs.com/${reference.type}/${record.id}`,
          },
        ],
        tags: [
          ...(record.genres ?? []).map((name) => ({
            name,
            kind: 'genre',
            source: 'discogs',
            rawName: name,
          })),
          ...(record.styles ?? []).map((name) => ({
            name,
            kind: 'style',
            source: 'discogs',
            rawName: name,
          })),
        ],
        tracks: (record.tracklist ?? [])
          .filter((track) => track.type_ === 'track')
          .map((track, index) => ({
            title: track.title,
            position: index + 1,
            durationSec: durationSeconds(track.duration),
          })),
      },
    })
  },
}
