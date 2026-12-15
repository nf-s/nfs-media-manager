import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { PaginationQuerySchema } from '@repo/schemas/common'
import {
  SpotifyReleaseCandidateSchema,
  SpotifyReleasePageSchema,
  SpotifyReleaseReviewSchema,
  type SpotifyReleaseChoice,
} from '@repo/schemas/spotify-release-review'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { normalizedBarcode } from '@/lib/sonovault-album-match'
import {
  spotifyAlbumIdSql,
  spotifyAlbumReferenceSql,
} from '@/lib/spotify-album-id-sql'
import {
  coreProvider,
  spotifyTrackReferenceTypes,
} from '@/lib/musicbrainz-reference-identities'
import { accepted, independentTraceSql } from './musicbrainz-id-pass/library'
import { spotifyReleaseDecision } from '@/schemas/db'
import { nonredundantTrackRow, unarchivedMedia } from './browse'
import { lockInteractiveCatalogWrites } from './catalog-write-lock'
import type { ChangeReader } from './library-change-effect'
import { getLibraryChange, recordChange } from './library-changes'
import { mediaItemSubject, recordMatchDecision } from './match-decisions'
import {
  manualSpotifyClaim,
  rawSpotifyAlbumReleaseIds,
  spotifyClaimProblem,
  spotifyClaimVersion,
  spotifyReleaseMembers,
} from './spotify-release-claims'
import {
  spotifyReleaseEffect,
  storedSpotifyReleaseChoice,
} from './spotify-release-effect'

const releaseId = spotifyAlbumIdSql(sql`lt.spotify_album_id`)
const visibleTracks = sql`from library_track lt join media_item on media_item.id=lt.media_item_id
  where media_item.media_type='track' and lt.spotify_album_id is not null
    and ${unarchivedMedia} and ${nonredundantTrackRow}
    and not exists(select from catalog_media_alias ma where ma.alias_id=lt.media_item_id)`
const artists = sql`array(select coalesce(c.credited_as,a.name) from media_credit c
  join artist a on a.id=c.artist_id where c.media_item_id=m.id and c.role='artist'
  order by c.billing_order,a.id)`

/** Count releases, not warnings repeated on several tracks or on both detail tabs. */
export async function listSpotifyReleaseReviews({
  page,
  size,
}: z.infer<typeof PaginationQuerySchema>) {
  const { rows } = await db.execute(sql`
    with conflicts as materialized (
      select * from (${spotifyReleaseMembers()}) members where hidden or candidate_count>1
    ), impacted as materialized (
      select spotify_id, count(*) filter(where t.in_library)::int as library_tracks,
        count(*) filter(where not t.in_library)::int as outside_tracks
      from (select ${releaseId} as spotify_id,media_item.in_library ${visibleTracks}) t
      join conflicts using(spotify_id) group by spotify_id
    ), page as (
      select * from impacted order by library_tracks desc,outside_tracks desc,spotify_id
      limit ${size} offset ${(page - 1) * size}
    )
    select (select count(*)::int from impacted) as total,
      coalesce(jsonb_agg(jsonb_build_object(
        'spotifyAlbumId',p.spotify_id,'title',m.title,'artists',${artists},
        'libraryTracks',p.library_tracks,'outsideTracks',p.outside_tracks,
        'candidateCount',c.candidate_count,'hidden',c.hidden)
        order by p.library_tracks desc,p.outside_tracks desc,p.spotify_id),'[]'::jsonb) as items
    from page p join conflicts c using(spotify_id) join media_item m on m.id=c.sample_id`)
  const result = z
    .object({ total: z.number(), items: SpotifyReleasePageSchema.shape.items })
    .parse(rows[0])
  return SpotifyReleasePageSchema.parse({
    page,
    size,
    totalCount: result.total,
    pageCount: Math.ceil(result.total / size),
    items: result.items,
  })
}

function changed() {
  return new ServerError({
    statusCode: 409,
    message: 'The Spotify release matches changed. Review them again.',
  })
}

const CandidateRow = SpotifyReleaseCandidateSchema.extend({
  redirected: z.boolean(),
  referenceVersion: z.string().nullable(),
  passOnly: z.boolean(),
  barcodes: z.array(z.string()),
})

