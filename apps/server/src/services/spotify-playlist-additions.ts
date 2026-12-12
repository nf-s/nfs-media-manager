import { eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { ProviderRequestError } from '@repo/media-plugin-sdk'
import {
  PlaylistAlbumAdditionsSchema,
  PlaylistDuplicatesSchema,
  SPOTIFY_PLAYLIST_ADD_ALBUM_TASK,
  SPOTIFY_PLAYLIST_PAGE_SIZE,
  type PlaylistAlbumAddition,
} from '@repo/schemas/tracks'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  SpotifyIdSchema,
  SpotifyResponseError,
  SpotifyTracksPageSchema,
  spotifyAlbumId,
  spotifyJson,
  type SpotifyRequest,
} from '@/lib/spotify-api'
import { playlist } from '@/schemas/db'
import { storedSpotifyPlaylistEntries } from './playlist-members'
import { getSpotifyAccountStatus } from './spotify-oauth'
import { latestSpotifyJobs, refused } from './spotify-playlist-state'

// Album track pagination is bounded like the album metadata job's.
const MAX_ALBUM_TRACKS = 500
const NOT_WRITABLE =
  'Spotify accepts additions only to playlists the account owns or collaborates on.'

/** Read historic album additions without running them again. */
const RequestSchema = z.object({
  playlistId: z.string().min(1),
  albumId: z.string().min(1),
  // Jobs queued before the choice existed skipped what the playlist held.
  duplicates: PlaylistDuplicatesSchema.default('skip'),
})
const AlbumRowsSchema = z.array(
  z.object({
    title: z.string(),
    spotify_url: z.string().nullable(),
    refs: z.array(z.string()),
  }),
)

/** The album's Spotify ID: its Spotify URL, then a Spotify album reference. */
export async function albumSpotifyReference(albumId: string) {
  const [row] = AlbumRowsSchema.parse(
    (
      await db.execute(sql`
        select mi.title, al.spotify_url,
          coalesce((
            select array_agg(r.external_id order by r.is_primary desc, r.created_at)
            from provider_reference r
            where r.media_item_id = mi.id and (r.reference_type = 'spotify'
              or (r.provider = 'spotify' and r.reference_type = 'album'))), '{}') as refs
        from media_item mi join album al on al.media_item_id = mi.id
        where mi.id = ${albumId} and mi.media_type = 'album'`)
    ).rows,
  )
  if (!row)
    throw new ServerError({ statusCode: 404, message: 'Album not found' })
  const spotifyId = [row.spotify_url, ...row.refs]
    .map((value) => (value ? spotifyAlbumId(value) : null))
    .find((value) => value !== null)
  if (!spotifyId)
    throw refused(
      'The album has no Spotify album reference. Add its Spotify link or scrape it with Spotify first.',
    )
  return { title: row.title, spotifyId }
}

/**
 * Checks account permission and the target before storing or sending an addition.
 * Only an imported Spotify playlist the account owns or
 * collaborates on is a target; Liked Songs and legacy playlists are not.
 */
export async function prepareSpotifyPlaylistWrite(
  userId: string | null,
  playlistId: string,
  kind: 'album' | 'track',
) {
  if (!userId) throw refused('Sign in to change Spotify playlists.')
  const status = await getSpotifyAccountStatus(userId)
  if (!status.configured || !status.connected)
    throw refused('Connect a Spotify account before changing playlists.')
  if (!status.playlistChanges)
    throw refused(
      'Reconnect the Spotify account to allow playlist changes. The current connection does not include them.',
    )
  const [target] = await db
    .select({
      name: playlist.name,
      source: playlist.source,
      spotifyId: playlist.spotifyId,
      spotifyEditable: playlist.spotifyEditable,
    })
    .from(playlist)
    .where(eq(playlist.id, playlistId))
  if (!target)
    throw new ServerError({ statusCode: 404, message: 'Playlist not found' })
  if (target.source === 'spotify-liked')
    throw refused(
      `${kind === 'album' ? 'Albums' : 'Tracks'} cannot be added to Liked Songs.`,
    )
  if (target.source !== 'spotify' || !target.spotifyId)
    throw refused(`Only imported Spotify playlists accept ${kind}s.`)
  if (!target.spotifyEditable) throw refused(NOT_WRITABLE)
  return {
    playlistId,
    userId,
    spotifyPlaylistId: target.spotifyId,
    playlistName: target.name,
  }
}

const AlbumPositionRowsSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    creator: z.string().nullable(),
    external_id: z.string().nullable(),
    spotify_track_id: z.string().nullable(),
  }),
)
type AlbumPosition = {
  /** The position's library recording. */
  id: string
  title: string
  creator: string | null
  /** The position's Spotify track: its stored ID, else its recording's. */
  spotifyTrackId: string | null
}

const creatorColumn = (mediaItemId: SQL) => sql`
  (select string_agg(a.name, ', ' order by c.billing_order, a.name)
    from media_credit c join artist a on a.id = c.artist_id
    where c.media_item_id = ${mediaItemId} and c.role = 'artist') as creator`

/**
 * The album's stored track list in album order, with each recording. When no
 * list is stored, the library recordings linked to the album stand in for it:
 * `listed` is false and their number says nothing of the album's length.
 */
export async function albumPositions(
  albumId: string,
  spotifyAlbumId: string,
): Promise<{ positions: AlbumPosition[]; listed: boolean }> {
  const listed = AlbumPositionRowsSchema.parse(
    (
      await db.execute(sql`
        select t.track_media_item_id as id, t.title, t.external_id, lt.spotify_track_id,
          ${creatorColumn(sql`t.track_media_item_id`)}
        from track t join library_track lt on lt.media_item_id = t.track_media_item_id
        where t.album_media_item_id = ${albumId}
        order by t.position`)
    ).rows,
  )
  const rows = listed.length
    ? listed
    : AlbumPositionRowsSchema.parse(
        (
          await db.execute(sql`
            select lt.media_item_id as id, mi.title, null as external_id, lt.spotify_track_id,
              ${creatorColumn(sql`lt.media_item_id`)}
            from library_track lt join media_item mi on mi.id = lt.media_item_id
            where lt.album_media_item_id = ${albumId} or lt.spotify_album_id = ${spotifyAlbumId}
            order by mi.title, lt.media_item_id`)
        ).rows,
      )
  const positions = rows.map((row) => {
    const recordingSpotifyId =
      SpotifyIdSchema.safeParse(row.spotify_track_id).data ?? null
    return {
      id: row.id,
      title: row.title,
      creator: row.creator,
      spotifyTrackId:
        SpotifyIdSchema.safeParse(row.external_id).data ?? recordingSpotifyId,
    }
  })
  return { positions, listed: listed.length > 0 }
}

/**
 * The album's positions whose recording or Spotify track the stored copy of
 * the playlist holds. The copy is what the playlist detail shows; nothing is
 * read from Spotify.
 */
export async function storedAlbumPresence(
  playlistId: string,
  positions: AlbumPosition[],
) {
  const ids = positions.map((position) => position.id)
  const spotifyIds = positions.flatMap((position) =>
    position.spotifyTrackId ? [position.spotifyTrackId] : [],
  )
  const rows = z
    .array(
      z.object({
        media_item_id: z.string(),
        spotify_track_id: z.string().nullable(),
      }),
    )
    .parse(
      (
        await db.execute(sql`
          select distinct entry.media_item_id, entry.spotify_track_id
          from (${storedSpotifyPlaylistEntries(playlistId)}) entry
          where entry.media_item_id = any(${sql.param(ids)}::text[])
            or entry.spotify_track_id = any(${sql.param(spotifyIds)}::text[])`)
      ).rows,
    )
  const heldItems = new Set(rows.map((row) => row.media_item_id))
  const heldSpotify = new Set(
    rows.flatMap((row) => (row.spotify_track_id ? [row.spotify_track_id] : [])),
  )
  const held = positions.filter(
    (position) =>
      heldItems.has(position.id) ||
      (position.spotifyTrackId !== null &&
        heldSpotify.has(position.spotifyTrackId)),
  )
  return new Set(held.map((position) => position.id))
}

type AlbumTrack = { id: string | null; name: string }

const titleKey = (title: string) =>
  title.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * The Spotify track each recording stands for: its position's stored ID when
 * Spotify's album list has it, else the track of that list with the same
 * title, taken when the title is unique or sits at the same place in a list
 * of the same length.
 */
export function albumRecordings(
  positions: AlbumPosition[],
  listed: boolean,
  read: AlbumTrack[],
) {
  const recordings = new Map<string, string>()
  for (const [index, position] of positions.entries()) {
    const key = titleKey(position.title)
    const same = read.filter((track) => titleKey(track.name) === key)
    const aligned = read[index]
    const titled =
      same.length === 1
        ? same[0]?.id
        : listed &&
            read.length === positions.length &&
            aligned &&
            titleKey(aligned.name) === key
          ? aligned.id
          : null
    // A stored ID that Spotify's album list lacks, such as a single's,
    // gives way to the title's match there.
    const own = position.spotifyTrackId
    const id =
      own && (!read.length || read.some((track) => track.id === own))
        ? own
        : (titled ?? own)
    if (id) recordings.set(position.id, id)
  }
  return recordings
}

