import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { PluginReference } from '@repo/media-plugin-sdk'
import { musicBrainzIdPattern } from '@repo/schemas/musicbrainz-core'
import { albumNameSearchKey } from '@/plugins/builtin/album-provider-helpers'
import {
  createAlbumMatchRejectionPredicate,
  spotifyAlbumReferenceTypes,
} from '@/lib/album-match-identities'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import type { db } from '@/lib/db'
import type { providerReference } from '@/schemas/db'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import type { CatalogMedia } from './catalog-discoveries'
import {
  acceptedRecordingReference,
  effectiveRecordingIdentity,
  effectiveRecordingMbid,
  isRecordingMbidReference,
  recordingMbidCandidates,
} from './effective-recording-mbid'
import {
  coreProvider,
  matchCoreIdentity,
  type CoreIdentity,
  type CoreMatch,
} from './musicbrainz-core-match'
import {
  persistAutomaticCoreMatch,
  readMusicBrainzCoreStates,
} from './musicbrainz-core-state'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const identityResult = z.object({ pos: z.number().int(), id: z.string() })

function serviceReference(
  provider: string,
  referenceType: string,
  externalId: string,
): PluginReference {
  return {
    referenceType,
    externalId,
    isPrimary: false,
    metadata: { sourceProvider: provider },
  }
}

/** Collect keys emitted in the same resolution step into a single shard-grouped read. */
function createDiscoveryReader(
  lane: 'albums' | 'core-entities',
  onError?: () => void,
) {
  const batch = musicBrainzCatalogueBatchLookup(lane)
  if (!batch) return null
  type Record =
    Awaited<ReturnType<typeof batch>> extends Map<string, infer Value>
      ? Value
      : never
  let pending = new Map<string, Array<(row: Record | null) => void>>()
  return (key: string) =>
    new Promise<Record | null>((resolve) => {
      const waiters = pending.get(key)
      if (waiters) {
        waiters.push(resolve)
        return
      }
      if (!pending.size)
        queueMicrotask(async () => {
          const requests = pending
          pending = new Map()
          const results = await batch([...requests.keys()]).catch(() => {
            onError?.()
            return null
          })
          for (const [requested, callbacks] of requests) {
            const record = results?.get(requested) ?? null
            for (const callback of callbacks) callback(record)
          }
        })
      pending.set(key, [resolve])
    })
}

const readers = new WeakMap<
  Transaction,
  Map<string, ReturnType<typeof createDiscoveryReader>>
>()
const unavailable = new WeakSet<Transaction>()
export const coreReadFailed = (tx: Transaction) => unavailable.has(tx)
export function discoveryReader(
  tx: Transaction,
  kind: 'album' | 'track' | 'artist',
) {
  const lane = kind === 'album' ? 'albums' : 'core-entities'
  let lanes = readers.get(tx)
  if (!lanes) {
    lanes = new Map()
    readers.set(tx, lanes)
  }
  if (!lanes.has(lane))
    lanes.set(
      lane,
      createDiscoveryReader(lane, () => unavailable.add(tx)),
    )
  return lanes.get(lane)
}

/** The credited name validates the dump record. Only a typed ID can bridge
 * two artist records, including a previously accepted Core identity. */
