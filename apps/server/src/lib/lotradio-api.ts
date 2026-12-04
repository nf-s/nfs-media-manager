import { z } from 'zod'
import {
  ProviderRequestError,
  isProviderItemNotFoundError,
} from '@repo/media-plugin-sdk'
import { MixIdSchema, MixShowIdSchema } from '@repo/schemas/subscriptions'
import { lotRadioTracklistText } from './mix-description'
import {
  distinctNames,
  type MixStationAdapter,
  type StationEpisode,
  type StationFeedEntry,
  type StationRequest,
  type StationShow,
} from './mix-station'

const LOT_RADIO_URL = 'https://www.thelotradio.com'
const INDEX_URL = `${LOT_RADIO_URL}/the-index`
/** The largest page the index's `getEpisodes` action serves. */
export const LOT_RADIO_PAGE_SIZE = 100
/** Bound the number of detail requests before a recent page checkpoints. */
export const LOT_RADIO_RECENT_PAGE_SIZE = 20
const RECENT_DETAIL_CURSOR = 'recent-details:'
/** `recent` reads this far before `since` for sessions edited after they aired. */
const RECENT_MARGIN_MS = 14 * 24 * 60 * 60 * 1000
const IMAGE_PARAMS = { w: '800', fm: 'jpg', q: '80' }

type LotRadioOrder = 'date:asc' | 'date:desc'

const DateSchema = z.string().datetime({ offset: true })
const ImageSchema = z.object({ url: z.string().nullish() }).nullish()
const NamedListSchema = z
  .object({
    items: z
      .array(z.object({ name: z.string().nullish() }).nullable())
      .default([]),
  })
  .nullish()

type RichTextNode = {
  nodeType: string
  value?: string
  content?: RichTextNode[]
}

const RichTextNodeSchema: z.ZodType<RichTextNode> = z.lazy(() =>
  z.object({
    nodeType: z.string(),
    value: z.string().optional(),
    content: z.array(RichTextNodeSchema).optional(),
  }),
)
const DescriptionSchema = z
  .union([z.string(), z.object({ json: RichTextNodeSchema })])
  .nullish()
  .catch(null)

const ShowSchema = z.object({
  sys: z.object({ id: z.string() }),
  name: z.string().nullish(),
  slug: z.string().nullish(),
  photo: ImageSchema,
  genres: NamedListSchema,
  artists: NamedListSchema,
})

const ItemSchema = z.object({
  sys: z.object({ id: z.string() }),
  title: z.string().nullish(),
  slug: z.string().nullish(),
  description: DescriptionSchema,
  /** The scheduled start. */
  date: DateSchema.nullish(),
  startTimestamp: DateSchema.nullish(),
  endTimestamp: DateSchema.nullish(),
  transcodedFile: z
    .object({ hls: z.string().url().nullish().catch(null) })
    .nullish(),
  tracklist: z
    .array(
      z
        .object({ artist: z.string().nullish(), title: z.string().nullish() })
        .nullable(),
    )
    .nullish(),
  image: ImageSchema,
  thumbnailsCollection: z
    .object({ items: z.array(ImageSchema).default([]) })
    .nullish(),
  genres: NamedListSchema,
  artists: NamedListSchema,
  show: ShowSchema.nullish(),
})
type LotRadioItem = z.infer<typeof ItemSchema>

export const LotRadioEpisodePageSchema = z.object({
  items: z.array(ItemSchema).default([]),
  total: z.number().int().nonnegative().nullish(),
  pages: z.object({ next: z.string().min(1).nullish() }).nullish(),
})
type LotRadioEpisodePage = z.infer<typeof LotRadioEpisodePageSchema>

