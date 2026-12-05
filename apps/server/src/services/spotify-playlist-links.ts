import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { parseTrackNumberPrefix, titleCredit } from '@/lib/album-track-aliases'
import { plainKey } from '@/lib/lastfm-album-matching'
import { trackBaseKey, trackVersionKey } from '@/lib/track-matching'
import { db } from '@/lib/db'
import {
  spotifyPlaylistCapturePage,
  spotifyPlaylistImportTrack,
  spotifyPlaylistImportWrite,
  spotifyPlaylistLinkPage,
} from '@/schemas/db'
import { refreshArtistListeningTotals } from './artist-listening'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { effectiveRecordingLookupIds } from './effective-recording-mbid'
import type { TaskJobContext } from './jobs'
import { importLastfmTrackSources } from './lastfm-library-tracks'
import { getLastfmAccount } from './lastfm-scrobbles'
import { closeChangeBatch, openChangeBatch } from './library-changes'
import { writeScrobbleTrackLinks, writeTrackAlbumLinks } from './track-links'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const linkCursor = z.object({
  phase: z.enum(['albums', 'plan', 'sources', 'listens', 'totals', 'done']),
  batchId: z.string(),
  account: z.string().nullable(),
  page: z.number().int().nonnegative(),
  pageCount: z.number().int().nonnegative(),
  after: z.string().nullable(),
})

const stageLabel = {
  albums: 'Linking tracks to albums',
  plan: 'Finding affected listening history',
  sources: 'Matching tracks from listening history',
  listens: 'Linking listening history to tracks',
  totals: 'Updating artist listening totals',
  done: 'Finished updating track links',
}

const namesPerPage = 100
const titlesPerPlan = 1000
const tracksPerAlbumPass = 100
const titles = z.array(z.object({ title: z.string() }))

// Use the matchers' own title normalization. Only the broad candidate list is
// selected here; artist, version, release and rejection checks still run normally.
function titleKeys(title: string) {
  const unnumbered = parseTrackNumberPrefix(title)?.title ?? title
  return [
    plainKey(title),
    trackVersionKey(title),
    trackBaseKey(title),
    trackBaseKey(titleCredit(unnumbered).title),
  ]
}

function changedTracks(captureId: string, playlistId: string) {
  const previous = sql`select value->>'id' id, value->>'title' title
    from spotify_playlist_import_write w cross join lateral jsonb_array_elements(w.prior_tracks) value
    where w.job_id = ${captureId}`
  const members = sql`select pi.media_item_id id from playlist_item pi
    join library_track lt on lt.media_item_id = pi.media_item_id where pi.playlist_id = ${playlistId}`
  return { previous, members }
}

async function planListeningPages(
  tx: Transaction,
  captureId: string,
  playlistId: string,
  account: string,
  cursor: z.infer<typeof linkCursor>,
) {
  const { previous, members } = changedTracks(captureId, playlistId)
  const changed = titles.parse(
    (
      await tx.execute(sql`
    select m.title from media_item m join (${members}) t on t.id=m.id
    union select title from (${previous}) prior`)
    ).rows,
  )
  const keys = new Set(changed.flatMap(({ title }) => titleKeys(title)))
  const recorded = titles.parse(
    (
      await tx.execute(sql`
    select track_key as title from (
      select track_key from lastfm_scrobble where username=${account}
      union select track_key from lastfm_track_source where username=${account}
      union select track_key from lastfm_track_link where username=${account}
    ) recorded ${cursor.after === null ? sql`` : sql`where track_key > ${cursor.after}`}
    order by track_key limit ${titlesPerPlan}`)
    ).rows,
  )
  if (!recorded.length) return { pages: 0, after: null }
  const withinPage = sql`track_key = any(${sql.param(recorded.map((r) => r.title))}::text[])`
  const matchingTitles = recorded
    .filter(({ title }) => titleKeys(title).some((key) => keys.has(key)))
    .map((r) => r.title)
  // Names can also match by recording identity, by an album's track list or
  // through their prior owner/version. Revisit those even if the title changed.
  const pages = await tx.execute(sql`
    with affected as materialized (
      ${members} union select id from (${previous}) old
    ), albums as materialized (
      select t.album_media_item_id id from track t join affected a on a.id=t.track_media_item_id
      union select lt.album_media_item_id from library_track lt join affected a on a.id=lt.media_item_id
    ), recording_ids as materialized (
      select distinct unnest(${effectiveRecordingLookupIds(sql`a.id`)}) id from affected a
    ), versions as materialized (
      select lt.media_item_id id from library_track lt join library_track other
        on lt.version_group_id=other.version_group_id join affected a on a.id=other.media_item_id
      union select id from affected
    ), names as (
      select s.artist_key,s.track_key from lastfm_scrobble s where s.username=${account} and ${withinPage}
        and (s.track_key = any(${sql.param(matchingTitles)}::text[])
          or s.album_media_item_id in (select id from albums)
          or lower(btrim(s.track_mbid)) in (select id from recording_ids)
          or not exists (select from lastfm_track_source o where
            (o.username,o.artist_key,o.track_key)=(s.username,s.artist_key,s.track_key)))
      union select artist_key,track_key from lastfm_track_source o where o.username=${account} and ${withinPage}
        and (o.track_media_item_id in (select id from versions) or not exists (
          select from lastfm_scrobble s where (s.username,s.artist_key,s.track_key)=(o.username,o.artist_key,o.track_key)))
      union select artist_key,track_key from lastfm_track_link l where l.username=${account} and ${withinPage}
        and l.track_media_item_id in (select id from versions)
    ), ordered as (
      select *, (row_number() over (order by artist_key,track_key) - 1) / ${namesPerPage} page from names
    ) insert into spotify_playlist_link_page(capture_job_id,page,names)
      select ${captureId},page + ${cursor.pageCount},jsonb_agg(jsonb_build_object('artistKey',artist_key,'trackKey',track_key)
        order by artist_key,track_key) from ordered group by page`)
  return {
    pages: pages.rowCount ?? 0,
    after:
      recorded.length === titlesPerPlan
        ? (recorded.at(-1)?.title ?? null)
        : null,
  }
}