export async function resolveCoreArtistCredits(
  tx: Transaction,
  provider: string,
  names: ReadonlyMap<string, string>,
) {
  const results = new Map<string, { match: CoreMatch; id?: string }>()
  if (names.size > 100) {
    const list = [...names]
    for (let i = 0; i < list.length; i += 100) {
      const part = await resolveCoreArtistCredits(
        tx,
        provider,
        new Map(list.slice(i, i + 100)),
      )
      for (const [key, value] of part) results.set(key, value)
    }
    return results
  }
  if (
    !names.size ||
    !['musicbrainz', 'spotify', 'tidal', 'lastfm'].includes(provider)
  )
    return results
  const lookup = discoveryReader(tx, 'artist')
  if (!lookup) return results
  const keys: {
    native: string
    provider: string
    ref: string
    value: string
  }[] = []
  await Promise.all(
    [...names].map(async ([native, title]) => {
      const match = await matchCoreIdentity(
        {
          kind: 'artist',
          title,
          artists: [],
          references: [serviceReference(provider, 'artist', native)],
        },
        lookup,
      )
      if (!match) return
      results.set(native, { match })
      for (const item of match.identities)
        for (const provider of item.provider === 'musicbrainz'
          ? ['musicbrainz', 'lastfm']
          : [item.provider])
          keys.push({
            native,
            provider,
            ref: item.referenceType,
            value: item.externalId,
          })
    }),
  )
  if (!keys.length) return results
  const owners = await tx.execute(sql`
    with keys as (
      select * from jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) as k(native text, provider text, ref text, value text)
    ), owners as (
      select k.native, coalesce(a.merged_into_id,a.id) id from keys k join artist a
        on a.catalog_provider=k.provider and case when k.provider in ('musicbrainz','lastfm')
          then lower(btrim(a.catalog_external_id))=k.value else a.catalog_external_id=k.value end
      union
      select k.native, coalesce(a.merged_into_id,a.id) from keys k join artist_provider_snapshot s
        on s.provider=k.provider and case when k.provider in ('musicbrainz','lastfm')
          then lower(btrim(s.normalized_data->>'externalId'))=k.value else s.normalized_data->>'externalId'=k.value end
      join artist_provider_current_state cs on (cs.artist_id,cs.provider,cs.latest_snapshot_id)=(s.artist_id,s.provider,s.id)
      join artist a on a.id=s.artist_id
      union
      select k.native, coalesce(a.merged_into_id,a.id) from keys k join musicbrainz_core_match m
        on m.status<>'dismissed' and m.evidence @> jsonb_build_object('identities',jsonb_build_array(
          jsonb_build_object('provider',k.provider,'referenceType',k.ref,'externalId',k.value)))
      join artist a on a.id=m.artist_id
    )
    select o.native, o.id, exists (
      select 1 from musicbrainz_core_match m where m.artist_id=o.id and
        (m.status='dismissed' or (m.status='manual' and not exists (
          select from keys k where k.native=o.native and k.provider='musicbrainz' and
          m.evidence @> jsonb_build_object('identities',jsonb_build_array(jsonb_build_object(
            'provider',k.provider,'referenceType',k.ref,'externalId',k.value)))
        )))
    ) or exists (
      select 1 from artist_provider_current_state cs join artist_provider_snapshot s on cs.latest_snapshot_id=s.id
      join keys k on k.native=o.native and k.provider=cs.provider
      where cs.artist_id=o.id and case when k.provider in ('musicbrainz','lastfm')
        then btrim(s.normalized_data->>'externalId') ~* ${musicBrainzIdPattern.source}
          and lower(btrim(s.normalized_data->>'externalId'))<>k.value
        else s.normalized_data->>'externalId'<>k.value end
    ) or exists (
      select 1 from artist a join keys k on k.native=o.native and k.provider=a.catalog_provider
      where a.id=o.id and case when k.provider in ('musicbrainz','lastfm')
        then btrim(a.catalog_external_id) ~* ${musicBrainzIdPattern.source}
          and lower(btrim(a.catalog_external_id))<>k.value
        else a.catalog_external_id<>k.value end
    ) as blocked from owners o`)
  const found = new Set<string>()
  for (const { native, id, blocked } of z
    .array(
      z.object({ native: z.string(), id: z.string(), blocked: z.boolean() }),
    )
    .parse(owners.rows)) {
    const result = results.get(native)
    if (!result) continue
    if (blocked || found.has(native)) results.delete(native)
    else {
      result.id = id
      found.add(native)
    }
  }
  return results
}
const evidence = new WeakMap<CatalogMedia, CoreMatch>()
export const discoveryCoreEvidence = (media: CatalogMedia) =>
  evidence.get(media)
