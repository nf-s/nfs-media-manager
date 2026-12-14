import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { lastfmSync, lastfmSyncTrack } from '@/schemas/db'
import { lockLibraryTrackWrites } from './album-library-tracks'
import { refreshArtistListeningTotals } from './artist-listening'
import type { TaskJobContext } from './jobs'
import {
  applyAlbumLinks,
  refreshAlbumListening,
  writeAutomaticAlbumLinks,
} from './lastfm-album-links'
import { importLastfmTrackSources } from './lastfm-library-tracks'
import { closeChangeBatch, openChangeBatch } from './library-changes'
import { writeScrobbleTrackLinks, writeTrackAlbumLinks } from './track-links'

type SyncRow = typeof lastfmSync.$inferSelect
const namesPerPass = 25
const namesSchema = z.array(
  z.object({ artistKey: z.string(), trackKey: z.string() }),
)

function ownedRun(run: SyncRow, token: string) {
  return and(
    eq(lastfmSync.username, run.username),
    eq(lastfmSync.status, 'running'),
    eq(lastfmSync.leaseToken, token),
  )
}

async function prepareLinks(
  context: TaskJobContext,
  run: SyncRow,
  token: string,
) {
  const account = run.username
  await context.activity('Linking scrobbles to albums')
  await context.checkpoint(async (tx) => {
    await lockLibraryTrackWrites(tx)
    await writeAutomaticAlbumLinks(tx, account)
    // Compare before copying the new album decisions. An older play can change
    // albums, and a late submission can predate the entire overlap window.
    // created_at defaults to database-local now(), while the app writes
    // started_at in UTC. Keep prior work if interrupted before the checkpoint.
    await tx.execute(sql`
      insert into lastfm_sync_track (username, artist_key, track_key)
      select distinct s.username, s.artist_key, s.track_key
      from lastfm_scrobble s join lastfm_sync r on r.username = s.username
      left join lastfm_album_link a on a.username = s.username
        and a.artist_key = s.artist_key and a.album_key = s.album_key
      left join lastfm_track_source o on o.username = s.username
        and o.artist_key = s.artist_key and o.track_key = s.track_key
      left join lastfm_track_link l on l.username = o.username
        and l.artist_key = o.artist_key and l.track_key = o.track_key
        and l.track_media_item_id = o.track_media_item_id
      where s.username = ${account} and (s.created_at >= (r.started_at at time zone 'UTC')::timestamp
        or s.album_media_item_id is distinct from a.album_media_item_id
        or l.track_media_item_id is null)
      on conflict do nothing`)
    // A featured title can confirm or contradict another name's guest credit.
    // Include both its old and new albums. The alias matcher checks the credits.
    await tx.execute(sql`
      with credits as materialized (
        select distinct p.artist_key, unnest(array[s.album_media_item_id, a.album_media_item_id]) as album_id
        from lastfm_sync_track p join lastfm_scrobble s using (username, artist_key, track_key)
        left join lastfm_album_link a on a.username = s.username
          and a.artist_key = s.artist_key and a.album_key = s.album_key
        where p.username = ${account} and p.track_key ~ '(feat|ft)'
      )
      insert into lastfm_sync_track (username, artist_key, track_key)
      select distinct s.username, s.artist_key, s.track_key
      from credits c join lastfm_scrobble s on s.album_media_item_id = c.album_id
      where s.username = ${account} and starts_with(s.artist_key, c.artist_key)
        and (s.artist_key <> c.artist_key or s.track_key ~ '(feat|ft)')
      on conflict do nothing`)
    await applyAlbumLinks(tx, account)
  })
  await context.activity('Updating album listening totals')
  await refreshAlbumListening(db)
  await context.activity('Linking tracks to albums')
  return context.checkpoint(async (tx) => {
    const batchId = await openChangeBatch(tx, 'lastfm-sync')
    await writeTrackAlbumLinks(tx, batchId)
    const [saved] = await tx
      .update(lastfmSync)
      .set({ linkBatchId: batchId })
      .where(ownedRun(run, token))
      .returning({ id: lastfmSync.linkBatchId })
    if (!saved) throw new Error('The scrobble sync is no longer active.')
    return batchId
  })
}

/** Match only affected names, using their full history. A rolled-back pass
 * leaves its names pending for Resume, including after the last HTTP page. */
export async function advanceLastfmSyncLinks(
  context: TaskJobContext,
  run: SyncRow,
  token: string,
  deadline: number,
  maxPasses: number,
) {
  const account = run.username
  const batchId = run.linkBatchId ?? (await prepareLinks(context, run, token))
  const pending = eq(lastfmSyncTrack.username, account)
  const total = await db.$count(lastfmSyncTrack, pending)
  let done = 0
  for (let pass = 0; done < total; pass++) {
    if (!(await context.isActive())) return 'stopped'
    if (pass >= maxPasses || Date.now() >= deadline) return 'continue'
    await context.activity('Matching tracks from listening history', {
      done,
      total,
      unit: 'names',
    })
    done += await context.checkpoint(async (tx) => {
      const names = namesSchema.parse(
        (
          await tx.execute(sql`
        delete from lastfm_sync_track where username = ${account}
          and (artist_key, track_key) in (
            select artist_key, track_key from lastfm_sync_track
            where username = ${account} order by artist_key, track_key limit ${namesPerPass}
          ) returning artist_key as "artistKey", track_key as "trackKey"`)
        ).rows,
      )
      if (!names.length) throw new Error('Missing scrobble sync checkpoint.')
      await importLastfmTrackSources(tx, account, undefined, { batchId, names })
      await writeScrobbleTrackLinks(tx, account, names)
      return names.length
    })
  }
  await context.activity('Updating artist listening totals')
  await refreshArtistListeningTotals(db)
  await context.activity('Saving the Last.fm sync checkpoint')
  await context.checkpoint(async (tx) => {
    await closeChangeBatch(tx, batchId)
    const [saved] = await tx
      .update(lastfmSync)
      .set({
        status: 'complete',
        syncedThrough: run.windowTo,
        completedAt: new Date(),
        leaseToken: null,
        linkBatchId: null,
      })
      .where(ownedRun(run, token))
      .returning({ status: lastfmSync.status })
    if (!saved) throw new Error('The scrobble sync is no longer active.')
  })
  return 'complete'
}
