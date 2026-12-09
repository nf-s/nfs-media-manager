import { z } from 'zod'
import {
  TIDAL_SIMILAR_LIMIT,
  TIDAL_SIMILAR_TRACK_LIMIT,
  TIDAL_SIMILAR_TRACK_PAGES,
  TidalCountryCodeSchema,
  TidalIdSchema,
  TidalSimilarKindSchema,
  TidalSuggestionSchema,
  normalizeSimilarGenres,
  type TidalSimilarKind,
  type TidalSuggestion,
} from '@repo/schemas/tidal'
import {
  TidalSimilarDocumentSchema,
  TIDAL_API_BASE,
  includedAlbums,
  includedArtists,
  includedTracks,
  nextPageCursor,
  tidalCatalogCredits,
  tidalDurationSec,
  tidalJson,
  tidalUrl,
  type TidalAlbumResource,
  type TidalArtistResource,
  type TidalRequest,
  type TidalTrackResource,
} from '@/lib/tidal-api'

export const TidalSimilarLookupSchema = z
  .object({
    countryCode: TidalCountryCodeSchema,
    kind: TidalSimilarKindSchema,
    tidalId: TidalIdSchema,
    /** Reads recorded before tracks were paged followed one page. */
    pages: z.number().int().min(1).max(TIDAL_SIMILAR_TRACK_PAGES).default(1),
  })
  .strict()
export type TidalSimilarLookup = z.input<typeof TidalSimilarLookupSchema>

const relationship = (kind: TidalSimilarKind) =>
  kind === 'album' ? 'similarAlbums' : 'similarTracks'

const similarResourcePath = (kind: TidalSimilarKind, tidalId: string) =>
  `/${kind === 'album' ? 'albums' : 'tracks'}/${tidalId}/relationships/${relationship(kind)}`

/** Provider receipts retain the request URL without its query string. */
export const similarTrackResponseUrl = (tidalId: string) =>
  TIDAL_API_BASE + similarResourcePath('track', tidalId)

const GenreResourceSchema = z.object({
  id: z.string(),
  type: z.literal('genres'),
  attributes: z.object({ genreName: z.string().max(500) }),
})
const GenreRelationshipSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), type: z.literal('genres') }))
    .max(100),
})

function genreNames(
  resource: TidalAlbumResource | TidalTrackResource,
  genres: ReadonlyMap<string, string>,
) {
  const relationship = GenreRelationshipSchema.safeParse(
    resource.relationships?.['genres'],
  )
  return relationship.success
    ? normalizeSimilarGenres(
        relationship.data.data.flatMap(({ id }) => genres.get(id) ?? []),
      )
    : []
}

function artistNames(
  resource: TidalAlbumResource | TidalTrackResource,
  artists: Map<string, TidalArtistResource>,
) {
  const names = (resource.relationships?.artists?.data ?? []).flatMap(
    ({ id }) => {
      const name = artists.get(id)?.attributes.name
      return name ? [name] : []
    },
  )
  return [...new Set(names)].slice(0, 20)
}

function albumSuggestion(
  album: TidalAlbumResource,
  artists: Map<string, TidalArtistResource>,
  genreResources: ReadonlyMap<string, string>,
): TidalSuggestion {
  const genres = genreNames(album, genreResources)
  const credits = tidalCatalogCredits(album, artists)
  return TidalSuggestionSchema.parse({
    tidalId: album.id,
    title: album.attributes.title,
    version: null,
    artists: artistNames(album, artists),
    ...(credits.length ? { artistCredits: credits } : {}),
    code: album.attributes.barcodeId?.trim() || null,
    durationSec: tidalDurationSec(album.attributes.duration),
    releaseDate: album.attributes.releaseDate?.trim() || null,
    url: tidalUrl('album', album),
    ...(genres.length ? { genres } : {}),
  })
}

function trackSuggestion(
  track: TidalTrackResource,
  artists: Map<string, TidalArtistResource>,
  albums: Map<string, TidalAlbumResource>,
  genreResources: ReadonlyMap<string, string>,
): TidalSuggestion {
  const genres = genreNames(track, genreResources)
  const credits = tidalCatalogCredits(track, artists)
  const linkedAlbums = (track.relationships?.albums?.data ?? [])
    .flatMap(({ id }) => {
      const album = albums.get(id)
      return album
        ? [
            {
              id,
              title: album.attributes.title,
              releaseDate: album.attributes.releaseDate ?? null,
              artistCredits: tidalCatalogCredits(album, artists),
            },
          ]
        : []
    })
    .slice(0, 20)
  return TidalSuggestionSchema.parse({
    tidalId: track.id,
    title: track.attributes.title,
    version: track.attributes.version?.trim() || null,
    artists: artistNames(track, artists),
    ...(credits.length ? { artistCredits: credits } : {}),
    ...(linkedAlbums.length ? { linkedAlbums } : {}),
    code: track.attributes.isrc?.trim() || null,
    durationSec: tidalDurationSec(track.attributes.duration),
    releaseDate: null,
    url: tidalUrl('track', track),
    ...(genres.length ? { genres } : {}),
  })
}