/** Compare independent product codes locally. Only the shared flag leaves the review. */
function sharedBarcodeAlbums(candidates: z.infer<typeof CandidateRow>[]) {
  const first = new Map<string, string>()
  const shared = new Set<string>()
  for (const { id, barcodes } of candidates) {
    for (const value of barcodes) {
      const code = normalizedBarcode(value)
      if (!code) continue
      const owner = first.get(code)
      if (owner === undefined) first.set(code, id)
      else if (owner !== id) shared.add(owner).add(id)
    }
  }
  return shared
}

/** A comparison hint only. Two independently supported candidates get no label. */
function strongerCandidate(candidates: z.infer<typeof CandidateRow>[]) {
  const [first, ...others] = candidates
  if (
    !first ||
    !others.length ||
    first.editionOfId ||
    first.musicBrainzRule ||
    !first.spotifyReference ||
    !(first.spotifyObservation || first.spotifySnapshot)
  )
    return
  if (
    others.every(
      (c) =>
        !c.inLibrary &&
        !c.editionOfId &&
        c.passOnly &&
        c.copiedUrl &&
        c.spotifyUrl &&
        !c.spotifyObservation &&
        !c.spotifySnapshot &&
        !c.trackCount &&
        c.musicBrainzRule &&
        !['release', 'edition'].includes(c.musicBrainzRule),
    )
  )
    return first.id
}