const inferredOwners = new WeakMap<CatalogMedia, string>()
export const discoveryCoreTarget = (media: CatalogMedia) =>
  inferredOwners.get(media)
const conflicts = new WeakSet<CatalogMedia>()
export const discoveryCoreBlocked = (media: CatalogMedia) =>
  conflicts.has(media)

export function blockDiscoveryCore(media: CatalogMedia) {
  conflicts.add(media)
  evidence.delete(media)
  inferredOwners.delete(media)
}

/** Retain the resolver decision when a batch adds local parent or credit details. */
export function withDiscoveryDetails(
  source: CatalogMedia,
  updated: CatalogMedia,
): CatalogMedia {
  const match = evidence.get(source)
  if (match) evidence.set(updated, match)
  const owner = inferredOwners.get(source)
  if (owner) inferredOwners.set(updated, owner)
  if (conflicts.has(source)) conflicts.add(updated)
  return updated
}

/** Mark only previously empty native columns populated through a Core bridge.
 * A later independent confirmation may clear the marker while keeping the ID. */
export async function markCoreSpotifyProjections(
  tx: Transaction,
  entries: readonly {
    kind: 'album' | 'track'
    id: string
    externalId: string
  }[],
) {
  if (!entries.length) return
  await tx.execute(sql`
    with claims as (
      select distinct kind,id,"externalId" as native from jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
        as v(kind text,id text,"externalId" text)
    ), missing as (
      select c.*,case when c.kind='album' then 'spotifyAlbumIdInferredByCore' else 'spotifyTrackIdInferredByCore' end as marker
      from claims c left join album a on c.id=a.media_item_id left join library_track t on c.id=t.media_item_id
      where (c.kind='album' and a.spotify_url is null) or (c.kind='track' and t.spotify_track_id is null)
    ) update media_item m set metadata=coalesce(m.metadata,'{}'::jsonb)||jsonb_build_object(c.marker,c.native)
      from missing c where m.id=c.id and m.metadata->>c.marker is distinct from c.native`)
}

export function withCoreReferenceProvenance(
  ref: typeof providerReference.$inferInsert,
) {
  if (
    ref.provider !== 'spotify' ||
    ref.metadata?.inferredByCore ||
    !['album', 'spotify_album', 'track', 'spotify_track', 'spotify'].includes(
      ref.referenceType,
    )
  )
    return ref
  // A replay may see the cached native field before it needs the index. Keep
  // the original ownership evidence on any newly projected Spotify reference.
  const metadata = ref.metadata ? JSON.stringify(ref.metadata) : null
  return {
    ...ref,
    metadata: sql`case when exists (select from media_item m where m.id=${ref.mediaItemId}
    and (m.metadata->>'spotifyAlbumIdInferredByCore'=${ref.externalId}
      or m.metadata->>'spotifyTrackIdInferredByCore'=${ref.externalId}))
    then coalesce(${metadata}::jsonb,'{}'::jsonb)||'{"inferredByCore":true}'::jsonb else ${metadata}::jsonb end`,
  }
}

export async function resolveSpotifyRecordingGaps(
  tx: Transaction,
  tracks: readonly {
    spotifyTrackId: string
    title: string
    artists: string[]
    durationSec: number | null
    isrc: string | null
  }[],
  existing: Map<string, string>,
) {
  const media = tracks
    .filter((t) => !existing.has(t.spotifyTrackId))
    .map(
      (track) =>
        ({
          kind: 'track',
          provider: 'spotify',
          referenceType: 'track',
          externalId: track.spotifyTrackId,
          title: track.title,
          credits: track.artists.map((name) => ({ name })),
          durationSec: track.durationSec,
          referenceMetadata: { code: track.isrc },
        }) satisfies CatalogMedia,
    )
  const resolved = await resolveCoreDiscoveries(tx, media)
  const claimed = new Map<string, Set<string>>()
  for (const [native, id] of existing) {
    const ids = claimed.get(id) ?? new Set()
    ids.add(native)
    claimed.set(id, ids)
  }
  for (const item of media) {
    const id = resolved.get(item)?.id
    if (!id) continue
    const ids = claimed.get(id) ?? new Set()
    ids.add(item.externalId)
    claimed.set(id, ids)
  }
  for (const item of media) {
    const id = resolved.get(item)?.id
    if (id && claimed.get(id)?.size === 1) existing.set(item.externalId, id)
  }
  return media
}

