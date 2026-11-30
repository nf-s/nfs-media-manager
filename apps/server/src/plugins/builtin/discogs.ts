import {
  JsonValueSchema,
  PluginResultSchema,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  scrubText,
  type AlbumCollectionGroup,
  type AlbumReleaseTrackEvidence,
  type JsonValue,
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
  AlbumCountSchema,
  AlbumHttpUrlSchema,
  DiscogsReferenceIdSchema,
  albumBarcode,
  albumNameMatches,
  albumNames,
  albumReference,
  requestAlbumJson,
  requireAlbum,
} from './album-provider-helpers'
import {
  discogsCatalogueSnapshot,
  readDiscogsBarcodeCatalogue,
  readDiscogsCatalogue,
  type DiscogsCatalogueRecord,
} from './discogs-catalogue'
import { resolveMusicBrainzCatalogue } from './musicbrainz-catalogue'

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

type DiscogsScrapeReference = {
  type: 'master' | 'release'
  id: string
  fromSearch: boolean
  previousSearchMatch?: boolean
  catalogueIdentity?: { snapshot: DiscogsCatalogueRecord; evidence: JsonValue }
}

const DiscogsMasterRelationSchema = z.object({
  type: z.literal('discogs'),
  'type-id': z.literal('99e550f3-5ab4-3110-b5b9-fe01d970b126'),
  'target-type': z.literal('url'),
  direction: z.literal('forward'),
  ended: z.literal(false),
  end: z.null().optional(),
  url: z.object({ resource: AlbumHttpUrlSchema }),
})
const MusicBrainzRelationsSchema = z.object({ relations: z.array(z.unknown()) })
const DiscogsBarcodeIdentifiersSchema = z.object({
  identifiers: z.array(
    z.object({ type: z.string().nullish(), value: z.string().nullish() }),
  ),
})

function discogsNamesMatch(
  context: MediaPluginScrapeContext,
  record: DiscogsCatalogueRecord['record'],
) {
  const title = context.media?.title.trim()
  const artist = context.media?.artists.find((name) => name.trim())?.trim()
  return Boolean(
    title &&
    artist &&
    albumNameMatches(record.title, title) &&
    record.artists.some(({ name }) =>
      albumNameMatches(name.replace(/ \(\d+\)$/, ''), artist),
    ),
  )
}