/** Every relink slice commits its library changes and its cursor together. */
export async function advanceSpotifyPlaylistLinks(
  context: TaskJobContext,
  captureId: string,
  playlistId: string,
) {
  const target = eq(spotifyPlaylistImportWrite.jobId, captureId)
  const [row] = await db
    .select({ links: spotifyPlaylistImportWrite.links })
    .from(spotifyPlaylistImportWrite)
    .where(target)
  if (!row) throw new Error('Missing published playlist import.')
  const before = linkCursor.nullable().parse(row.links)
  if (before?.phase === 'done') return true
  await context.activity(
    stageLabel[before?.phase ?? 'albums'],
    before?.phase === 'sources' || before?.phase === 'listens'
      ? { done: before.page, total: before.pageCount, unit: 'pages' }
      : undefined,
  )
  const account = await getLastfmAccount()
  return context.checkpoint(async (tx) => {
    await lockLibraryTrackWrites(tx)
    const [stored] = await tx
      .select({ links: spotifyPlaylistImportWrite.links })
      .from(spotifyPlaylistImportWrite)
      .where(and(target, eq(spotifyPlaylistImportWrite.phase, 'published')))
      .for('update')
    if (!stored)
      throw new Error('The playlist import has not published its membership.')
    let cursor = linkCursor.nullable().parse(stored.links)
    if (cursor?.phase === 'done') return true
    if (!cursor) {
      const batchId = await openChangeBatch(tx, 'playlist-import')
      cursor = {
        phase: 'albums',
        batchId,
        account,
        page: 0,
        pageCount: 0,
        after: null,
      }
    }
    if (cursor.phase === 'albums') {
      const { previous, members } = changedTracks(captureId, playlistId)
      const ids = z
        .array(z.object({ id: z.string() }))
        .parse(
          (
            await tx.execute(sql`
        select id from (${members} union select id from (${previous}) old) changed
        ${cursor.after === null ? sql`` : sql`where id > ${cursor.after}`}
        order by id limit ${tracksPerAlbumPass}`)
          ).rows,
        )
        .map((row) => row.id)
      if (ids.length) await writeTrackAlbumLinks(tx, cursor.batchId, ids)
      cursor.after = ids.at(-1) ?? null
      if (ids.length < tracksPerAlbumPass) {
        cursor.after = null
        cursor.phase = cursor.account ? 'plan' : 'totals'
      }
    } else if (
      cursor.phase === 'plan' &&
      account &&
      account === cursor.account
    ) {
      const plan = await planListeningPages(
        tx,
        captureId,
        playlistId,
        account,
        cursor,
      )
      cursor.pageCount += plan.pages
      cursor.after = plan.after
      if (cursor.after === null)
        cursor.phase = cursor.pageCount ? 'sources' : 'totals'
    } else if (
      (cursor.phase === 'sources' || cursor.phase === 'listens') &&
      account &&
      account === cursor.account
    ) {
      const [batch] = await tx
        .select({ names: spotifyPlaylistLinkPage.names })
        .from(spotifyPlaylistLinkPage)
        .where(
          and(
            eq(spotifyPlaylistLinkPage.captureJobId, captureId),
            eq(spotifyPlaylistLinkPage.page, cursor.page),
          ),
        )
      if (!batch)
        throw new Error('Missing playlist listening-history checkpoint.')
      if (cursor.phase === 'sources') {
        await importLastfmTrackSources(tx, account, undefined, {
          batchId: cursor.batchId,
          names: batch.names,
        })
      } else {
        await writeScrobbleTrackLinks(tx, account, batch.names)
      }
      cursor.page++
      if (cursor.page === cursor.pageCount) {
        cursor.phase = cursor.phase === 'sources' ? 'listens' : 'totals'
        cursor.page = 0
      }
    } else if (cursor.phase === 'totals') {
      await refreshArtistListeningTotals(tx)
      await closeChangeBatch(tx, cursor.batchId)
      await tx
        .delete(spotifyPlaylistLinkPage)
        .where(eq(spotifyPlaylistLinkPage.captureJobId, captureId))
      await tx
        .delete(spotifyPlaylistImportTrack)
        .where(eq(spotifyPlaylistImportTrack.jobId, captureId))
      await tx
        .delete(spotifyPlaylistCapturePage)
        .where(eq(spotifyPlaylistCapturePage.jobId, captureId))
      cursor.phase = 'done'
    } else {
      throw new Error(
        'The listening-history account changed during this playlist import.',
      )
    }
    await tx
      .update(spotifyPlaylistImportWrite)
      .set({
        links: cursor,
        ...(cursor.phase === 'done' ? { priorTracks: null } : {}),
      })
      .where(target)
    return cursor.phase === 'done'
  })
}