/** A read-only comparison. Opening the ordinary album link may record an observation. */
export async function spotifyReleasePlan(
  reader: ChangeReader,
  spotifyAlbumId: string,
  trackId?: string,
) {
  const previous = await storedSpotifyReleaseChoice(reader, spotifyAlbumId)
  const { rows } = await reader.execute(sql`
    with claims as (
      select r.album_id, coalesce(ma.media_item_id,r.album_id) as target
      from (${rawSpotifyAlbumReleaseIds(undefined, sql`=${spotifyAlbumId}`)}) r
      left join catalog_media_alias ma on ma.alias_id=r.album_id
    )
    select m.id,m.title,m.in_library as "inLibrary",m.artwork_url as "artworkUrl",
      to_char(m.release_date,'YYYY-MM-DD') as "releaseDate", ${artists} as artists,
      a.edition_of_id as "editionOfId", c.redirected,
      m.metadata->>'legacyHidden' is not distinct from 'true' as hidden,
      t.total as "trackCount",case when t.total>0 and ${trackId ?? null}::text is not null then t.listed end as "listsTrack",
      coalesce(${spotifyAlbumIdSql(sql`a.spotify_url`)}=${spotifyAlbumId},false) as "spotifyUrl",
      r.direct as "spotifyReference",r.rule as "musicBrainzRule",r.source as "musicBrainzReleaseId",
      r.copied as "copiedUrl", ${spotifyClaimVersion(sql`m.id`, sql`${spotifyAlbumId}`)} as "referenceVersion",
      array(select distinct r.external_id from provider_reference r where r.media_item_id=m.id
        and r.reference_type in ('upc','ean','barcode','digital-upc') and ${accepted(sql`r.metadata`)}
        and (r.metadata->'musicBrainzLocal' is null or ${independentTraceSql})
        order by r.external_id) as barcodes,
      not exists(select from provider_reference r where r.media_item_id=m.id
        and ${spotifyAlbumIdSql(sql`r.external_id`)}=${spotifyAlbumId}
        and ((r.provider=${coreProvider} and r.reference_type='spotify-album')
          or (${spotifyAlbumReferenceSql(sql`r.provider`, sql`r.reference_type`, true)}
            and (r.metadata->'musicBrainzLocal' is null or ${independentTraceSql})))) as "passOnly",
      (select k.change_id from library_keep_separate k where k.kind='album'
        and (k.low_id=m.id or k.high_id=m.id) and k.change_id is not null
        order by k.created_at desc,k.change_id limit 1) as "keepSeparateChangeId",
      exists(select from catalog_observation o where o.media_item_id=m.id and o.provider='spotify'
        and o.target_kind='album') as "spotifyObservation",
      exists(select from provider_snapshot s where s.media_item_id=m.id and s.provider='spotify'
        and s.normalized_data->'references' @> jsonb_build_array(
          jsonb_build_object('referenceType','album','externalId',${spotifyAlbumId}::text))) as "spotifySnapshot",
      manual.agrees as "manualMatch",
      case when m.metadata->>'legacyHidden'='true' then 'This matching album is hidden.'
        when c.redirected then 'Review the redirected album in Sources first.'
        when manual.agrees is false then 'The manual Spotify link does not match this release. Check this album’s Sources.'
        else ${spotifyClaimProblem(sql`m.id`, sql`${spotifyAlbumId}::text`)} end as blocked
    from (select target, bool_or(target<>album_id) as redirected from claims group by target) c
    join media_item m on m.id=c.target and m.media_type='album'
    cross join lateral (${manualSpotifyClaim(sql`m.id`, sql`${spotifyAlbumId}::text`)}) manual
    cross join lateral (select edition_of_id,spotify_url from album where media_item_id=m.id offset 0) a
    cross join lateral (select count(*)::int total,bool_or(track_media_item_id=${trackId ?? null}::text) listed
      from track where album_media_item_id=m.id) t
    cross join lateral (
      select coalesce(bool_or(pr.provider='spotify' and pr.metadata->'musicBrainzLocal' is null
          and pr.metadata->>'inferredByCore' is distinct from 'true'),false) as direct,
        max(pr.metadata#>>'{musicBrainzLocal,decidedBy}') as rule,
        max(pr.metadata#>>'{musicBrainzLocal,source,mbid}') as source,
        coalesce(bool_or((pr.metadata#>'{musicBrainzLocal,columns}') ? 'album.spotify_url'),false) as copied
      from provider_reference pr where pr.media_item_id=m.id
        and ${spotifyAlbumReferenceSql(sql`pr.provider`, sql`pr.reference_type`, true)}
        and ${spotifyAlbumIdSql(sql`pr.external_id`)}=${spotifyAlbumId}
    ) r
    order by "spotifySnapshot" desc, "spotifyReference" desc, "spotifyObservation" desc, m.id`)
  // Keep reviews without a manual choice byte-for-byte compatible with
  // revisions already recorded in History for Redo.
  const candidates = CandidateRow.extend({
    manualMatch: z.boolean().nullable(),
  })
    .array()
    .parse(rows)
    .map(({ manualMatch, ...candidate }) => {
      if (manualMatch) candidate.manualSpotifyMatch = true
      return candidate
    })
  const impacts = await reader.execute(sql`
    select media_item.id,media_item.title,media_item.in_library as "inLibrary",
      exists(select from provider_reference r where r.media_item_id=lt.media_item_id
        and r.provider='spotify' and r.reference_type=any(${sql.param(spotifyTrackReferenceTypes)}::text[])
        and r.external_id=lt.spotify_track_id and (r.metadata->>'verified'='false'
          or r.metadata->>'rejected'='true' or r.metadata->>'superseded'='true')) as rejected
    ${visibleTracks} and ${releaseId}=${spotifyAlbumId} order by media_item.in_library desc,media_item.id`)
  const tracks = SpotifyReleaseReviewSchema.shape.tracks.element
    .extend({ rejected: z.boolean() })
    .array()
    .parse(impacts.rows)
  if (trackId && !tracks.some((t) => t.id === trackId)) throw changed()
  const members = candidates.filter((c) => c.inLibrary)
  const effective = members.length ? members : candidates
  // A release opened directly from Add or an album link must include the
  // outside records that block that action, even with one library match.
  const active =
    await reader.execute(sql`select 1 from (${spotifyReleaseMembers([spotifyAlbumId], !trackId)}) matches
    where hidden or candidate_count>1`)
  if (!active.rows.length || !effective.length) throw changed()
  const manual = candidates.filter((c) => c.manualSpotifyMatch)
  const [preferred] = manual
  const blocked =
    candidates.find((c) => c.blocked)?.blocked ??
    (manual.length > 1
      ? 'Multiple albums were manually matched to this release. Check their Spotify links in Sources.'
      : preferred && members.length && !preferred.inLibrary
        ? 'The manual match is outside the library. Check its Spotify link and the library album’s Sources.'
        : null) ??
    (tracks.some((t) => t.rejected)
      ? 'Review the rejected Spotify track match in Sources first.'
      : null)
  const revision = createStableId(
    'release',
    JSON.stringify([spotifyAlbumId, trackId, previous, candidates, tracks]),
  )
  const libraryTracks = tracks.filter((t) => t.inLibrary).length
  const shared = sharedBarcodeAlbums(candidates)
  const stronger =
    blocked || previous || preferred || shared.size
      ? undefined
      : strongerCandidate(candidates)
  const review = SpotifyReleaseReviewSchema.parse({
    spotifyAlbumId,
    revision,
    previousTargetId: previous?.targetId ?? null,
    blocked,
    tracks,
    libraryTracks,
    outsideTracks: tracks.length - libraryTracks,
    candidates: candidates.map((c) => ({
      ...c,
      ...(c.id === stronger ? { strongerEvidence: true } : {}),
      ...(shared.has(c.id) ? { sharedBarcode: true } : {}),
      blocked:
        c.blocked ??
        (preferred && !c.manualSpotifyMatch
          ? 'Another album was manually matched to this Spotify release.'
          : members.length && !c.inLibrary
            ? 'A library album already claims this release.'
            : null),
    })),
  })
  const evidence = candidates.map(({ id, referenceVersion, inLibrary }) => ({
    id,
    version: referenceVersion,
    member: inLibrary,
  }))
  return { review, previous, evidence }
}