export function discoveryCoreBasis(media: CatalogMedia, id: string) {
  if (inferredOwners.get(media) !== id) return undefined
  const match = evidence.get(media)
  return (
    match && {
      revision: match.revision,
      matchedBy: match.matchedBy,
      identities: match.identities,
    }
  )
}

export async function recordDiscoveryCoreMatch(
  tx: Transaction,
  media: CatalogMedia,
  id: string,
  jobId?: string,
) {
  const expected = inferredOwners.get(media)
  if (expected && expected !== id) return
  const match = evidence.get(media)
  if (match && media.kind !== 'film')
    await persistAutomaticCoreMatch(tx, { kind: media.kind, id }, match, jobId)
}

function identityVariants(identity: CoreIdentity): CoreIdentity[] {
  const { provider, referenceType, externalId } = identity
  const types =
    provider === 'spotify' && referenceType === 'album'
      ? spotifyAlbumReferenceTypes
      : provider === 'spotify' && referenceType === 'track'
        ? spotifyTrackReferenceTypes
        : [referenceType]
  return [
    ...types.map((type) => ({ provider, referenceType: type, externalId })),
    {
      provider: coreProvider,
      referenceType:
        provider === 'musicbrainz'
          ? referenceType
          : provider + '-' + referenceType,
      externalId,
    },
    ...(provider === 'musicbrainz' &&
    ['release', 'release-group'].includes(referenceType)
      ? [
          {
            provider: 'sonovault',
            referenceType: 'musicbrainz-' + referenceType,
            externalId,
          },
        ]
      : []),
    ...((provider === 'spotify' || provider === 'tidal') &&
    referenceType === 'track'
      ? [
          {
            provider: 'sonovault',
            referenceType: provider + '-track',
            externalId,
          },
        ]
      : []),
  ]
}

function primaryCredits(media: CatalogMedia) {
  return media.credits?.filter(({ role }) => !role || role === 'artist') ?? []
}

/** Look for one existing owner of a corroborated identity. Keep negative and manual
 * decisions authoritative even when a different provider supplied the discovery. */
