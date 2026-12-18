import { and, count, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { createStableId, parseOptionalDate } from '@/lib/media-utils'
import {
  catalogObservation,
  libraryTrack,
  mediaItem,
  playlist,
  spotifyPlaylistImportTrack,
  spotifyPlaylistImportWrite,
} from '@/schemas/db'
import { removeOrphanTracks } from './album-library-tracks'
import {
  isLibraryWriteConflict,
  withOptimisticLibraryWrites,
} from './library-write-coordination'
import {
  discoveryCoreBasis,
  discoveryCoreBlocked,
  discoveryCoreTarget,
  markCoreSpotifyProjections,
  recordDiscoveryCoreMatch,
  resolveSpotifyRecordingGaps,
} from './catalog-core-discoveries'
import { observeCatalogOccurrence } from './catalog-discoveries'
import { logJob, type TaskJobContext } from './jobs'
import { observeSpotifyPlaylistPageBatch } from './spotify-playlist-observations'
import {
  NormalizedSpotifyPlaylistTrackSchema,
  type NormalizedSpotifyPlaylistPage,
} from './spotify-playlist-pages'
import {
  LIKED_SONGS_KEY,
  LIKED_SONGS_NAME,
  PUBLIC_IMPORT_EDITABLE,
  playlistGroupKey,
  playlistUrl,
  refused,
  requirePublicSpotifyImportEligibility,
} from './spotify-playlist-state'
import { writeSpotifyPlaylistTrackDetails } from './spotify-playlist-track-writes'
import {
  refreshTrackAddedDates,
  resolveSpotifyImportReferences,
  resolveSpotifyTrackIds,
  spotifyTrackItemId,
  type PlaylistTarget,
} from './spotify-playlists'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Capture = {
  captureJobId: string
  target: PlaylistTarget
  startedAt: Date
  total: number
  pageCount: number
  readPage(page: number): Promise<NormalizedSpotifyPlaylistPage>
}
type WriteRow = typeof spotifyPlaylistImportWrite.$inferSelect
type WriteState = Omit<WriteRow, 'links' | 'priorTracks'>
type StagedTrack = typeof spotifyPlaylistImportTrack.$inferSelect
type MatchPhase = 'reference' | 'core' | 'album'

const MATCH_BATCH = 200
const COLLECT_PAGE_BATCH = 3
const DETAIL_BATCH = 5

async function uniquePlaylistName(
  tx: Transaction,
  playlistId: string,
  name: string,
  ownerName: string | null,
) {
  const taken = new Set(
    (
      await tx
        .select({ name: playlist.name })
        .from(playlist)
        .where(and(eq(playlist.kind, 'playlist'), ne(playlist.id, playlistId)))
    ).map((row) => row.name),
  )
  if (!taken.has(name)) return name
  const owned = ownerName ? `${name} (${ownerName})` : null
  if (owned && !taken.has(owned)) return owned
  for (let suffix = 2; ; suffix += 1)
    if (!taken.has(`${name} (${suffix})`)) return `${name} (${suffix})`
}

async function identifyPlaylist(
  tx: Transaction,
  target: PlaylistTarget,
  publishing: boolean,
) {
  const lookup = tx
    .select({
      id: playlist.id,
      source: playlist.source,
      importedAt: playlist.importedAt,
      snapshotId: playlist.snapshotId,
      spotifyEditable: playlist.spotifyEditable,
      updatedAt: playlist.updatedAt,
    })
    .from(playlist)
    .where(
      target.source === 'spotify'
        ? eq(playlist.spotifyId, target.spotifyId)
        : eq(playlist.source, LIKED_SONGS_KEY),
    )
    .orderBy(playlist.id)
    .limit(1)
  // Publication serializes with local appends. Folder membership writes can
  // still check the playlist foreign key.
  const [stored] = await (publishing ? lookup.for('no key update') : lookup)
  const name = target.source === 'spotify' ? target.name : LIKED_SONGS_NAME
  // A playlist that came with the legacy library keeps its album members.
  const [legacy] =
    stored?.source || (target.source === 'spotify' && target.publicSnapshot)
      ? []
      : await tx
          .select({ id: playlist.id })
          .from(playlist)
          .where(
            and(
              eq(playlist.name, name),
              eq(playlist.kind, 'playlist'),
              isNull(playlist.source),
              isNull(playlist.catalogProvider),
            ),
          )
  const id =
    legacy?.id ??
    stored?.id ??
    createStableId(
      'playlist',
      playlistGroupKey(target.source === 'spotify' ? target.spotifyId : null),
    )
  return { id, stored, legacy, name }
}

type IdentifiedPlaylist = Awaited<ReturnType<typeof identifyPlaylist>>

async function publishPlaylist(
  tx: Transaction,
  target: PlaylistTarget,
  { id, stored, legacy, name }: IdentifiedPlaylist,
) {
  if (legacy && stored && stored.id !== id) {
    await tx
      .update(catalogObservation)
      .set({ targetId: id })
      .where(
        and(
          eq(catalogObservation.targetKind, 'playlist'),
          eq(catalogObservation.targetId, stored.id),
        ),
      )
    await tx
      .update(catalogObservation)
      .set({ subjectId: id })
      .where(
        and(
          eq(catalogObservation.subjectKind, 'playlist'),
          eq(catalogObservation.subjectId, stored.id),
        ),
      )
    await observeCatalogOccurrence(
      tx,
      { kind: 'playlist', id },
      {
        provider: 'spotify',
        operation: 'playlist-identity',
        occurrenceKey: stored.id,
        subjectKind: 'playlist',
        subjectId: stored.id,
      },
    )
    // Keep the former import's placement if the surviving playlist does not
    // already have one in that library.
    await tx.execute(sql`
      with previous_placements as (
        select library, folder_id from playlist_folder_member
        where origin = 'imported' and playlist_id = ${stored.id}
        for update
      )
      insert into playlist_folder_member (library, folder_id, origin, playlist_id)
      select library, folder_id, 'imported', ${id} from previous_placements
      on conflict (library, origin, playlist_id) do nothing
    `)
    await tx.delete(playlist).where(eq(playlist.id, stored.id))
  }
  const now = new Date()
  const values = {
    name: legacy
      ? name
      : await uniquePlaylistName(
          tx,
          id,
          name,
          target.source === 'spotify' ? target.ownerName : null,
        ),
    source: target.source,
    addedToLibrary: true,
    catalogProvider: target.source === 'spotify' ? 'spotify' : null,
    catalogExternalId: target.source === 'spotify' ? target.spotifyId : null,
    spotifyId: target.source === 'spotify' ? target.spotifyId : null,
    ownerName: target.source === 'spotify' ? target.ownerName : null,
    description: target.source === 'spotify' ? target.description : null,
    artworkUrl: target.source === 'spotify' ? target.artworkUrl : null,
    spotifyUrl:
      target.source === 'spotify' ? playlistUrl(target.spotifyId) : null,
    snapshotId: target.source === 'spotify' ? target.snapshotId : null,
    importedAt: now,
    checkedAt: now,
    spotifyEditable: !(target.source === 'spotify' && target.publicSnapshot),
    ...(target.source === 'spotify' &&
      (target.publicSnapshot || stored?.source === null) && {
        syncSchedule: 'off',
        syncUserId: null,
      }),
  }
  await tx
    .insert(playlist)
    .values({ id, kind: 'playlist', ...values })
    .onConflictDoUpdate({ target: playlist.id, set: values })
}

function loadWriteState(database: Pick<Transaction, 'select'>, jobId: string) {
  const {
    phase,
    cursor,
    detailOffset,
    playlistId,
    invalid,
    skipped,
    trackCount,
    removed,
  } = spotifyPlaylistImportWrite
  return database
    .select({
      jobId: spotifyPlaylistImportWrite.jobId,
      phase,
      cursor,
      detailOffset,
      playlistId,
      invalid,
      skipped,
      trackCount,
      removed,
    })
    .from(spotifyPlaylistImportWrite)
    .where(eq(spotifyPlaylistImportWrite.jobId, jobId))
}

function saveWriteState(
  tx: Transaction,
  state: WriteState,
  changes: Partial<Omit<WriteRow, 'jobId'>>,
) {
  return tx
    .update(spotifyPlaylistImportWrite)
    .set(changes)
    .where(eq(spotifyPlaylistImportWrite.jobId, state.jobId))
}

async function collectTracks(
  tx: Transaction,
  state: WriteState,
  pages: NormalizedSpotifyPlaylistPage[],
  complete: boolean,
  publicImport: boolean,
) {
  const tracks = new Map<
    string,
    typeof spotifyPlaylistImportTrack.$inferInsert
  >()
  let { invalid, skipped } = state
  for (const {
    page,
    entries,
    invalid: pageInvalid,
    skipped: pageSkipped,
  } of pages) {
    invalid += pageInvalid
    skipped += pageSkipped
    for (const { position, track } of entries) {
      if (!track) continue
      const addedAt = parseOptionalDate(track.addedAt)
      const first = tracks.get(track.spotifyTrackId)
      if (!first)
        tracks.set(track.spotifyTrackId, {
          jobId: state.jobId,
          spotifyId: track.spotifyTrackId,
          firstPage: page,
          firstPosition: position,
          addedAt,
          data: track,
        })
      else if (addedAt && (!first.addedAt || addedAt < first.addedAt))
        first.addedAt = addedAt
    }
  }
  if (tracks.size)
    await tx
      .insert(spotifyPlaylistImportTrack)
      .values([...tracks.values()])
      .onConflictDoUpdate({
        target: [
          spotifyPlaylistImportTrack.jobId,
          spotifyPlaylistImportTrack.spotifyId,
        ],
        set: {
          addedAt: sql`least(${spotifyPlaylistImportTrack.addedAt}, excluded.added_at)`,
        },
      })
  if (!complete) {
    await saveWriteState(tx, state, {
      cursor: state.cursor + pages.length,
      invalid,
      skipped,
    })
    return
  }
  const [totals] = await tx
    .select({ trackCount: count() })
    .from(spotifyPlaylistImportTrack)
    .where(eq(spotifyPlaylistImportTrack.jobId, state.jobId))
  const trackCount = totals?.trackCount ?? 0
  if (publicImport && skipped && !trackCount)
    throw refused(
      'The selected source did not return exact Spotify track IDs. Nothing was imported.',
    )
  if (invalid > 0 && invalid >= trackCount)
    throw refused(
      'Spotify returned tracks in a form this application does not recognise. Nothing was imported.',
    )
  await saveWriteState(tx, state, {
    phase: trackCount ? 'reference' : 'details',
    cursor: 0,
    invalid,
    skipped,
    trackCount,
  })
}

type TrackClaim = {
  spotifyId: string
  match: NonNullable<StagedTrack['match']>
  candidateId: string | null
}

async function findTrackClaims(
  tx: Transaction,
  rows: StagedTrack[],
  phase: MatchPhase,
): Promise<TrackClaim[]> {
  const tracks = rows.map(({ data }) =>
    NormalizedSpotifyPlaylistTrackSchema.parse(data),
  )
  const blocked = (spotifyId: string): TrackClaim => ({
    spotifyId,
    match: 'blocked',
    candidateId: null,
  })
  if (phase === 'reference') {
    const references = await resolveSpotifyImportReferences(tx, tracks)
    return [
      ...[...references.blocked].map(blocked),
      ...[...references.ids].map(
        ([spotifyId, candidateId]): TrackClaim => ({
          spotifyId,
          match: 'exact',
          candidateId,
        }),
      ),
      ...[...references.candidates].flatMap(([candidateId, ids]) =>
        ids.map(
          (spotifyId): TrackClaim => ({
            spotifyId,
            match: 'reference',
            candidateId,
          }),
        ),
      ),
    ]
  }
  if (phase === 'core') {
    const discoveries = await resolveSpotifyRecordingGaps(tx, tracks, new Map())
    return discoveries.flatMap((media): TrackClaim[] => {
      const spotifyId = media.externalId
      const candidateId = discoveryCoreTarget(media)
      if (discoveryCoreBlocked(media)) return [blocked(spotifyId)]
      return candidateId ? [{ spotifyId, match: 'core', candidateId }] : []
    })
  }
  const candidates = await resolveSpotifyTrackIds(tx, tracks, {
    choosingOneCandidate: true,
  })
  return [...candidates].map(([spotifyId, candidateId]) => ({
    spotifyId,
    candidateId,
    match: 'album',
  }))
}

const matchingOrder = {
  reference: { higherPriority: ['exact'], next: 'core' },
  core: { higherPriority: ['exact', 'reference'], next: 'album' },
  album: { higherPriority: ['exact', 'reference', 'core'], next: 'details' },
} satisfies Record<
  MatchPhase,
  { higherPriority: string[]; next: WriteState['phase'] }
>

async function matchTracks(
  tx: Transaction,
  state: WriteState,
  phase: MatchPhase,
) {
  const rows = await tx
    .select()
    .from(spotifyPlaylistImportTrack)
    .where(
      and(
        eq(spotifyPlaylistImportTrack.jobId, state.jobId),
        gt(spotifyPlaylistImportTrack.firstPosition, state.cursor),
        isNull(spotifyPlaylistImportTrack.match),
      ),
    )
    .orderBy(spotifyPlaylistImportTrack.firstPosition)
    .limit(MATCH_BATCH)
  const claims = await findTrackClaims(tx, rows, phase)
  if (claims.length)
    await tx.execute(sql`
      update spotify_playlist_import_track staged
      set match = claim.match, candidate_id = claim."candidateId"
      from jsonb_to_recordset(${JSON.stringify(claims)}::jsonb)
        as claim("spotifyId" text, "candidateId" text, match text)
      where staged.job_id = ${state.jobId} and staged.spotify_id = claim."spotifyId"`)
  const last = rows.at(-1)
  if (last && rows.length === MATCH_BATCH) {
    await saveWriteState(tx, state, { cursor: last.firstPosition })
    return
  }
  // Resolve contention against all pages before writing any native IDs.
  const { higherPriority, next } = matchingOrder[phase]
  await tx.execute(sql`
    with contested as materialized (
      select candidate_id
      from spotify_playlist_import_track
      where job_id = ${state.jobId}
        and match = any(${sql.param([...higherPriority, phase])}::text[])
      group by candidate_id having count(*) > 1
    )
    update spotify_playlist_import_track staged
    set match = ${phase === 'reference' ? 'blocked' : null}, candidate_id = null
    from contested
    where staged.job_id = ${state.jobId} and staged.match = ${phase}
      and staged.candidate_id = contested.candidate_id`)
  await saveWriteState(tx, state, { phase: next, cursor: 0 })
}

async function writePage(
  tx: Transaction,
  state: WriteState,
  capture: Capture,
  page: NormalizedSpotifyPlaylistPage,
) {
  const rows = await tx
    .select()
    .from(spotifyPlaylistImportTrack)
    .where(
      and(
        eq(spotifyPlaylistImportTrack.jobId, state.jobId),
        eq(spotifyPlaylistImportTrack.firstPage, page.page),
        inArray(
          spotifyPlaylistImportTrack.firstPosition,
          page.entries.map(({ position }) => position),
        ),
      ),
    )
  const tracks = rows.map(({ data }) =>
    NormalizedSpotifyPlaylistTrackSchema.parse(data),
  )
  const claims = rows.flatMap(({ candidateId }) =>
    candidateId ? [candidateId] : [],
  )
  const available = tracks.length
    ? await tx
        .select({
          id: mediaItem.id,
          spotifyId: libraryTrack.spotifyTrackId,
          title: mediaItem.title,
        })
        .from(libraryTrack)
        .innerJoin(mediaItem, eq(mediaItem.id, libraryTrack.mediaItemId))
        .where(
          or(
            inArray(
              libraryTrack.spotifyTrackId,
              tracks.map(({ spotifyTrackId }) => spotifyTrackId),
            ),
            and(
              inArray(libraryTrack.mediaItemId, claims),
              isNull(libraryTrack.spotifyTrackId),
              sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
            ),
          ),
        )
    : []
  const ids = new Map<string, string>(
    available.flatMap(({ id, spotifyId }) =>
      spotifyId ? [[spotifyId, id]] : [],
    ),
  )
  const stillAvailable = new Set(
    available.filter(({ spotifyId }) => !spotifyId).map(({ id }) => id),
  )
  // A manual correction can happen between staging and this page. A staged
  // claim still has to be admissible under the current references/album.
  const pending = rows.filter(
    ({ spotifyId, candidateId }) =>
      candidateId && stillAvailable.has(candidateId) && !ids.has(spotifyId),
  )
  const pendingIds = new Set(pending.map(({ spotifyId }) => spotifyId))
  const currentRefs = await resolveSpotifyImportReferences(
    tx,
    tracks.filter(({ spotifyTrackId }) => pendingIds.has(spotifyTrackId)),
  )
  const referenceOwners = new Map(
    [...currentRefs.candidates].flatMap(([id, nativeIds]) =>
      nativeIds.map((native): [string, string] => [native, id]),
    ),
  )
  const albumIds = new Set(
    pending.filter((row) => row.match === 'album').map((row) => row.spotifyId),
  )
  const albumOwners = await resolveSpotifyTrackIds(
    tx,
    tracks.filter(({ spotifyTrackId }) => albumIds.has(spotifyTrackId)),
    { choosingOneCandidate: true },
  )
  const preserved = new Set<string>()
  const pendingCore = new Map<string, string>(
    rows.flatMap(({ spotifyId, candidateId, match }) =>
      candidateId &&
      match === 'core' &&
      stillAvailable.has(candidateId) &&
      !ids.has(spotifyId)
        ? [[spotifyId, candidateId]]
        : [],
    ),
  )
  const discoveries = await resolveSpotifyRecordingGaps(
    tx,
    tracks.filter(({ spotifyTrackId }) => pendingCore.has(spotifyTrackId)),
    new Map(),
  )
  const coreOwners = new Map(
    discoveries.map((media) => [media.externalId, discoveryCoreTarget(media)]),
  )
  for (const { spotifyId, candidateId, match } of rows) {
    if (ids.has(spotifyId) || !candidateId || !stillAvailable.has(candidateId))
      continue
    if (currentRefs.blocked.has(spotifyId) || match === 'exact') continue
    const referenceOwner = referenceOwners.get(spotifyId)
    if (
      (match === 'reference' || referenceOwner) &&
      referenceOwner !== candidateId
    )
      continue
    if (match === 'album' && albumOwners.get(spotifyId) !== candidateId)
      continue
    if (match === 'core' && coreOwners.get(spotifyId) !== candidateId) continue
    ids.set(spotifyId, candidateId)
    if (match === 'reference' || match === 'core') preserved.add(candidateId)
  }
  const priorTitles = new Map(available.map(({ id, title }) => [id, title]))
  const renamed = tracks.flatMap(({ spotifyTrackId, title }) => {
    const id = ids.get(spotifyTrackId)
    if (!id) return []
    const priorTitle = priorTitles.get(id)
    return priorTitle && title !== priorTitle
      ? [{ spotifyTrackId, id, title: priorTitle }]
      : []
  })
  if (renamed.length)
    await tx.execute(sql`
      update spotify_playlist_import_track staged
      set prior_track = jsonb_build_object('id', prior.id, 'title', prior.title)
      from jsonb_to_recordset(${JSON.stringify(renamed)}::jsonb)
        as prior("spotifyTrackId" text, id text, title text)
      where staged.job_id = ${state.jobId} and staged.spotify_id = prior."spotifyTrackId"`)
  await markCoreSpotifyProjections(
    tx,
    discoveries.flatMap((media) => {
      const id = ids.get(media.externalId)
      return id && discoveryCoreBasis(media, id)
        ? [{ kind: 'track', id, externalId: media.externalId }]
        : []
    }),
  )
  await writeSpotifyPlaylistTrackDetails(tx, tracks, ids, preserved, {
    source: capture.target.source,
    playlistId: state.playlistId,
    jobId: state.jobId,
    recordedAt: capture.startedAt.toISOString(),
    publicImport:
      capture.target.source === 'spotify' && !!capture.target.publicSnapshot,
  })
  // A track's first page and its evidence commit together, so ordinary orphan
  // cleanup can retain the new discovery even before the playlist admits it.
  const observeOnly =
    capture.target.source === 'spotify' && capture.target.observeOnly === true
  await observeSpotifyPlaylistPageBatch(
    tx,
    state.playlistId,
    page,
    {
      jobId: state.jobId,
      snapshot:
        capture.target.source === 'spotify' ? capture.target.snapshotId : null,
      complete: true,
    },
    { preserveNativeRecording: !observeOnly },
  )
  for (const media of discoveries)
    await recordDiscoveryCoreMatch(
      tx,
      media,
      ids.get(media.externalId) ?? spotifyTrackItemId(media.externalId),
      state.jobId,
    )
}

const MemberIdsSchema = z.array(z.object({ media_item_id: z.string() }))
const PriorTracksSchema = z.array(
  z.object({ id: z.string(), title: z.string() }),
)

async function publishMembership(
  tx: Transaction,
  state: WriteState,
  capture: Capture,
  target: IdentifiedPlaylist,
) {
  const { id } = target
  const formerPlaylists =
    target.stored && target.stored.id !== id ? [id, target.stored.id] : [id]
  const priorTracks = PriorTracksSchema.parse(
    (
      await tx.execute(sql`
    select mi.id, mi.title
    from playlist_item pi join library_track lt on lt.media_item_id = pi.media_item_id
    join media_item mi on mi.id = lt.media_item_id
    where pi.playlist_id = any(${sql.param(formerPlaylists)}::text[])
    union
    select mi.id, mi.title from spotify_playlist_import_track staged
    join library_track lt on lt.spotify_track_id = staged.spotify_id
    join media_item mi on mi.id = lt.media_item_id where staged.job_id = ${state.jobId}
    union
    select prior_track->>'id', prior_track->>'title'
    from spotify_playlist_import_track
    where job_id = ${state.jobId} and prior_track is not null`)
    ).rows,
  )
  await publishPlaylist(tx, capture.target, target)
  const observeOnly =
    capture.target.source === 'spotify' && capture.target.observeOnly === true
  if (id !== state.playlistId)
    await tx
      .update(catalogObservation)
      .set({ subjectId: id })
      .where(
        and(
          eq(catalogObservation.jobId, state.jobId),
          eq(catalogObservation.subjectKind, 'playlist'),
          eq(catalogObservation.subjectId, state.playlistId),
          eq(catalogObservation.operation, 'playlist-contents'),
        ),
      )
  await tx.execute(sql`
    delete from playlist_item pi using library_track lt
    where pi.playlist_id = ${id} and lt.media_item_id = pi.media_item_id
      and not exists (select 1 from playlist_pending_addition pending
        where pending.playlist_id = pi.playlist_id and pending.media_item_id = pi.media_item_id
          and pending.state in ('pending', 'not-sent'))
      and not exists (select 1 from spotify_playlist_import_track staged
        where staged.job_id = ${state.jobId} and staged.spotify_id = lt.spotify_track_id)`)
  const members = MemberIdsSchema.parse(
    (
      await tx.execute(sql`
    insert into playlist_item (playlist_id, media_item_id, position, added_at, admits_to_library)
    select ${id}, lt.media_item_id, row_number() over (order by staged.first_position),
      staged.added_at, ${!observeOnly}
    from spotify_playlist_import_track staged join library_track lt
      on lt.spotify_track_id = staged.spotify_id
    where staged.job_id = ${state.jobId}
    on conflict (playlist_id, media_item_id) do update set position = excluded.position,
      added_at = excluded.added_at,
      admits_to_library = playlist_item.admits_to_library or excluded.admits_to_library,
      musicbrainz_core_snapshot_id = null, musicbrainz_series_run_id = null
    returning media_item_id`)
    ).rows,
  )
  if (members.length !== state.trackCount)
    throw refused(
      'The library changed while this playlist was imported. The previous playlist was kept.',
    )
  // A remote removal can leave a local repeat as the only membership.
  // Its Undo must own that membership until Spotify holds the track again.
  await tx.execute(sql`
    with waiting as (
      select a.id, a.media_item_id, row_number() over (
        partition by a.media_item_id order by a.sequence, a.album_position) as ordinal
      from playlist_pending_addition a where a.playlist_id = ${id}
        and a.state in ('pending','not-sent') and a.media_item_id is not null
    ), local_only as (
      update playlist_item pi set admits_to_library = false
      from waiting w
      where pi.playlist_id = ${id} and pi.media_item_id = w.media_item_id
        and w.ordinal = 1 and not exists (
          select 1 from spotify_playlist_import_track staged
          join library_track lt on lt.spotify_track_id = staged.spotify_id
          where staged.job_id = ${state.jobId} and lt.media_item_id = w.media_item_id)
      returning pi.media_item_id
    )
    update playlist_pending_addition a set membership_created =
      (w.ordinal = 1 and exists (select 1 from local_only where media_item_id = w.media_item_id))
    from waiting w where a.id = w.id`)
  if (!observeOnly)
    await tx.execute(sql`
      with admitted as (
        update media_item mi set in_library = true
        from playlist_item pi join library_track lt on lt.media_item_id = pi.media_item_id
        where pi.playlist_id = ${id} and mi.id = lt.media_item_id and not mi.in_library
          and pi.admits_to_library returning mi.id
      )
      insert into track_duplicate_dirty (transaction_id)
      select txid_current() where exists (select 1 from admitted)
      on conflict do nothing`)
  const snapshot =
    capture.target.source === 'spotify' ? capture.target.snapshotId : null
  await observeCatalogOccurrence(
    tx,
    { kind: 'playlist', id },
    {
      provider: 'spotify',
      operation: 'playlist-contents',
      occurrenceKey: snapshot ?? state.jobId,
      jobId: state.jobId,
      details: {
        snapshot,
        version: state.jobId,
        complete: true,
        total: capture.total,
        ...(capture.target.source === 'spotify' &&
          capture.target.publicSnapshot && {
            publicSourceRevision: capture.target.publicSourceRevision ?? null,
            publicProvider: capture.target.publicSnapshot.provider,
            publicVersion: capture.target.publicSnapshot.version,
          }),
      },
    },
  )
  const memberIds = members.map(({ media_item_id }) => media_item_id)
  const currentMembers = new Set(memberIds)
  const obsoleteIds = [
    ...new Set(
      priorTracks
        .map(({ id: trackId }) => trackId)
        .filter((trackId) => !currentMembers.has(trackId)),
    ),
  ]
  const removed = await removeOrphanTracks(tx, obsoleteIds, {
    deferDuplicateRefresh: true,
  })
  await refreshTrackAddedDates(tx, [...memberIds, ...obsoleteIds])
  await saveWriteState(tx, state, {
    phase: 'published',
    playlistId: id,
    removed,
    priorTracks,
  })
  return publishedResult({ ...state, playlistId: id, removed })
}

type Published = {
  kind: 'published'
  playlistId: string
  removed: number
  trackCount: number
  skipped: number
}

function publishedResult({
  playlistId,
  removed,
  trackCount,
  invalid,
  skipped,
}: WriteState): Published {
  return {
    kind: 'published',
    playlistId,
    removed,
    trackCount,
    skipped: skipped + invalid,
  }
}

type WriteResult = Published | { kind: 'continue' } | { kind: 'superseded' }

/** Each continuation commits one bounded slice, or atomically publishes a complete capture. */
export async function advanceSpotifyPlaylistImportWrites(
  context: TaskJobContext,
  capture: Capture,
  onPublished?: (tx: Transaction, result: Published) => Promise<void>,
): Promise<WriteResult> {
  const [previous] = await loadWriteState(db, capture.captureJobId)
  async function published(tx: Transaction, result: Published) {
    await onPublished?.(tx, result)
    return result
  }
  if (previous?.phase === 'published') {
    const result = publishedResult(previous)
    return onPublished
      ? context.checkpoint((tx) => published(tx, result))
      : result
  }
  const phase = previous?.phase ?? 'collect'
  const cursor = previous?.cursor ?? 0
  const pages: NormalizedSpotifyPlaylistPage[] = []
  if (phase === 'collect' || phase === 'details') {
    const limit = phase === 'collect' ? COLLECT_PAGE_BATCH : 1
    for (
      let page = cursor + 1;
      page <= Math.min(cursor + limit, capture.pageCount);
      page += 1
    )
      pages.push(await capture.readPage(page))
    await context.activity(
      phase === 'collect'
        ? 'Preparing playlist tracks'
        : 'Saving track details and source evidence',
      {
        done: cursor,
        total: capture.pageCount,
        unit: 'pages',
      },
    )
  } else if (phase === 'publish')
    await context.activity('Saving playlist membership')
  else await context.activity('Matching playlist tracks to the library')

  const checkpoint = (offset: number) =>
    context.checkpoint(async (tx): Promise<WriteResult> => {
      const [current] = await loadWriteState(tx, capture.captureJobId).for(
        'update',
      )
      if (current?.phase === 'published')
        return published(tx, publishedResult(current))
      if (
        current?.phase !== previous?.phase ||
        current?.cursor !== previous?.cursor ||
        (current?.detailOffset ?? 0) !== offset
      )
        return { kind: 'continue' }
      const advance = async (): Promise<WriteResult> => {
        const target = await identifyPlaylist(
          tx,
          capture.target,
          phase === 'publish',
        )
        if (
          capture.target.source === 'spotify' &&
          capture.target.publicSnapshot &&
          target.stored?.source === 'spotify' &&
          target.stored.spotifyEditable
        )
          throw refused(PUBLIC_IMPORT_EDITABLE)
        if (
          phase === 'publish' &&
          capture.target.source === 'spotify' &&
          capture.target.publicSnapshot &&
          context.requestedByUserId
        )
          await requirePublicSpotifyImportEligibility(
            context.requestedByUserId,
            capture.target.spotifyId,
            tx,
          )
        if (
          (target.stored?.importedAt &&
            target.stored.importedAt > capture.startedAt) ||
          (target.stored?.source === 'spotify' &&
            target.stored.snapshotId === null &&
            target.stored.updatedAt > capture.startedAt)
        )
          return { kind: 'superseded' }
        const [state] = current
          ? [current]
          : await tx
              .insert(spotifyPlaylistImportWrite)
              .values({ jobId: capture.captureJobId, playlistId: target.id })
              .onConflictDoNothing()
              .returning()
        if (!state) return { kind: 'continue' }
        const nextPage = cursor + pages.length
        if (state.phase === 'collect')
          await collectTracks(
            tx,
            state,
            pages,
            nextPage === capture.pageCount,
            capture.target.source === 'spotify' &&
              !!capture.target.publicSnapshot,
          )
        else if (state.phase === 'details') {
          const page = pages[0]
          if (page) {
            await writePage(tx, state, capture, {
              ...page,
              entries: page.entries.slice(offset, offset + DETAIL_BATCH),
            })
            if (offset + DETAIL_BATCH < page.entries.length) {
              await saveWriteState(tx, state, {
                detailOffset: offset + DETAIL_BATCH,
              })
              return { kind: 'continue' }
            }
          }
          await saveWriteState(tx, state, {
            detailOffset: 0,
            cursor: nextPage,
            phase: nextPage === capture.pageCount ? 'publish' : state.phase,
          })
        } else if (state.phase === 'publish') {
          const result = await publishMembership(tx, state, capture, target)
          await logJob(
            context.jobId,
            'info',
            'Playlist membership and source evidence saved.',
            {},
            tx,
          )
          return published(tx, result)
        } else if (state.phase !== 'published')
          await matchTracks(tx, state, state.phase)
        return { kind: 'continue' }
      }
      // Collect and match only update the capture's private staging rows.
      return phase === 'details' || phase === 'publish'
        ? withOptimisticLibraryWrites(tx, advance)
        : advance()
    })
  try {
    // Amortize queue delivery overhead while committing between small batches.
    let offset = previous?.detailOffset ?? 0
    const end = phase === 'details' ? (pages[0]?.entries.length ?? 0) : 0
    do {
      const step = await checkpoint(offset)
      if (step.kind !== 'continue') return step
      offset += DETAIL_BATCH
    } while (offset < end)
    return { kind: 'continue' }
  } catch (error) {
    if (isLibraryWriteConflict(error)) return { kind: 'continue' }
    throw error
  }
}