async function resolveDiscogsMasterFromGroup(
  context: MediaPluginScrapeContext,
  signal: AbortSignal,
): Promise<DiscogsScrapeReference | undefined> {
  const match = await resolveMusicBrainzCatalogue(context)
  if (!match || signal.aborted) return undefined
  const relations =
    MusicBrainzRelationsSchema.safeParse(match.group).data?.relations ?? []
  const masters = new Map<string, JsonValue>()
  for (const relation of relations) {
    const valid = DiscogsMasterRelationSchema.safeParse(relation).data
    if (!valid) continue
    const url = new URL(valid.url.resource)
    if (
      !['discogs.com', 'www.discogs.com'].includes(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      continue
    const id = DiscogsReferenceIdSchema.safeParse(
      /^\/master\/([1-9]\d*)(?:-[^/]+)?\/?$/.exec(url.pathname)?.[1],
    ).data
    if (id) masters.set(id, JsonValueSchema.parse(relation))
  }
  if (masters.size !== 1) return undefined
  const selected = masters.entries().next()
  if (selected.done) return undefined
  const [id, relation] = selected.value
  if (context.isRejectedMatch?.({ referenceType: 'master', externalId: id }))
    return undefined
  const snapshot = await readDiscogsCatalogue('master', id, signal)
  if (!snapshot || !discogsNamesMatch(context, snapshot.record))
    return undefined
  return {
    type: 'master',
    id,
    fromSearch: true,
    catalogueIdentity: {
      snapshot,
      evidence: {
        provider: 'musicbrainz',
        revision: match.revision,
        snapshotDate: match.snapshotDate,
        matchedBy: match.matchedBy,
        releaseGroupId: match.groupId,
        group: match.group,
        relation,
      },
    },
  }
}

async function resolveDiscogsReleaseFromBarcode(
  context: MediaPluginScrapeContext,
  barcode: string,
  signal: AbortSignal,
): Promise<DiscogsScrapeReference | undefined> {
  const index = await readDiscogsBarcodeCatalogue(barcode, signal)
  if (!index) return undefined
  const ids = index.releaseIds.filter(
    (id) =>
      !context.isRejectedMatch?.({ referenceType: 'release', externalId: id }),
  )
  if (!ids.length || ids.length > 5) return undefined
  const matches: DiscogsCatalogueRecord[] = []
  for (const id of ids) {
    const snapshot = await readDiscogsCatalogue('release', id, signal)
    if (!snapshot) return undefined
    const identifiers = DiscogsBarcodeIdentifiersSchema.safeParse(snapshot.raw)
      .data?.identifiers
    if (!identifiers) return undefined
    const exactBarcode = identifiers.some(
      ({ type, value }) =>
        type?.toLowerCase() === 'barcode' &&
        !!value &&
        /^[\d\s.-]+$/.test(value) &&
        value.replace(/\D/g, '') === barcode,
    )
    if (
      exactBarcode &&
      !hasRejectedMaster(context, snapshot.record.master_id) &&
      discogsNamesMatch(context, snapshot.record)
    )
      matches.push(snapshot)
    if (matches.length > 1) return undefined
  }
  const snapshot = matches[0]
  if (!snapshot) return undefined
  return {
    type: 'release',
    id: snapshot.id,
    fromSearch: true,
    catalogueIdentity: {
      snapshot,
      evidence: { ...index, matchedBy: 'barcode' },
    },
  }
}

async function resolveDiscogsReference(
  context: MediaPluginScrapeContext,
  signal: AbortSignal | undefined,
): Promise<DiscogsScrapeReference> {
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
  if (signal && !barcode) {
    const catalogueReference = await resolveDiscogsMasterFromGroup(
      context,
      signal,
    )
    if (catalogueReference) return catalogueReference
  }
  if (barcode) {
    if (signal) {
      const catalogueReference = await resolveDiscogsReleaseFromBarcode(
        context,
        barcode,
        signal,
      )
      if (catalogueReference) return catalogueReference
    }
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

const PreviousDiscogsDetailsSchema = z.object({
  facts: z.array(z.object({ label: z.string(), value: z.string() })),
})

function retainedCommunity(
  catalogue: MediaPluginScrapeContext['albumCatalogue'],
  releaseId: string,
) {
  if (
    !catalogue?.hasDiscogsCommunity ||
    catalogue.communityReleaseId !== releaseId
  )
    return undefined
  const details = PreviousDiscogsDetailsSchema.safeParse(
    catalogue.previousDetails,
  )
  if (!details.success) return undefined
  const count = (label: string) => {
    const value = details.data.facts.find((fact) => fact.label === label)?.value
    return AlbumCountSchema.safeParse(value).data
  }
  const have = count('Have (release)')
  const want = count('Want (release)')
  return {
    ...(have === undefined ? {} : { have }),
    ...(want === undefined ? {} : { want }),
  }
}

function catalogueRecordEvidence({
  kind,
  id,
  sourceUrl,
  rowGroup,
  raw,
}: DiscogsCatalogueRecord) {
  return { kind, id, sourceUrl, rowGroup, raw }
}

function discogsAlbumReader(
  context: MediaPluginScrapeContext,
  reference: DiscogsScrapeReference,
  signal: AbortSignal | undefined,
) {
  const catalogue = context.albumCatalogue
  const selected: ReturnType<typeof catalogueRecordEvidence>[] = []
  const missingFields = new Set<string>(
    reference.fromSearch && !reference.catalogueIdentity ? ['identity'] : [],
  )
  let community: ReturnType<typeof retainedCommunity>
  let communityReleaseId: string | undefined

  function noteCoverage(
    kind: 'master' | 'release',
    id: string,
    fields: Iterable<string>,
  ) {
    const missing = [...fields]
    for (const field of missing) missingFields.add(field)
    context.recordCatalogueEvidence?.({
      ...discogsCatalogueSnapshot,
      kind,
      id,
      missingFields: missing,
    })
  }

  async function live(
    type: 'master' | 'release',
    id: string,
    mainRelease: boolean,
  ) {
    const payload = await discogsRequest(context, `${type}s/${id}`)
    const record = DiscogsRecordSchema.parse(payload)
    if (String(record.id) !== id)
      throw new Error(
        mainRelease
          ? 'Discogs returned an unrelated main release.'
          : 'Discogs returned a different identifier.',
      )
    return { payload, record }
  }

  async function read(
    type: 'master' | 'release',
    id: string,
    options: { artwork?: boolean; masterId?: number } = {},
  ) {
    const mainRelease = options.masterId !== undefined
    if (!catalogue || !signal) return live(type, id, mainRelease)
    const foundIdentity = reference.catalogueIdentity
    const supplied =
      foundIdentity?.snapshot.kind === type && foundIdentity.snapshot.id === id
        ? foundIdentity
        : undefined
    const snapshot =
      supplied?.snapshot ?? (await readDiscogsCatalogue(type, id, signal))
    if (snapshot) {
      const record = catalogueRecordEvidence(snapshot)
      selected.push(record)
      context.recordCatalogueEvidence?.({
        ...discogsCatalogueSnapshot,
        record,
        ...(supplied && { identity: supplied.evidence }),
      })
    }
    const source = snapshot?.record
    if (!source || (mainRelease && source.master_id !== options.masterId)) {
      noteCoverage(type, id, [type])
      return live(type, id, mainRelease)
    }

    const wanted = new Set<string>()
    if (options.artwork && !catalogue.hasArtwork) wanted.add('artwork')
    if (!source.genres?.length) wanted.add('genres')
    if (type === 'release') {
      if (!catalogue.hasDiscogsCommunity || catalogue.communityReleaseId !== id)
        wanted.add('community')
      if (
        !source.tracklist?.some(
          (track) => track.type_ === 'track' || track.type_ === 'index',
        )
      )
        wanted.add('tracklist')
      if (!source.country?.trim()) wanted.add('releaseCountry')
      if (!source.year) wanted.add('releaseDate')
      if (!source.formats?.length) wanted.add('formats')
      if (!source.labels?.length) wanted.add('labels')
    }
    if (!wanted.size) {
      if (type === 'release') {
        community = retainedCommunity(catalogue, id)
        communityReleaseId = community && id
      }
      return {
        payload: cataloguePayload({
          ...source,
          ...(community ? { community } : {}),
        }),
        record: source,
      }
    }

    noteCoverage(type, id, wanted)
    const fetched = await live(type, id, mainRelease)
    const latest = fetched.record
    if (
      (type === 'master' && source.main_release !== latest.main_release) ||
      (type === 'release' &&
        source.master_id !== latest.master_id &&
        latest.master_id !== undefined)
    ) {
      noteCoverage(type, id, ['editionIdentity'])
      return fetched
    }
    const record = DiscogsRecordSchema.parse({
      ...fetched.payload,
      ...source,
      ...(wanted.has('genres') && { genres: latest.genres }),
      ...(wanted.has('tracklist') && { tracklist: latest.tracklist }),
      ...(wanted.has('releaseCountry') && { country: latest.country }),
      ...(wanted.has('releaseDate') && {
        released: latest.released,
        year: latest.year,
      }),
      ...(wanted.has('formats') && { formats: latest.formats }),
      ...(wanted.has('labels') && { labels: latest.labels }),
    })
    return {
      payload: cataloguePayload({ ...fetched.payload, ...record }),
      record,
    }
  }

  function evidence() {
    return (
      catalogue && {
        ...discogsCatalogueSnapshot,
        mode: missingFields.size ? 'mixed' : 'snapshot',
        missingFields: [...missingFields],
        records: selected,
        ...(reference.catalogueIdentity && {
          identity: reference.catalogueIdentity.evidence,
        }),
        ...(community && communityReleaseId
          ? {
              retainedCommunity: {
                releaseId: communityReleaseId,
                ...community,
              },
            }
          : {}),
      }
    )
  }

  return { read, evidence }
}

function cataloguePayload(data: unknown) {
  return z
    .record(z.string(), JsonValueSchema)
    .parse(JSON.parse(JSON.stringify(data)))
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
    const signal = context.albumCatalogue && AbortSignal.timeout(6500)
    const reference = await resolveDiscogsReference(context, signal)
    const reader = discogsAlbumReader(context, reference, signal)
    const { payload, record } = await reader.read(
      reference.type,
      reference.id,
      { artwork: true },
    )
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
      releasePayload = (
        await reader.read('release', String(record.main_release), {
          masterId: record.id,
        })
      ).payload
    }
    const release = DiscogsRecordSchema.parse(releasePayload)
    if (
      reference.type === 'master' &&
      (release.id !== record.main_release ||
        (release.master_id !== undefined && release.master_id !== record.id))
    )
      throw new Error('Discogs returned an unrelated main release.')
    const albumTracks = record.tracklist ?? release.tracklist
    const albumTrackRecord =
      record.tracklist === undefined && context.albumCatalogue
        ? { ...record, tracklist: albumTracks }
        : record
    if (
      reference.fromSearch &&
      isLargerLaterCompilation(context, albumTrackRecord, release)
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
        albumIncludesSingle(albumTrackRecord, single) &&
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
        conflictingTrackList(tracks, albumTrackRecord) &&
        (reference.type === 'release' || conflictingTrackList(tracks, release))
      )
        throw new ProviderItemAmbiguousError(
          'The Discogs track titles and durations conflict with the verified library album. Review this match.',
        )
      if (
        conflictingExtendedMixProgram(tracks, albumTrackRecord) &&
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
    const catalogue = reader.evidence()
    return PluginResultSchema.parse({
      payload: catalogue ? { ...storedPayload, catalogue } : storedPayload,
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
        tracks: (
          (context.albumCatalogue ? albumTracks : record.tracklist) ?? []
        )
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