export async function resolveCoreDiscoveries(
  tx: Transaction,
  entries: readonly CatalogMedia[],
  resolvingScrobbles?: ReadonlyMap<CatalogMedia, [string, string, string]>,
) {
  if (entries.length > 100) {
    const found = new Map<CatalogMedia, { id: string; match: CoreMatch }>()
    for (let start = 0; start < entries.length; start += 100) {
      for (const [media, match] of await resolveCoreDiscoveries(
        tx,
        entries.slice(start, start + 100),
        resolvingScrobbles,
      ))
        found.set(media, match)
    }
    return found
  }
  const result = new Map<CatalogMedia, { id: string; match: CoreMatch }>()
  if (!entries.length) return result
  const keys: {
    pos: number
    kind: string
    provider: string
    ref: string
    value: string
    canonical?: string
    scrobble?: [string, string, string]
  }[] = []
  const matches = new Map<number, CoreMatch>()
  const namedGroups = new Set<number>()
  await Promise.all(
    entries.map(async (media, pos) => {
      evidence.delete(media)
      inferredOwners.delete(media)
      conflicts.delete(media)
      if (media.kind === 'film' || !media.title) return
      const lookup = discoveryReader(tx, media.kind)
      if (!lookup) return
      const references = media.externalId
        ? [
            serviceReference(
              media.provider,
              media.referenceType,
              media.externalId,
            ),
          ]
        : []
      for (const reported of media.reportedIdentities ?? [])
        references.push(
          serviceReference(
            reported.provider,
            reported.referenceType,
            reported.externalId,
          ),
        )
      const code =
        media.referenceMetadata?.code ??
        media.referenceMetadata?.isrc ??
        media.referenceMetadata?.upc
      if (typeof code === 'string')
        references.push(
          serviceReference(
            media.provider,
            media.kind === 'album' ? 'upc' : 'isrc',
            code,
          ),
        )
      const match = await matchCoreIdentity(
        {
          kind: media.kind,
          title: media.title,
          artists: primaryCredits(media).map(({ name }) => name),
          references,
          releaseDate: media.releaseDate?.toISOString(),
          durationSec: media.durationSec ?? undefined,
        },
        lookup,
      )
      if (!match) return
      matches.set(pos, match)
      const identities: (CoreIdentity & { canonical?: string })[] = [
        ...match.identities,
        ...(match.redirects ?? []).map((redirect) => ({
          provider: 'musicbrainz',
          referenceType: redirect.referenceType,
          externalId: redirect.externalId,
          canonical: redirect.canonicalId,
        })),
      ]
      for (const identity of identities) {
        // A group can have several pressings. Sharing it alone cannot identify an edition.
        if (
          (identity.referenceType === 'release-group' ||
            identity.referenceType === 'master') &&
          !(
            media.provider === 'musicbrainz' &&
            media.referenceType === 'release-group'
          )
        ) {
          if (
            match.matchedBy !== 'title-and-artist' ||
            (['spotify', 'tidal', 'discogs'].includes(media.provider) &&
              !(
                media.provider === 'discogs' && media.referenceType === 'master'
              )) ||
            typeof code === 'string' ||
            media.referenceType === 'release'
          )
            continue
          namedGroups.add(pos)
        }
        for (const ref of identityVariants(identity))
          keys.push({
            pos,
            kind: media.kind,
            provider: ref.provider,
            ref: ref.referenceType,
            value: ref.externalId,
            canonical: identity.canonical,
            scrobble: resolvingScrobbles?.get(media),
          })
      }
    }),
  )
  if (!keys.length) {
    for (const [pos, match] of matches) {
      const media = entries[pos]
      if (media) evidence.set(media, match)
    }
    return result
  }
  const owners = await tx.execute(sql`
    with keys as (
      select * from jsonb_to_recordset(${JSON.stringify(keys)}::jsonb)
        as k(pos int, kind text, provider text, ref text, value text, canonical text, scrobble text[])
    ), recording_keys as (
      select * from keys where kind='track' and provider='musicbrainz' and ref='recording'
    ), recording_owners as (
      select k.pos, k.kind, k.value, k.canonical, r.media_item_id as id from recording_keys k join provider_reference r
        on lower(btrim(r.external_id))=k.value
      where r.reference_type in ('recording','recording-mbid','musicbrainz-recording')
        and (${isRecordingMbidReference(sql`r.provider`, sql`r.reference_type`)}
          or (r.provider=${coreProvider} and r.reference_type='recording'))
        and ${acceptedRecordingReference(sql`r.metadata`, sql`r.provider`)}
      union
      select k.pos, k.kind, k.value, k.canonical, o.media_item_id from recording_keys k join provider_reference_override o
        on lower(btrim(o.external_id))=k.value where o.provider='musicbrainz' and o.reference_type='recording'
      union
      select k.pos, k.kind, k.value, k.canonical, l.track_media_item_id from recording_keys k join lastfm_scrobble s
        on s.track_mbid is not null and lower(btrim(s.track_mbid))=k.value
      join lastfm_track_source l using (username,artist_key,track_key)
      where k.scrobble is distinct from array[s.username,s.artist_key,s.track_key]
    ), owners as (
      select c.pos, c.kind, c.id from recording_owners c where ${effectiveRecordingMbid(sql`c.id`)} in (c.value,c.canonical)
      union
      select k.pos, k.kind, r.media_item_id as id from keys k join provider_reference r
        on (r.provider,r.reference_type,r.external_id)=(k.provider,k.ref,k.value)
      where r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
        and r.metadata->>'superseded' is distinct from 'true'
        and not (k.provider in ('musicbrainz',${coreProvider}) and k.ref in ('recording','release','release-group'))
        and not (k.provider='sonovault' and k.ref in ('musicbrainz-release','musicbrainz-release-group'))
        and (k.provider<>'sonovault' or k.ref not in ('spotify-track','tidal-track') or (
          r.metadata->'verified'='true'::jsonb and r.metadata->>'inferredByCore' is distinct from 'true'
        ))
      union
      select k.pos, k.kind, r.media_item_id from keys k join provider_reference r
        on (r.provider,r.reference_type,lower(btrim(r.external_id)))=(k.provider,k.ref,k.value)
      where r.reference_type in ('release','release-group','musicbrainz-release','musicbrainz-release-group')
        and (k.provider in ('musicbrainz',${coreProvider}) or (k.provider='sonovault' and r.metadata->'matchedEdition'='true'::jsonb))
        and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
        and r.metadata->>'superseded' is distinct from 'true' and r.metadata->>'inferredByCore' is distinct from 'true'
      union
      select k.pos,k.kind,o.media_item_id from keys k join provider_reference_override o
        on (o.provider,o.reference_type)=(k.provider,k.ref) and
          case when o.provider='musicbrainz' and o.reference_type in ('release','release-group')
            then lower(btrim(o.external_id))=k.value else o.external_id=k.value end
      where not (k.provider='musicbrainz' and k.ref='recording')
        and not (k.provider='sonovault' and k.ref in ('spotify-track','tidal-track'))
        and not exists (select from provider_reference_override newer where newer.media_item_id=o.media_item_id
        and newer.provider=o.provider and (newer.reference_type=o.reference_type or (o.provider='musicbrainz'
          and o.reference_type in ('release','release-group') and newer.reference_type in ('release','release-group')))
        and (newer.created_at,newer.id)>(o.created_at,o.id))
      union
      select k.pos, k.kind, t.media_item_id from keys k join library_track t on t.spotify_track_id=k.value
      where k.provider='spotify' and k.ref='track' and k.kind='track'
      union
      select k.pos, k.kind, a.media_item_id from keys k join album a
        on a.spotify_url is not null and ${spotifyAlbumIdSql(sql`a.spotify_url`)}=k.value
      where k.provider='spotify' and k.ref='album' and k.kind='album'
    )
    select distinct o.pos, m.id from owners o join media_item m on m.id=o.id and m.media_type::text=o.kind
    where m.metadata->>'legacyHidden' is distinct from 'true'`)
  const grouped = new Map<number, string[]>()
  for (const row of identityResult.array().parse(owners.rows)) {
    const ids = grouped.get(row.pos) ?? []
    ids.push(row.id)
    grouped.set(row.pos, ids)
  }
  const possible = [...grouped].flatMap(([pos, ids]) => {
    const id = ids.length === 1 ? ids[0] : undefined
    const media = entries[pos],
      match = matches.get(pos)
    if (media && ids.length > 1) conflicts.add(media)
    return id && media && match ? [{ pos, media, id, match }] : []
  })
  for (const [pos, match] of matches) {
    const media = entries[pos]
    if (media && !grouped.has(pos)) evidence.set(media, match)
  }
  if (!possible.length) return result
  const corroboratedOwners = await tx.execute(sql`
    select m.id,m.title,t.duration_sec as duration,to_char(m.release_date,'YYYY') as year,al.edition_of_id as parent,
      array(select a.name from media_credit c join artist a on a.id=c.artist_id
        where c.media_item_id=m.id and c.role='artist' order by c.billing_order,a.id) as artists
    from media_item m left join library_track t on t.media_item_id=m.id left join album al on al.media_item_id=m.id
    where m.id=any(${sql.param(possible.map((item) => item.id))}::text[])`)
  const ownerRows = z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        duration: z.number().nullable(),
        year: z.string().nullable(),
        parent: z.string().nullable(),
        artists: z.array(z.string()),
      }),
    )
    .parse(corroboratedOwners.rows)
  const savedOwners = new Map(ownerRows.map((row) => [row.id, row]))
  const compatibleOwners = new Set<number>()
  for (const { media, id, pos, match } of possible) {
    const owner = savedOwners.get(id)
    if (!owner) continue
    const comparison = match.comparison
    const titles = [media.title, comparison?.sourceTitle].filter(
      (name): name is string => Boolean(name),
    )
    if (
      !titles.some(
        (title) =>
          albumNameSearchKey(title) === albumNameSearchKey(owner.title),
      )
    )
      continue
    const credits = primaryCredits(media)
    if (
      owner.artists.length &&
      credits.length &&
      (owner.artists.length !== credits.length ||
        !credits.every(
          (credit, i) =>
            albumNameSearchKey(credit.name) ===
              albumNameSearchKey(owner.artists[i] ?? '') ||
            albumNameSearchKey(comparison?.sourceArtists[i] ?? '') ===
              albumNameSearchKey(owner.artists[i] ?? ''),
        ))
    )
      continue
    const duration = media.durationSec ?? comparison?.sourceDurationSec
    if (
      media.kind === 'track' &&
      owner.duration != null &&
      duration != null &&
      Math.abs(owner.duration - duration) > 2
    )
      continue
    const year =
      media.releaseDate?.getUTCFullYear().toString() ??
      comparison?.sourceDate?.slice(0, 4)
    if (
      namedGroups.has(pos) &&
      (owner.parent ||
        !credits.length ||
        !owner.artists.length ||
        (year && owner.year && year !== owner.year))
    )
      continue
    if (
      media.kind === 'album' &&
      year &&
      owner.year &&
      year !== owner.year &&
      match.identities.some((identity) => identity.referenceType === 'release')
    )
      continue
    compatibleOwners.add(pos)
  }
  const candidates = possible.flatMap(({ pos, media, id, match }) =>
    [
      ...match.identities,
      ...(media.externalId
        ? [
            {
              provider: media.provider,
              referenceType: media.referenceType,
              externalId: media.externalId,
            },
          ]
        : []),
    ]
      .flatMap(identityVariants)
      .map((ref) => ({
        pos,
        id,
        provider: ref.provider,
        ref: ref.referenceType,
        value: ref.externalId,
        equivalents: [
          ref.externalId,
          ...(match.redirects ?? [])
            .filter(
              (redirect) =>
                redirect.canonicalId === ref.externalId &&
                (redirect.referenceType === ref.referenceType ||
                  `musicbrainz-${redirect.referenceType}` ===
                    ref.referenceType),
            )
            .map(({ externalId }) => externalId),
        ],
      })),
  )
  const conflictingRows = await tx.execute(sql`
    with expected as (
      select * from jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
        as k(pos int, id text, provider text, ref text, value text, equivalents text[])
    ), recording_decisions as (
      select k.pos, k.id from expected k
      left join lateral ${effectiveRecordingIdentity(sql`k.id`)} active on true
      where k.provider='musicbrainz' and k.ref='recording' and (
        not (active.external_id=any(k.equivalents)) or (active.external_id is null and exists (
          select from (${recordingMbidCandidates(sql`k.id`)}) c where not (c.external_id=any(k.equivalents))
        )) or (active.manual is distinct from true and exists (
          select from provider_reference r where r.media_item_id=k.id and r.provider='musicbrainz'
            and r.reference_type='recording' and lower(btrim(r.external_id))=any(k.equivalents)
            and r.metadata->>'superseded' is distinct from 'true'
            and (r.metadata->>'verified'='false' or r.metadata->>'rejected'='true')
        ))
      )
    ), decisions as (
      select pos,id from recording_decisions
      union
      select k.pos, r.media_item_id as id from expected k join provider_reference r
        on (r.media_item_id,r.provider,r.reference_type)=(k.id,k.provider,k.ref)
      cross join lateral (select case when k.provider in ('musicbrainz',${coreProvider},'sonovault')
        and k.ref in ('release','release-group','musicbrainz-release','musicbrainz-release-group')
        then lower(btrim(r.external_id)) else r.external_id end value) stored
      where r.metadata->>'superseded' is distinct from 'true'
        and not (k.provider in ('musicbrainz',${coreProvider}) and k.ref='recording')
        and (k.provider<>'sonovault' or k.ref not in ('musicbrainz-release','musicbrainz-release-group')
          or r.metadata->'matchedEdition'='true'::jsonb)
        and (k.provider<>'sonovault' or k.ref not in ('spotify-track','tidal-track') or (
          r.metadata->>'inferredByCore' is distinct from 'true'
            and (r.metadata->'verified'='true'::jsonb or r.metadata->>'rejected'='true')
        ))
        and case when r.metadata->>'verified'='false' or r.metadata->>'rejected'='true'
          then stored.value=any(k.equivalents) else not (stored.value=any(k.equivalents)) end
      union
      select k.pos, k.id from expected k cross join lateral (
        select o.external_id from provider_reference_override o
        where (o.media_item_id,o.provider,o.reference_type)=(k.id,k.provider,k.ref)
        order by o.created_at desc,o.id desc limit 1
      ) r
      where not (k.provider='musicbrainz' and k.ref='recording')
        and not (k.provider='sonovault' and k.ref in ('spotify-track','tidal-track'))
        and case when k.provider='musicbrainz' and k.ref in ('release','release-group')
          then not (lower(btrim(r.external_id))=any(k.equivalents)) else r.external_id<>k.value end
      union
      select k.pos,k.id from expected k join library_track t on t.media_item_id=k.id
      where k.provider='spotify' and k.ref='track' and t.spotify_track_id<>k.value
      union
      select k.pos,k.id from expected k join album a on a.media_item_id=k.id
      where k.provider='spotify' and k.ref='album' and ${spotifyAlbumIdSql(sql`a.spotify_url`)}<>k.value
    ) select distinct pos,id from decisions`)
  const blocked = new Set(
    identityResult
      .array()
      .parse(conflictingRows.rows)
      .map((row) => row.pos),
  )
  const states = await readMusicBrainzCoreStates(tx, {
    mediaItemIds: possible.map((item) => item.id),
  })
  const rejected = await readAlbumMatchRejectionsForItems(
    tx,
    possible
      .filter((item) => item.media.kind === 'album')
      .map((item) => item.id),
  )
  for (const { pos, id, media, match } of possible) {
    const decisions = rejected.get(id) ?? []
    const state = states.media.get(id)
    const manualConflict =
      state?.status === 'manual' &&
      match.identities.some(
        (identity) =>
          identity.provider === 'musicbrainz' &&
          !state.evidence.identities.some(
            (other) =>
              other.provider === identity.provider &&
              other.referenceType === identity.referenceType &&
              other.externalId === identity.externalId,
          ),
      )
    if (
      !compatibleOwners.has(pos) ||
      state?.status === 'dismissed' ||
      manualConflict ||
      blocked.has(pos) ||
      candidates.some(
        (ref) =>
          ref.pos === pos &&
          ref.equivalents.some((externalId) =>
            createAlbumMatchRejectionPredicate(
              ref.provider,
              decisions,
            )({ referenceType: ref.ref, externalId }),
          ),
      )
    ) {
      conflicts.add(media)
      continue
    }
    evidence.set(media, match)
    inferredOwners.set(media, id)
    result.set(media, { id, match })
  }
  return result
}