/**
 * The album's tracks in album order: its stored track list when it has one
 * and every track has a Spotify ID, otherwise read from Spotify.
 */
export async function albumTracks(
  request: SpotifyRequest,
  token: string,
  options: { spotifyAlbumId: string },
  album: { positions: AlbumPosition[]; listed: boolean },
): Promise<{ ids: string[]; read: AlbumTrack[] }> {
  const ids = album.positions.flatMap((position) =>
    position.spotifyTrackId ? [position.spotifyTrackId] : [],
  )
  if (album.listed && ids.length === album.positions.length)
    return { ids, read: [] }
  const tracks: z.infer<typeof SpotifyTracksPageSchema>['items'] = []
  let offset = 0
  for (;;) {
    const page = SpotifyTracksPageSchema.parse(
      await spotifyJson(
        request,
        token,
        `albums/${options.spotifyAlbumId}/tracks`,
        {
          limit: String(SPOTIFY_PLAYLIST_PAGE_SIZE),
          offset: String(offset),
        },
      ),
    )
    if (
      page.offset !== offset ||
      page.items.length > SPOTIFY_PLAYLIST_PAGE_SIZE
    )
      throw refused('Invalid Spotify album track pagination')
    if (page.total > MAX_ALBUM_TRACKS)
      throw refused(
        `The album has more than ${MAX_ALBUM_TRACKS} tracks. Nothing was added.`,
      )
    tracks.push(...page.items)
    offset += page.items.length
    if (offset === page.total && page.next === null) break
    if (page.next === null || !page.items.length || offset >= page.total)
      throw refused('Incomplete Spotify album track listing.')
  }
  const read = tracks
    .sort(
      (a, b) =>
        a.disc_number - b.disc_number || a.track_number - b.track_number,
    )
    .map((item) => ({ id: item.id, name: item.name }))
  return { ids: read.flatMap((item) => (item.id ? [item.id] : [])), read }
}

/**
 * Whether a failed request certainly left the playlist unchanged: it was
 * never sent, or Spotify refused it with a 4xx answer. A 5xx answer or none
 * can come after Spotify made the change.
 */
export function notApplied(error: unknown) {
  if (error instanceof SpotifyResponseError) return error.status < 500
  if (!(error instanceof ProviderRequestError)) return false
  const diagnostics = error.diagnostics
  if (!diagnostics) return error.code === 'cooldown'
  return (
    diagnostics.source !== 'provider-response' ||
    (diagnostics.httpStatus !== undefined && diagnostics.httpStatus < 500)
  )
}

/** The library recordings for appended Spotify IDs, where the library has one. */
export async function storedRecordings(
  addedIds: string[],
  positions: AlbumPosition[],
  recordings: ReadonlyMap<string, string>,
) {
  if (!addedIds.length) return new Map<string, string>()
  const rows = z
    .array(
      z.object({ media_item_id: z.string(), spotify_track_id: z.string() }),
    )
    .parse(
      (
        await db.execute(sql`
          select media_item_id, spotify_track_id from library_track
          where spotify_track_id = any(${sql.param(addedIds)}::text[])`)
      ).rows,
    )
  const stored = new Map(
    rows.map((row) => [row.spotify_track_id, row.media_item_id]),
  )
  // Keep the matched recording even when the album lists another edition.
  // An exact stored Spotify ID still wins over a title or position match.
  for (const position of positions) {
    const spotifyTrackId = recordings.get(position.id)
    if (spotifyTrackId && !stored.has(spotifyTrackId))
      stored.set(spotifyTrackId, position.id)
  }
  return stored
}

/** The latest addition job of an album into each playlist; no Spotify requests. */
export async function listSpotifyPlaylistAdditions(albumId: string) {
  const additions: PlaylistAlbumAddition[] = []
  for (const latest of (
    await latestSpotifyJobs(SPOTIFY_PLAYLIST_ADD_ALBUM_TASK, undefined, albumId)
  ).values()) {
    const target = RequestSchema.safeParse(latest.options)
    if (target.success && target.data.albumId === albumId)
      additions.push({
        playlistId: target.data.playlistId,
        albumId,
        job: latest.job,
      })
  }
  return PlaylistAlbumAdditionsSchema.parse({ additions })
}