/**
 * TIDAL's similar albums or tracks, in TIDAL's order, with their artists. An
 * album's read is one request; a track's follows `pages` pages of 20 (one
 * request each). A later page that fails ends the read with the pages before
 * it, and its error is returned. With `notFoundOn404`, an ID TIDAL does not
 * know throws `ProviderItemNotFoundError`.
 */
export async function lookupTidalSimilar(
  request: TidalRequest,
  token: string,
  input: TidalSimilarLookup,
  options: { notFoundOn404?: boolean } = {},
): Promise<TidalSimilarRead> {
  const { countryCode, kind, tidalId, pages } =
    TidalSimilarLookupSchema.parse(input)
  const name = relationship(kind)
  const params: [string, string][] = [
    ['countryCode', countryCode],
    ['include', `${name},${name}.artists`],
  ]
  const path = similarResourcePath(kind, tidalId)
  const documents = [
    TidalSimilarDocumentSchema.parse(
      await tidalJson(request, token, path, params, options),
    ),
  ]
  const limit =
    kind === 'track' ? Math.min(pages, TIDAL_SIMILAR_TRACK_PAGES) : 1
  const cursors = new Set<string>()
  let laterPageError: unknown = null
  for (
    let cursor = nextPageCursor(documents.at(-1)?.links);
    cursor && documents.length < limit && !cursors.has(cursor);
    cursor = nextPageCursor(documents.at(-1)?.links)
  ) {
    cursors.add(cursor)
    try {
      const document = TidalSimilarDocumentSchema.parse(
        await tidalJson(request, token, path, [
          ...params,
          ['page[cursor]', cursor],
        ]),
      )
      if (!document.data.length) break
      documents.push(document)
    } catch (error) {
      laterPageError = error
      break
    }
  }
  return {
    ...similarSuggestionPages(kind, tidalId, documents),
    pagesRead: documents.length,
    laterPageError,
  }
}

export type TidalSimilarRead = {
  suggestions: TidalSuggestion[]
  /** The page, counted from 1, each suggestion came from. */
  pages: number[]
  pagesRead: number
  /** Why the read stopped before its last page, if it did. */
  laterPageError: unknown
}

/** The suggestions of one stored page of TIDAL's similar items. */
export function similarSuggestions(
  kind: TidalSimilarKind,
  tidalId: string,
  document: z.infer<typeof TidalSimilarDocumentSchema>,
): TidalSuggestion[] {
  return similarSuggestionPages(kind, tidalId, [document]).suggestions
}

/**
 * The suggestions of consecutive pages, numbered across them. The seed's own
 * ID and an ID already listed are skipped.
 */
export function similarSuggestionPages(
  kind: TidalSimilarKind,
  tidalId: string,
  documents: readonly z.infer<typeof TidalSimilarDocumentSchema>[],
): Pick<TidalSimilarRead, 'suggestions' | 'pages'> {
  const limit =
    kind === 'track' ? TIDAL_SIMILAR_TRACK_LIMIT : TIDAL_SIMILAR_LIMIT
  const seen = new Set<string>([tidalId])
  const suggestions: TidalSuggestion[] = []
  const pages: number[] = []
  let offset = 0
  for (const [page, document] of documents.entries()) {
    const artists = includedArtists(document.included)
    const albums = includedAlbums(document.included)
    const tracks = includedTracks(document.included)
    // TIDAL's public token cannot request the genres relationship, but the
    // documented resource can be read if the response already includes it.
    const genres = new Map<string, string>()
    for (const resource of document.included) {
      const genre = GenreResourceSchema.safeParse(resource)
      if (genre.success)
        genres.set(genre.data.id, genre.data.attributes.genreName)
    }
    for (const [index, { id }] of document.data.entries()) {
      if (suggestions.length >= limit) break
      if (seen.has(id)) continue
      seen.add(id)
      const album = kind === 'album' ? albums.get(id) : undefined
      const track = kind === 'track' ? tracks.get(id) : undefined
      const suggestion = album
        ? albumSuggestion(album, artists, genres)
        : track
          ? trackSuggestion(track, artists, albums, genres)
          : null
      if (!suggestion) continue
      suggestions.push({ ...suggestion, catalogPosition: offset + index + 1 })
      pages.push(page + 1)
    }
    offset += document.data.length
  }
  return { suggestions, pages }
}

/** Reads a TIDAL similar read again from its recorded responses. */
export async function replayTidalSimilar(
  steps: readonly { operation: string; args: unknown }[],
  request: TidalRequest,
): Promise<TidalSuggestion[][]> {
  const [step] = steps
  if (steps.length !== 1 || step?.operation !== 'similar')
    throw new Error('Expected one TIDAL similar step')
  const read = await lookupTidalSimilar(
    request,
    'offline-tidal-replay',
    TidalSimilarLookupSchema.parse(step.args),
  )
  return [read.suggestions]
}