/** Add can honour the album the owner kept without choosing a Spotify
 * destination for other tracks. Edition membership alone isn't a choice. */
export async function isKeptSpotifyAlbum(
  reader: ChangeReader,
  spotifyAlbumId: string,
  albumId: string,
) {
  const { review, previous } = await spotifyReleasePlan(reader, spotifyAlbumId)
  if (previous || review.blocked || review.candidates.length < 2) return false
  const kept = review.candidates.find((candidate) => candidate.id === albumId)
  if (!kept || kept.editionOfId || kept.blocked) return false
  const others = review.candidates.filter(
    (candidate) => candidate.id !== albumId,
  )
  if (
    others.some(
      (candidate) => candidate.inLibrary || candidate.editionOfId !== albumId,
    )
  )
    return false
  const { rows } = await reader.execute(sql`
    select 1 from library_change c
    join library_change_effect e on e.change_id=c.id and e.type='album-edition'
    where kind='album' and actor='owner' and action='merge' and undone_at is null
      and target->>'id'=${albumId}
      and e.record_ids @> ${sql.param([albumId])}::text[]
      and e.payload->'steps' @> ${JSON.stringify(others.map(({ id }) => ({ id, to: albumId })))}::jsonb
      and sources @> ${JSON.stringify(others.map(({ id }) => ({ id })))}::jsonb
    limit 1`)
  return rows.length > 0
}

export async function readSpotifyReleaseReview(
  spotifyAlbumId: string,
  trackId?: string,
) {
  return (await spotifyReleasePlan(db, spotifyAlbumId, trackId)).review
}

export async function chooseSpotifyRelease(
  spotifyAlbumId: string,
  input: SpotifyReleaseChoice,
  userId: string | null,
) {
  return db.transaction(async (tx) => {
    await lockInteractiveCatalogWrites(tx)
    await tx.execute(sql`select id from media_item where id in (
      select album_id from (${rawSpotifyAlbumReleaseIds(undefined, sql`=${spotifyAlbumId}`)}) claims
    ) order by id for update`)
    const { review, previous, evidence } = await spotifyReleasePlan(
      tx,
      spotifyAlbumId,
      input.trackId,
    )
    const target = review.candidates.find((c) => c.id === input.targetId)
    if (
      !target ||
      target.blocked ||
      review.blocked ||
      input.revision !== review.revision
    )
      throw changed()
    const otherIds = review.candidates
      .flatMap((c) => (c.id === target.id ? [] : [c.id]))
      .sort()
    if (!otherIds.length) throw changed()
    const choice = { spotifyAlbumId, targetId: target.id, otherIds }
    const changeId = await recordChange(
      tx,
      {
        kind: 'album',
        action: 'spotify-release',
        target: {
          id: target.id,
          title: target.title,
          by: target.artists.join(', '),
        },
      },
      {
        effects: [
          spotifyReleaseEffect.entry(
            {
              choice,
              previous,
              evidence,
              revision: review.revision,
              trackId: input.trackId ?? null,
            },
            [target.id, ...otherIds],
          ),
        ],
      },
    )
    if (!changeId) throw changed()
    const values = { ...choice, changeId }
    await tx.insert(spotifyReleaseDecision).values(values).onConflictDoUpdate({
      target: spotifyReleaseDecision.spotifyAlbumId,
      set: values,
    })
    const subject = await mediaItemSubject(tx, target.id)
    if (subject)
      await recordMatchDecision(tx, {
        subject,
        provider: 'spotify',
        step: 'album-release',
        action: 'choose-candidate',
        origin: 'current-match',
        chosen: { referenceType: 'album', externalId: spotifyAlbumId },
        details: { libraryChangeId: changeId },
        userId,
        supersedes: 'none',
      })
    return getLibraryChange(changeId, tx)
  })
}