/** `(0,t.createServerReference)("<id>",t.callServer,void 0,t.findSourceMapURL,"getEpisodes")` */
export const lotRadioActionReference =
  /createServerReference\)?\(\s*"([0-9a-f]{40,42})"\s*,[^()"]*"getEpisodes"\s*\)/
const SCRIPT_SRC = /<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"/g
const CHUNK_PATH = /\/_next\/static\/[A-Za-z0-9/_.~-]+\.js/g

/**
 * The chunks that may hold the action reference: the page's script tags last
 * first, since the page's own chunks follow the shared ones, then the chunks
 * named only in the inline flight data.
 */
export function lotRadioChunkPaths(html: string): string[] {
  const listed = [...html.matchAll(SCRIPT_SRC)].map((match) => match[1] ?? '')
  const named = [...html.matchAll(CHUNK_PATH)].map((match) => match[0])
  return [...new Set([...listed.reverse(), ...named])].filter(Boolean)
}

async function responseText(response: Response, what: string) {
  if (!response.ok)
    throw new Error(`The Lot Radio ${what} failed (HTTP ${response.status})`)
  return response.text()
}

/** The id of the index's `getEpisodes` server action, which changes with each deployment of the site. */
async function discoverAction(request: StationRequest): Promise<string> {
  const html = await responseText(await request(INDEX_URL), 'index page')
  for (const path of lotRadioChunkPaths(html)) {
    const chunk = await responseText(
      await request(new URL(path, LOT_RADIO_URL)),
      'script chunk',
    )
    const id = lotRadioActionReference.exec(chunk)?.[1]
    if (id) return id
  }
  throw new Error('The Lot Radio index no longer names its episode action')
}

/**
 * The JSON rows of a React flight response, with the references this action's
 * data can hold resolved: escaped `$` strings, dates, omitted values and long
 * strings sent as separate text rows.
 */
export function lotRadioFlightFrames(text: string) {
  const bytes = Buffer.from(text, 'utf8')
  const texts = new Map<string, string>()
  const rows: { id: string; json: string }[] = []
  let at = 0
  while (at < bytes.length) {
    const newline = bytes.indexOf(0x0a, at)
    const lineEnd = newline < 0 ? bytes.length : newline
    const colon = bytes.indexOf(0x3a, at)
    const id = colon < 0 ? '' : bytes.toString('utf8', at, colon)
    if (colon < 0 || colon > lineEnd || !/^[0-9a-f]+$/.test(id)) {
      at = lineEnd + 1
      continue
    }
    // A text row is `<id>:T<hex byte length>,<text>` with no terminator.
    const comma = bytes.indexOf(0x2c, colon)
    const length =
      bytes[colon + 1] === 0x54 && comma > colon
        ? Number.parseInt(bytes.toString('utf8', colon + 2, comma), 16)
        : Number.NaN
    if (Number.isSafeInteger(length) && length >= 0) {
      texts.set(id, bytes.toString('utf8', comma + 1, comma + 1 + length))
      at = comma + 1 + length
      continue
    }
    rows.push({ id, json: bytes.toString('utf8', colon + 1, lineEnd) })
    at = lineEnd + 1
  }
  return { rows, texts }
}

export function lotRadioFlightRows(text: string): unknown[] {
  const { rows, texts } = lotRadioFlightFrames(text)
  const revive = (_key: string, value: unknown): unknown => {
    if (typeof value !== 'string' || !value.startsWith('$')) return value
    if (value.startsWith('$$')) return value.slice(1)
    if (value === '$undefined') return undefined
    if (value.startsWith('$D')) return value.slice(2)
    return texts.get(value.slice(1)) ?? value
  }
  return rows.flatMap((row) => {
    try {
      return [JSON.parse(row.json, revive)]
    } catch {
      return []
    }
  })
}

function dataRow(text: string): unknown {
  return lotRadioFlightRows(text).find(
    (row) =>
      typeof row === 'object' &&
      row !== null &&
      'items' in row &&
      Array.isArray(row.items),
  )
}

/**
 * One page through the action, or null when the action is unknown to the site
 * or answers without data. Failures the request gate put a backoff on, and
 * rate limits, cooldowns and denials, are thrown.
 */
async function postPage(
  request: StationRequest,
  action: string,
  order: LotRadioOrder,
  cursor: string | null,
  limit: number,
): Promise<unknown> {
  const query = {
    limit,
    ...(cursor === null ? {} : { cursor }),
    order,
    filters: {},
    staffChoice: false,
  }
  let response: Response
  try {
    response = await request(INDEX_URL, {
      method: 'POST',
      headers: {
        accept: 'text/x-component',
        'content-type': 'text/plain;charset=UTF-8',
        'next-action': action,
      },
      body: JSON.stringify([query]),
    })
  } catch (error) {
    if (
      error instanceof ProviderRequestError &&
      error.code === 'request-failed' &&
      error.retryAt === null
    )
      return null
    throw error
  }
  if (!response.ok) return null
  return dataRow(await response.text()) ?? null
}

/** An absolute web address, or null for anything else. */
function httpUrl(value: string | null | undefined): URL | null {
  if (!value) return null
  let url: URL
  try {
    url = new URL(value.startsWith('//') ? `https:${value}` : value)
  } catch {
    return null
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : null
}

/** An absolute image URL; Contentful images are asked for at a fixed JPEG size. */
function imageUrl(value: string | null | undefined): string | null {
  const url = httpUrl(value)
  if (!url) return null
  if (url.hostname === 'images.ctfassets.net')
    for (const [key, param] of Object.entries(IMAGE_PARAMS))
      url.searchParams.set(key, param)
  return url.toString()
}

function names(list: z.infer<typeof NamedListSchema>) {
  return distinctNames((list?.items ?? []).map((entry) => entry?.name))
}

function richText(node: RichTextNode): string {
  if (node.nodeType === 'text') return node.value ?? ''
  const contents = (node.content ?? []).map(richText).join('')
  return /^(?:paragraph|heading-\d|list-item)$/.test(node.nodeType)
    ? `${contents}\n`
    : contents
}

function descriptionText(description: z.infer<typeof DescriptionSchema>) {
  if (typeof description === 'string') return description.trim()
  return description ? richText(description.json).trim() : ''
}

const commonGenres = [
  'Acid',
  'Ambient',
  'Bass',
  'Breakbeat',
  'Disco',
  'Downtempo',
  'Drum & Bass',
  'Dub',
  'Dubstep',
  'Electro',
  'Electronica',
  'Experimental',
  'Funk',
  'Garage',
  'Hip-Hop',
  'House',
  'Jazz',
  'Jungle',
  'Reggae',
  'Rhythm and Blues',
  'Rock and Roll',
  'Soul',
  'Techno',
  'Trance',
]

const GENRE_LIST_LABEL = /(?:^|\s)genres?\s*:\s*(.+)$/i
const GENRE_NAME = /^[\p{L}\p{N}][\p{L}\p{N}\s&/'’+.\-]{0,48}$/u
const MUSIC_CUE =
  /\b(?:(?:mix|blend|set|selection)\s+of|playing|spinning|mixing|blending)\s+/gi

function genreList(text: string, vocabulary: ReadonlyMap<string, string>) {
  const parts = text
    .trim()
    .replace(/[.!?]$/, '')
    .split(/\s*,\s*/)
  const genreKeys = [...vocabulary.keys()]
  return parts.flatMap((part) => {
    const names: string[] = []
    let rest = part.replace(/^and\s+/i, '')
    while (rest) {
      const lower = rest.toLowerCase()
      const known = genreKeys.find(
        (name) => lower === name || lower.startsWith(`${name} and `),
      )
      const separator = /\s+and\s+/i.exec(
        known ? rest.slice(known.length) : rest,
      )
      if (!separator) return [...names, rest]
      const at = (known?.length ?? 0) + separator.index
      names.push(rest.slice(0, at))
      rest = rest.slice(at + separator[0].length)
    }
    return names
  })
}

function cueGenres(text: string, genres: string[]) {
  return [...text.matchAll(MUSIC_CUE)].flatMap((cue) => {
    let rest = text.slice(cue.index + cue[0].length).toLowerCase()
    const found: string[] = []
    while (rest) {
      const genre = genres.find(
        (name) =>
          rest.startsWith(name.toLowerCase()) &&
          /^(?:$|\s*[,.;!?]|\s+(?:and|with|from|for|at|in|records|tracks|classics|cuts|music|tunes)\b)/.test(
            rest.slice(name.length),
          ),
      )
      if (!genre) break
      found.push(genre)
      const delimiter = /^(?:\s*,\s*(?:and\s+)?|\s+and\s+)/.exec(
        rest.slice(genre.length),
      )
      if (!delimiter) break
      rest = rest.slice(genre.length + delimiter[0].length)
    }
    return found.length >= 2 ? found : []
  })
}

/** Recognizes declared genre lists and known names grouped in musical prose. */
export function extractLotRadioGenres(
  description: string,
  genreNames: readonly string[] = [],
) {
  if (!description.trim()) return []
  const genres = distinctNames([...commonGenres, ...genreNames]).sort(
    (a, b) => b.length - a.length,
  )
  const byName = new Map(genres.map((name) => [name.toLowerCase(), name]))
  return distinctNames(
    description.split(/\n+/).flatMap((line) => {
      const labelled = GENRE_LIST_LABEL.exec(line)?.[1]
      if (labelled)
        return genreList(labelled, byName).flatMap((name) => {
          const value = name.trim()
          return GENRE_NAME.test(value)
            ? [byName.get(value.toLowerCase()) ?? value]
            : []
        })
      const parts = line
        .trim()
        .replace(/[.!?]$/, '')
        .split(/\s*,\s*/)
        .map((part) => part.replace(/^and\s+/i, '').toLowerCase())
      const found: string[] = []
      for (const part of parts.reverse()) {
        const wholeGenre = byName.get(part)
        if (wholeGenre) {
          found.push(wholeGenre)
          continue
        }
        if (found.length) {
          const lastGenreInProse = genres.find((genre) =>
            part.endsWith(` ${genre.toLowerCase()}`),
          )
          if (lastGenreInProse) found.push(lastGenreInProse)
        }
        break
      }
      return found.length >= 2 ? found.reverse() : cueGenres(line, genres)
    }),
  )
}

const FlightScript =
  /<script\b[^>]*>\s*self\.__next_f\.push\((\[1,"(?:[^"\\]|\\.)*"\])\)\s*<\/script>/g
const FlightChunkSchema = z.tuple([z.literal(1), z.string()])
const FlightElementSchema = z.tuple([
  z.literal('$'),
  z.string(),
  z.unknown(),
  z.object({
    children: z.unknown().optional(),
    text: z.unknown().optional(),
    href: z.string().optional(),
  }),
])

function flightElement(value: unknown) {
  const parsed = FlightElementSchema.safeParse(value)
  return parsed.success ? { type: parsed.data[1], props: parsed.data[3] } : null
}

function flightChildren(value: unknown): unknown[] {
  const element = flightElement(value)
  if (!element) return Array.isArray(value) ? value : []
  const children = element.props.children
  if (children === undefined) return []
  return Array.isArray(children) && children[0] !== '$' ? children : [children]
}

function flightText(value: unknown): string {
  return typeof value === 'string'
    ? value
    : flightChildren(value).map(flightText).join('')
}

function billedArtistLinks(value: unknown): string[] {
  const artistLink = flightElement(value)?.props.href?.startsWith('/artists/')
  const name = artistLink
    ? /^View artist:\s*(.+)$/i.exec(flightText(value))?.[1]
    : undefined
  return name ? [name] : flightChildren(value).flatMap(billedArtistLinks)
}

type LotRadioEpisodeMetadata = Pick<
  StationEpisode,
  'description' | 'artists' | 'tags'
>

const LotRadioSessionSchema = z.object({
  description: z.string(),
  artists: z.array(z.string()),
})

function findSessionInfo(
  value: unknown,
): Omit<LotRadioEpisodeMetadata, 'tags'> | null {
  const sections = flightChildren(value)
  for (let index = 0; index < sections.length; index++) {
    const [heading, content] = flightChildren(sections[index])
    if (
      flightElement(heading)?.type !== 'h2' ||
      flightText(heading) !== 'The session'
    )
      continue
    const document = DescriptionSchema.parse(flightElement(content)?.props.text)
    const credits = sections[index + 1]
    return {
      description: descriptionText(document),
      artists:
        flightElement(credits)?.type === 'ul'
          ? distinctNames(billedArtistLinks(credits))
          : [],
    }
  }
  for (const section of sections) {
    const session = findSessionInfo(section)
    if (session) return session
  }
  return null
}

/** Keeps the session description and billing apart from the rest of the page. */
export function lotRadioSessionFromHtml(html: string) {
  const flight = [...html.matchAll(FlightScript)]
    .flatMap((match) => {
      try {
        const chunk = FlightChunkSchema.safeParse(JSON.parse(match[1] ?? ''))
        return chunk.success ? [chunk.data[1]] : []
      } catch {
        return []
      }
    })
    .join('')
  for (const row of lotRadioFlightRows(flight)) {
    const session = findSessionInfo(row)
    if (session) return session
  }
  return null
}

function lotRadioSession(text: string) {
  if (text.trimStart().startsWith('{')) {
    try {
      const saved = LotRadioSessionSchema.safeParse(JSON.parse(text))
      return saved.success ? saved.data : null
    } catch {
      return null
    }
  }
  return lotRadioSessionFromHtml(text)
}

/** Looks only at the requested page's session section and its billed artist links. */
export async function readLotRadioEpisodeMetadata(
  request: StationRequest,
  url: string,
  genreNames: readonly string[] = [],
): Promise<LotRadioEpisodeMetadata | null> {
  const page = httpUrl(url)
  if (
    !page ||
    page.origin !== LOT_RADIO_URL ||
    page.username ||
    page.password ||
    page.search ||
    page.hash ||
    !/^\/shows\/[a-zA-Z0-9_~-]+\/[a-zA-Z0-9_~-]+\/?$/.test(page.pathname)
  )
    return null

  let response: Response
  try {
    response = await request(
      page,
      { headers: { Accept: 'text/html' } },
      { notFoundOn404: true },
    )
  } catch (error) {
    if (!isProviderItemNotFoundError(error)) throw error
    return null
  }
  if (response.status === 404) return null
  if (response.url && response.url !== page.href) return null
  const session = lotRadioSession(await responseText(response, 'session page'))
  return session
    ? {
        ...session,
        tags: extractLotRadioGenres(session.description, genreNames),
      }
    : null
}

function normalizeShow(show: z.infer<typeof ShowSchema>): StationShow | null {
  const id = MixShowIdSchema.safeParse(`lotradio.${show.sys.id}`)
  const handle = show.slug?.trim()
  const title = show.name?.trim()
  if (!id.success || !handle || !title) return null
  return {
    id: id.data,
    title,
    handle,
    description: null,
    thumbnailUrl: imageUrl(show.photo?.url),
    url: `${LOT_RADIO_URL}/shows/${encodeURIComponent(handle)}`,
    itemTotal: null,
  }
}

function durationSeconds(
  start: string | null | undefined,
  end: string | null | undefined,
) {
  if (!start || !end) return null
  const seconds = Math.round((Date.parse(end) - Date.parse(start)) / 1000)
  return seconds > 0 ? seconds : null
}

/** A session with its show, or null when it lacks a show, slug or date, has not started, or its ids are unusable. */
export function normalizeLotRadioItem(
  item: LotRadioItem,
  now: Date,
): StationFeedEntry | null {
  const show = item.show ? normalizeShow(item.show) : null
  const slug = item.slug?.trim()
  const id = MixIdSchema.safeParse(`lotradio.${item.sys.id}`)
  if (!show || !slug || !item.date || !id.success) return null
  if (Date.parse(item.date) > now.getTime()) return null
  const artists = names(item.artists)
  const description = descriptionText(item.description)
  const structuredTags = names(item.genres)
  const proseTags = extractLotRadioGenres(description)
  const tags = structuredTags.length ? structuredTags : proseTags
  const showArtists = names(item.show?.artists)
  const showTags = names(item.show?.genres)
  const episode: StationEpisode = {
    id: id.data,
    title: item.title?.trim() || show.title,
    description: [description, lotRadioTracklistText(item.tracklist)]
      .filter(Boolean)
      .join('\n\n'),
    ...(description
      ? {
          sessionDescription: description,
          lotRadioDetailFields: { tags: proseTags },
        }
      : {}),
    lotRadioEpisodeFields: {
      tags: structuredTags,
      artists,
      showTags,
      showArtists,
      ...(item.genres == null ? { tagsOmitted: true } : {}),
      ...(item.artists == null ? { artistsOmitted: true } : {}),
    },
    url: `${show.url}/${encodeURIComponent(slug)}`,
    audioUrl: httpUrl(item.transcodedFile?.hls)?.toString() ?? null,
    artworkUrl:
      imageUrl(item.image?.url) ??
      imageUrl(item.thumbnailsCollection?.items[0]?.url) ??
      show.thumbnailUrl,
    publishedAt: new Date(item.startTimestamp ?? item.date),
    durationSec: durationSeconds(item.startTimestamp, item.endTimestamp),
    artists: artists.length ? artists : showArtists,
    tags: tags.length ? tags : showTags,
    tracklist: item.tracklist?.flatMap((row, position) => {
      const title = row?.title?.trim()
      return title
        ? [
            {
              title,
              artist: row?.artist?.trim() || null,
              position: position + 1,
            },
          ]
        : []
    }),
  }
  return { show, showPartial: false, episode }
}

function applySessionDetails(
  entry: StationFeedEntry,
  details: LotRadioEpisodeMetadata,
) {
  const episode = entry.episode
  episode.lotRadioDetailFields = {
    tags: details.tags,
    artists: details.artists,
  }
  if (details.description) {
    episode.sessionDescription = details.description
    episode.description = [details.description, episode.description]
      .filter(Boolean)
      .join('\n\n')
  }
  if (!episode.lotRadioEpisodeFields?.artists.length && details.artists.length)
    episode.artists = details.artists
  if (!episode.lotRadioEpisodeFields?.tags.length && details.tags.length)
    episode.tags = details.tags
}

/**
 * The Lot Radio publishes no catalogue: its index lists every archived session
 * with its show, read through the page's own `getEpisodes` server action. The
 * action's id is found in the page's scripts and kept for the adapter's life;
 * a failed page discovers it again and retries once.
 */
export function createLotRadioAdapter(
  now: () => Date = () => new Date(),
  initialAction: string | null = null,
  recentDetails = true,
): MixStationAdapter {
  let action = initialAction

  const readPage = async (
    request: StationRequest,
    order: LotRadioOrder,
    cursor: string | null,
    limit: number,
  ): Promise<LotRadioEpisodePage> => {
    action ??= await discoverAction(request)
    let data = await postPage(request, action, order, cursor, limit)
    if (data === null) {
      action = await discoverAction(request)
      data = await postPage(request, action, order, cursor, limit)
    }
    if (data === null)
      throw new Error('The Lot Radio index returned no episode page')
    const parsed = LotRadioEpisodePageSchema.safeParse(data)
    if (!parsed.success)
      throw new Error('The Lot Radio returned an invalid episode page')
    return parsed.data
  }

  return {
    station: 'lotradio',
    archiveAction: () => action,
    catalogue: null,
    getShow: null,
    listFeed: async (request, mode, page, since, asOf = now()) => {
      // A recent run already in progress keeps its original page size and request sequence.
      const includeDetails =
        recentDetails &&
        mode === 'recent' &&
        since !== null &&
        (page === null || page.startsWith(RECENT_DETAIL_CURSOR))
      const cursor =
        includeDetails && page !== null
          ? page.slice(RECENT_DETAIL_CURSOR.length)
          : page
      const data = await readPage(
        request,
        mode === 'archive' ? 'date:asc' : 'date:desc',
        cursor,
        includeDetails ? LOT_RADIO_RECENT_PAGE_SIZE : LOT_RADIO_PAGE_SIZE,
      )
      if (includeDetails && data.items.length > LOT_RADIO_RECENT_PAGE_SIZE)
        throw new Error('The Lot Radio returned an oversized recent page')
      const entries: StationFeedEntry[] = []
      const detailById = new Map<string, LotRadioEpisodeMetadata | null>()
      for (const item of data.items) {
        const entry = normalizeLotRadioItem(item, asOf)
        if (!entry) continue
        if (
          includeDetails &&
          item.description === undefined &&
          item.date &&
          Date.parse(item.date) > since.getTime()
        ) {
          let details = detailById.get(entry.episode.id)
          if (details === undefined) {
            details = await readLotRadioEpisodeMetadata(
              request,
              entry.episode.url,
            )
            detailById.set(entry.episode.id, details)
          }
          if (details) applySessionDetails(entry, details)
        }
        entries.push(entry)
      }
      const before = since === null ? null : since.getTime() - RECENT_MARGIN_MS
      const pastSince =
        mode === 'recent' &&
        before !== null &&
        data.items.every(
          (item) => item.date != null && Date.parse(item.date) < before,
        )
      const next =
        data.items.length === 0 || pastSince ? null : (data.pages?.next ?? null)
      return {
        entries,
        next:
          includeDetails && next !== null
            ? `${RECENT_DETAIL_CURSOR}${next}`
            : next,
        total: data.total ?? null,
        truncated: false,
      }
    },
  }
}

export const lotRadioAdapter = createLotRadioAdapter()
