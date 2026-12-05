import { lockLibraryTrackWrites } from '@/services/library-write-coordination'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import {
  albumDisplayArtists,
  readCoreSeriesArtistCredits,
} from '@repo/schemas/album-artist-credits'
import {
  MusicBrainzIdSchema,
  type MusicBrainzCoreSelection,
} from '@repo/schemas/musicbrainz-core'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createAlbumMatchRejectionPredicate,
  isAcceptedAlbumReference,
} from '@/lib/album-match-identities'
import {
  coreProvider,
  typedMusicBrainzReference,
} from '@/lib/musicbrainz-reference-identities'
import {
  album,
  artist,
  catalogObservation,
  mediaCredit,
  mediaItem,
  musicBrainzSeriesMatchVeto,
  playlistItem,
  providerCurrentState,
  providerReference,
  providerReferenceOverride,
} from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { coreSeriesArtistCreditEvidence } from './album-artist-credits'
import {
  acceptedCoreSeriesImportReference,
  agreedCoreSeriesImportPin,
  readCollectionImportClaimsForScopes,
  readCoreSeriesImportObservations,
} from './musicbrainz-core-import-evidence'
import { readMusicBrainzCoreStates } from './musicbrainz-core-state'
import { readVerifiedCollectionAlbums } from './musicbrainz-series-saved-albums'
import { readPinnedSeriesRosterPage } from './pinned-series-roster'

type SeriesRankMember = {
  id: string
  entityType: string
  title: string
  artist: string | null
  relationId?: number
  uniqueCreditTitle?: boolean
}

type RankMatch = { albumId: string; matchId: string; reason: string }
export type SeriesExactOwners = ReadonlyMap<
  string,
  readonly { albumId: string }[]
>

const liveProvider = 'musicbrainz'
const groupType = 'release-group'
const exactReason = 'The saved MusicBrainz release-group ID matches.'
const importReason =
  'The saved MusicBrainz collection import identifies this album.'
const creditReason = 'The title and complete artist credit match uniquely.'
const candidateLimit = 100
type MatchDatabase =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]
const nativeAlbumId = (groupId: string) =>
  createStableId(
    'catalog-album',
    JSON.stringify([liveProvider, groupType, groupId]),
  )
const token = z.tuple([
  MusicBrainzIdSchema,
  z.number().int().min(1).max(1_000_000),
  MusicBrainzIdSchema,
  z.number().int().positive().max(2_147_483_647).nullable(),
  z.string().min(1).max(500),
])

export const SeriesRankMatchIdSchema = z
  .string()
  .max(4300)
  .regex(/^[A-Za-z0-9_-]+$/)

function address(value: unknown) {
  return MusicBrainzIdSchema.safeParse(
    typeof value === 'string' ? value.trim() : value,
  ).data
}

export function seriesRankMemberKey({
  id,
  relationId,
}: Pick<SeriesRankMember, 'id' | 'relationId'>) {
  return relationId === undefined ? id : `${id}:${relationId}`
}

function matchId(
  seriesId: string,
  page: number,
  member: SeriesRankMember,
  albumId: string,
) {
  return Buffer.from(
    JSON.stringify(
      token.parse([
        seriesId,
        page,
        member.id,
        member.relationId ?? null,
        albumId,
      ]),
    ),
  ).toString('base64url')
}

/** Keep weak or rejected claims visible to the resolver so they cannot turn into a title match. */
async function exactOwners(groupIds: string[]) {
  const input = groupIds.map((id) => ({
    group_id: id,
    native_id: nativeAlbumId(id),
    identity: {
      identities: [
        { provider: liveProvider, referenceType: groupType, externalId: id },
      ],
    },
  }))
  // A roster page can use indexed point lookups. A broad directory cohort
  // can contain thousands of groups, so collect Core claims in a single pass.
  const coreClaims =
    groupIds.length <= 100
      ? sql`select w.group_id,c.media_item_id from wanted w join musicbrainz_core_match c
          on c.status <> 'dismissed' and c.evidence @> w.identity
        union
        select w.group_id,c.media_item_id from wanted w join musicbrainz_core_match c
          on c.status = 'dismissed' and c.evidence @> w.identity`
      : sql`select w.group_id,c.media_item_id from musicbrainz_core_match c
        cross join lateral jsonb_array_elements(case when jsonb_typeof(c.evidence->'identities')='array'
          then c.evidence->'identities' else '[]'::jsonb end) i
        join wanted w on i->>'externalId'=w.group_id
        where c.media_item_id is not null and i->>'provider'='musicbrainz' and i->>'referenceType'='release-group'`
  const { rows } = await db.execute(sql`
    with wanted as (
      select * from jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
        as w(group_id text, native_id text, identity jsonb)
    ), claims as (
      select w.group_id, r.media_item_id
      from wanted w join provider_reference r on lower(btrim(r.external_id)) = w.group_id
      where r.reference_type in ('release-group', 'musicbrainz-release-group')
        and ((r.provider in ('musicbrainz', 'musicbrainz-core') and r.reference_type = 'release-group')
          or (r.provider = 'sonovault' and r.reference_type = 'musicbrainz-release-group'
            and r.metadata->>'matchedEdition' = 'true'))
      union
      select w.group_id, o.media_item_id from wanted w join provider_reference_override o
        on lower(btrim(o.external_id)) = w.group_id
      where o.provider = 'musicbrainz' and o.reference_type = 'release-group'
        and not exists (
          select 1 from provider_reference_override newer
          where newer.media_item_id = o.media_item_id and newer.provider = o.provider
            and newer.reference_type in ('release-group', 'release')
            and (newer.created_at, newer.id) > (o.created_at, o.id)
        )
      union
      ${coreClaims}
      union
      select w.group_id, w.native_id from wanted w
      join media_item m on m.id = w.native_id
    )
    select c.group_id as "groupId", c.media_item_id as "albumId"
    from claims c join album a on a.media_item_id = c.media_item_id
    where not exists (select 1 from catalog_media_alias r where r.alias_id = c.media_item_id)
  `)
  return groupRows(
    z.array(z.object({ groupId: z.string(), albumId: z.string() })).parse(rows),
    (row) => row.groupId,
  )
}

async function textOwners(members: SeriesRankMember[]) {
  if (!members.length) return new Map<string, { albumId: string }[]>()
  const input = members.map((member) => ({
    rank_key: seriesRankMemberKey(member),
    title: member.title,
  }))
  const { rows } = await db.execute(sql`
    with wanted as (
      select * from jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
        as w(rank_key text, title text)
    )
    select w.rank_key as "rankKey", m.id as "albumId"
    from wanted w cross join lateral (
      select m.id from media_item m join album a on a.media_item_id = m.id
      where m.media_type = 'album'
        and lower(trim(regexp_replace(m.title, '[[:space:]]+', ' ', 'g')))
          = lower(trim(regexp_replace(w.title, '[[:space:]]+', ' ', 'g')))
        and m.metadata->>'legacyHidden' is distinct from 'true'
        and not exists (select 1 from catalog_media_alias r where r.alias_id = m.id)
      limit ${candidateLimit + 1}
    ) m
  `)
  return groupRows(
    z.array(z.object({ rankKey: z.string(), albumId: z.string() })).parse(rows),
    (row) => row.rankKey,
  )
}

function groupRows<Row>(rows: Row[], key: (row: Row) => string) {
  const grouped = new Map<string, Row[]>()
  for (const row of rows) {
    const id = key(row)
    const items = grouped.get(id)
    if (items) items.push(row)
    else grouped.set(id, [row])
  }
  return grouped
}

async function candidateEvidence(ids: string[], database: MatchDatabase = db) {
  // A transaction uses one PostgreSQL connection. Ordinary reads use the pool.
  let pending: Promise<unknown> = Promise.resolve()
  const read = <Result>(query: () => PromiseLike<Result>) => {
    if (database === db) return Promise.resolve(query())
    const result = pending.then(query)
    pending = result
    return result
  }
  const [albums, credits, references, overrides, live, core, rejections] =
    await Promise.all([
      read(() =>
        database
          .select({
            id: mediaItem.id,
            editionOfId: album.editionOfId,
            sourceCredit: coreSeriesArtistCreditEvidence,
          })
          .from(mediaItem)
          .innerJoin(album, eq(album.mediaItemId, mediaItem.id))
          .where(
            and(
              inArray(mediaItem.id, ids),
              eq(mediaItem.mediaType, 'album'),
              sql`${mediaItem.metadata}->>'legacyHidden' is distinct from 'true'`,
              sql`not exists (select 1 from catalog_media_alias r where r.alias_id = ${mediaItem.id})`,
            ),
          ),
      ),
      read(() =>
        database
          .select({
            id: mediaCredit.mediaItemId,
            artistId: mediaCredit.artistId,
            name: sql<string>`coalesce(${mediaCredit.creditedAs}, ${artist.name})`,
            billingOrder: mediaCredit.billingOrder,
          })
          .from(mediaCredit)
          .innerJoin(artist, eq(artist.id, mediaCredit.artistId))
          .where(
            and(
              inArray(mediaCredit.mediaItemId, ids),
              eq(mediaCredit.role, 'artist'),
            ),
          ),
      ),
      read(() =>
        database
          .select()
          .from(providerReference)
          .where(
            and(
              inArray(providerReference.mediaItemId, ids),
              inArray(providerReference.provider, [
                liveProvider,
                coreProvider,
                'sonovault',
              ]),
              inArray(providerReference.referenceType, [
                groupType,
                'release',
                'musicbrainz-release-group',
                'musicbrainz-release',
              ]),
            ),
          ),
      ),
      read(() =>
        database
          .select()
          .from(providerReferenceOverride)
          .where(
            and(
              inArray(providerReferenceOverride.mediaItemId, ids),
              eq(providerReferenceOverride.provider, liveProvider),
              inArray(providerReferenceOverride.referenceType, [
                groupType,
                'release',
              ]),
            ),
          )
          .orderBy(
            asc(providerReferenceOverride.createdAt),
            asc(providerReferenceOverride.id),
          ),
      ),
      read(() =>
        database
          .select({
            id: providerCurrentState.mediaItemId,
            groupId: sql<unknown>`${providerCurrentState.payload} #>> '{releaseGroup,id}'`,
            releaseId: sql<unknown>`coalesce(
            ${providerCurrentState.payload} #>> '{catalogue,releaseEdition,id}',
            ${providerCurrentState.payload} #>> '{release,id}'
          )`,
          })
          .from(providerCurrentState)
          .where(
            and(
              inArray(providerCurrentState.mediaItemId, ids),
              eq(providerCurrentState.provider, liveProvider),
              eq(providerCurrentState.status, 'ready'),
            ),
          ),
      ),
      read(() => readMusicBrainzCoreStates(database, { mediaItemIds: ids })),
      read(() => readAlbumMatchRejectionsForItems(database, ids)),
    ])
  const byId = groupRows(credits, (row) => row.id)
  const refsById = groupRows(references, (row) => row.mediaItemId)
  const choicesById = groupRows(overrides, (row) => row.mediaItemId)
  const liveById = new Map(live.map((row) => [row.id, row]))
  return new Map(
    albums.map((row) => [
      row.id,
      {
        ...row,
        credits: byId.get(row.id) ?? [],
        references: refsById.get(row.id) ?? [],
        selection: choicesById.get(row.id)?.at(-1),
        live: liveById.get(row.id),
        core: core.media.get(row.id),
        rejections: rejections.get(row.id) ?? [],
      },
    ]),
  )
}

type Candidate =
  Awaited<ReturnType<typeof candidateEvidence>> extends Map<string, infer T>
    ? T
    : never

function orderedCreditMatches(candidate: Candidate, source: string) {
  const sourceCredits = readCoreSeriesArtistCredits(candidate.sourceCredit)
  const credits = albumDisplayArtists({
    credits: candidate.credits.map(({ artistId, name, billingOrder }) => ({
      id: artistId,
      role: 'artist',
      name,
      billingOrder,
    })),
    sourceArtistCredits: sourceCredits,
  }).sort((a, b) => a.billingOrder - b.billingOrder)
  const folded = (text: string) =>
    text.trim().replace(/\s+/gu, ' ').toLowerCase()
  const artists = credits.map((credit) => folded(credit.name))
  if (
    !artists.length ||
    artists.some((name) => !name) ||
    new Set(credits.map(({ billingOrder }) => billingOrder)).size !==
      artists.length
  )
    return false
  let remaining = folded(source)
  for (const [index, name] of artists.entries()) {
    if (index === artists.length - 1) return remaining === name
    if (!remaining.startsWith(name)) return false
    const join =
      /^(?:\s*[,;&+\/×]\s*| (?:and|feat\.?|featuring|ft\.?|vs\.?|with|x) )/u.exec(
        remaining.slice(name.length),
      )
    if (!join) return false
    remaining = remaining.slice(name.length + join[0].length)
  }
  return false
}

function permits(
  candidate: Candidate,
  groupId: string,
  tier: 'exact' | 'import' | 'credit',
  releaseId?: string,
) {
  const { core, live, references, selection, rejections } = candidate
  if (
    core?.status === 'dismissed' ||
    (tier === 'credit' && candidate.editionOfId)
  )
    return false

  const canonical = (identity: MusicBrainzCoreSelection) =>
    core?.evidence.redirects?.find(
      (redirect) =>
        redirect.referenceType === identity.referenceType &&
        redirect.externalId === identity.externalId,
    )?.canonicalId ?? identity.externalId
  const rejects = [liveProvider, coreProvider].map((provider) =>
    createAlbumMatchRejectionPredicate(provider, rejections),
  )
  const rejected = (referenceType: string, externalId: string) =>
    rejects.some(
      (test) =>
        test({ referenceType, externalId }) ||
        test({
          referenceType: 'url',
          externalId: `https://musicbrainz.org/${referenceType}/${externalId}`,
        }),
    )
  if (rejected(groupType, groupId)) return false

  const coreIds =
    core?.evidence.identities
      .filter(({ provider }) => provider === liveProvider)
      .flatMap(({ referenceType, externalId }) => {
        const id = address(externalId)
        return id &&
          (referenceType === groupType || referenceType === 'release')
          ? [{ referenceType, externalId: id }]
          : []
      }) ?? []
  const coreGroups = new Set(
    coreIds
      .filter((id) => id.referenceType === groupType)
      .map((id) => id.externalId),
  )
  if (core && (coreGroups.size !== 1 || !coreGroups.has(groupId))) return false

  const effective = (
    referenceType: MusicBrainzCoreSelection['referenceType'],
    value: unknown,
  ) => {
    const externalId = address(value)
    return externalId ? canonical({ referenceType, externalId }) : undefined
  }
  const liveGroup = effective(groupType, live?.groupId)
  if (liveGroup && liveGroup !== groupId) return false
  const liveRelease = effective('release', live?.releaseId)
  const groupIds = new Set([...coreGroups, ...(liveGroup ? [liveGroup] : [])])
  if (tier === 'import') groupIds.add(groupId)
  const coreReleases = new Set(
    coreIds
      .filter((id) => id.referenceType === 'release')
      .map((id) => id.externalId),
  )
  if (
    releaseId &&
    (rejected('release', releaseId) ||
      (liveRelease && liveRelease !== releaseId) ||
      [...coreReleases].some((id) => id !== releaseId))
  )
    return false
  let hasEdition = !!liveRelease || coreReleases.size > 0
  const explicit = address(selection?.externalId)
  if (selection) {
    if (!explicit || rejected(selection.referenceType, explicit)) return false
    if (selection.referenceType === groupType) {
      const selectedGroup = canonical({
        referenceType: groupType,
        externalId: explicit,
      })
      if (selectedGroup !== groupId) return false
      groupIds.add(selectedGroup)
    } else {
      const release = canonical({
        referenceType: 'release',
        externalId: explicit,
      })
      if (releaseId && release !== releaseId) return false
      if (
        !(liveGroup === groupId && liveRelease === release) &&
        !(coreGroups.has(groupId) && coreReleases.has(release))
      )
        return false
    }
  }
  let provisional = false
  for (const ref of references) {
    const id = address(ref.externalId)
    if (!id) continue
    const s = typedMusicBrainzReference('album', {
      ...ref,
      metadata: { ...ref.metadata, sourceProvider: ref.provider },
    })
    if (s) {
      if (rejected(s.referenceType, id)) return false
      if (
        ref.provider === coreProvider &&
        !core &&
        ref.metadata?.verified !== true &&
        !acceptedCoreSeriesImportReference(ref)
      )
        continue
      if (
        s.referenceType === groupType &&
        ref.metadata?.collectionScanProvisional === true
      )
        provisional = true
      else if (s.referenceType === groupType) groupIds.add(canonical(s))
      else hasEdition = true
    } else if (
      id === groupId &&
      (ref.referenceType === groupType ||
        ref.referenceType === 'musicbrainz-release-group') &&
      !isAcceptedAlbumReference(ref)
    )
      return false
  }
  if ([...groupIds].some((id) => id !== groupId)) return false
  if (!groupIds.size && (provisional || hasEdition)) return false
  if (tier === 'exact' && !groupIds.size)
    return candidate.id === nativeAlbumId(groupId)
  return true
}

/** Apply the same saved identity decisions to a caller's proposed association. */
export async function readSeriesGroupMatchGuard(
  ids: string[],
  database: MatchDatabase = db,
) {
  const candidates = ids.length
    ? await candidateEvidence(ids, database)
    : undefined
  return (
    albumId: string,
    groupId: string,
    tier: Parameters<typeof permits>[2],
    releaseId?: string,
  ) => {
    const candidate = candidates?.get(albumId)
    return (
      candidate !== undefined && permits(candidate, groupId, tier, releaseId)
    )
  }
}

/** Infer an association for the page. Keep the roster and the library unchanged on reads. */
export async function readSeriesRankMatches(
  seriesId: string,
  members: readonly SeriesRankMember[],
  page: number,
  collectionId?: string | null,
): Promise<Map<string, RankMatch>> {
  const [result] = await readScopedSeriesRankMatches([
    { seriesId, members, page, collectionId },
  ])
  return result ?? new Map()
}

type SeriesRankScope = {
  seriesId: string
  members: readonly SeriesRankMember[]
  page: number
  collectionId?: string | null
}

export async function readScopedSeriesRankMatches(
  scopes: readonly SeriesRankScope[],
  knownExactOwners?: SeriesExactOwners,
) {
  const inputs = scopes.map((scope) => {
    const ranks = scope.members.filter(
      (member) =>
        member.entityType === 'release_group' &&
        address(member.id) === member.id,
    )
    return {
      ...scope,
      ranks,
      groupIds: [...new Set(ranks.map(({ id }) => id))],
    }
  })
  const groupIds = [...new Set(inputs.flatMap(({ groupIds }) => groupIds))]
  if (!groupIds.length) return inputs.map(() => new Map<string, RankMatch>())
  const [exact, imported] = await Promise.all([
    knownExactOwners ?? exactOwners(groupIds),
    readCollectionImportClaimsForScopes(
      inputs.flatMap(({ collectionId, seriesId, groupIds }) =>
        collectionId ? [{ collectionId, seriesId, groupIds }] : [],
      ),
    ),
  ])
  const text = await textOwners(
    inputs.flatMap(({ ranks, collectionId }) =>
      ranks.filter(
        (member) =>
          !exact.has(member.id) &&
          !(collectionId && imported.get(collectionId)?.has(member.id)) &&
          member.uniqueCreditTitle === true &&
          member.artist?.trim(),
      ),
    ),
  )
  const importOwners = new Map<string, Map<string, string>>()
  for (const [collection, byGroup] of imported) {
    const owners = new Map<string, string>()
    for (const [groupId, claims] of byGroup) {
      if (claims.size !== 1) continue
      const [owner] = claims.keys()
      const exactClaims = exact.get(groupId)
      if (
        owner &&
        claims.get(owner) &&
        (!exactClaims ||
          (exactClaims.length === 1 && exactClaims[0]?.albumId === owner))
      )
        owners.set(groupId, owner)
    }
    importOwners.set(collection, owners)
  }
  const candidateIds = new Set<string>()
  for (const rows of exact.values())
    if (rows.length === 1 && rows[0]) candidateIds.add(rows[0].albumId)
  for (const rows of text.values())
    if (rows.length <= candidateLimit)
      for (const row of rows) candidateIds.add(row.albumId)
  const importIds = [
    ...new Set(
      [...importOwners.values()].flatMap((owners) => [...owners.values()]),
    ),
  ]
  for (const id of importIds) candidateIds.add(id)
  if (!candidateIds.size) return inputs.map(() => new Map<string, RankMatch>())
  const ids = [...candidateIds]
  const [candidates, vetoes, observations] = await Promise.all([
    (async () => {
      const rows = new Map<string, Candidate>()
      for (let start = 0; start < ids.length; start += 4_000) {
        const batch = await candidateEvidence(ids.slice(start, start + 4_000))
        for (const [id, candidate] of batch) rows.set(id, candidate)
      }
      return rows
    })(),
    readSeriesRankVetoesForScopes(
      inputs.map(({ seriesId }) => seriesId),
      groupIds,
    ),
    readCoreSeriesImportObservations(importIds),
  ])
  const vetoByGroup = groupRows(
    vetoes,
    (row) => `${row.seriesId}:${row.groupId}`,
  )
  const observationByAlbum = groupRows(
    observations.flatMap((row) =>
      row.albumId === null ? [] : [{ ...row, albumId: row.albumId }],
    ),
    (row) => row.albumId,
  )
  return inputs.map(({ seriesId, page, ranks, collectionId }) => {
    const result = new Map<string, RankMatch>()
    const owners = collectionId ? importOwners.get(collectionId) : undefined
    for (const member of ranks) {
      const key = seriesRankMemberKey(member)
      const exactClaims = exact.get(member.id)
      const named = text.get(key) ?? []
      if ((exactClaims?.length ?? 0) > 1 || named.length > candidateLimit)
        continue
      const namedMatches = named.filter((row) => {
        const candidate = candidates.get(row.albumId)
        return !!(
          candidate &&
          member.artist &&
          orderedCreditMatches(candidate, member.artist)
        )
      })
      const exactId = exactClaims?.[0]?.albumId
      const exactCandidate =
        exactId === undefined ? undefined : candidates.get(exactId)
      const importId = owners?.get(member.id)
      const importCandidate =
        importId === undefined ? undefined : candidates.get(importId)
      const creditId =
        namedMatches.length === 1 ? namedMatches[0]?.albumId : undefined
      const creditCandidate =
        creditId === undefined ? undefined : candidates.get(creditId)
      const importPin =
        importCandidate &&
        agreedCoreSeriesImportPin(
          importCandidate.references.filter(
            ({ provider }) =>
              provider === liveProvider || provider === coreProvider,
          ),
          observationByAlbum.get(importCandidate.id) ?? [],
        )
      const match =
        exactCandidate && permits(exactCandidate, member.id, 'exact')
          ? { candidate: exactCandidate, reason: exactReason }
          : importCandidate &&
              importPin?.groupId === member.id &&
              permits(importCandidate, member.id, 'import')
            ? { candidate: importCandidate, reason: importReason }
            : creditCandidate && permits(creditCandidate, member.id, 'credit')
              ? { candidate: creditCandidate, reason: creditReason }
              : undefined
      if (!match) continue
      const { candidate, reason } = match
      if (
        vetoByGroup
          .get(`${seriesId}:${member.id}`)
          ?.some(
            (veto) =>
              veto.albumId === candidate.id &&
              (member.relationId === undefined ||
                veto.relationId === member.relationId),
          )
      )
        continue
      result.set(key, {
        albumId: candidate.id,
        matchId: matchId(seriesId, page, member, candidate.id),
        reason,
      })
    }
    return result
  })
}

export async function readSeriesRankVetoes(
  seriesId: string,
  groupIds: string[],
  database: MatchDatabase = db,
) {
  return readSeriesRankVetoesForScopes([seriesId], groupIds, database)
}

export async function readSeriesRankVetoesForScopes(
  seriesIds: readonly string[],
  groupIds: readonly string[],
  database: MatchDatabase = db,
) {
  return groupIds.length && seriesIds.length
    ? database
        .select()
        .from(musicBrainzSeriesMatchVeto)
        .where(
          and(
            inArray(musicBrainzSeriesMatchVeto.seriesId, [
              ...new Set(seriesIds),
            ]),
            sql`${musicBrainzSeriesMatchVeto.groupId} = any(${sql.param(groupIds)}::text[])`,
          ),
        )
    : []
}

type ReadCurrentRank = (
  seriesId: string,
  page: number,
  groupId: string,
) => Promise<{
  members: readonly SeriesRankMember[]
  verified: boolean
  collectionId?: string | null
}>

const readCurrentRank: ReadCurrentRank = async (seriesId, page, groupId) => {
  try {
    const { series, roster } = await readPinnedSeriesRosterPage(seriesId, page)
    const saved = await readVerifiedCollectionAlbums(series.collectionId, [
      groupId,
    ])
    return {
      members: roster.members,
      verified: saved.has(groupId),
      collectionId: series.collectionId,
    }
  } catch (error) {
    if (!(error instanceof HTTPException)) throw error
    if (error.status === 404) return { members: [], verified: false }
    throw new ServerError({ statusCode: error.status, message: error.message })
  }
}

export async function undoSeriesRankMatch(
  id: string,
  readRank: ReadCurrentRank = readCurrentRank,
) {
  if (!SeriesRankMatchIdSchema.safeParse(id).success) return { undone: false }
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(id, 'base64url').toString('utf8'))
  } catch {
    return { undone: false }
  }
  const parsed = token.safeParse(value)
  if (!parsed.success) return { undone: false }
  const [seriesId, page, groupId, relationId, albumId] = parsed.data
  const { members, verified, collectionId } = await readRank(
    seriesId,
    page,
    groupId,
  )
  if (verified) return { undone: false }
  const rows = members.filter(
    (member) =>
      member.id === groupId &&
      member.entityType === 'release_group' &&
      (relationId === null || member.relationId === relationId),
  )
  const [row] = rows
  if (rows.length !== 1 || !row || row.relationId === undefined)
    return { undone: false }
  const current = await readSeriesRankMatches(
    seriesId,
    [row],
    page,
    collectionId,
  )
  if (current.get(seriesRankMemberKey(row))?.albumId !== albumId)
    return { undone: false }
  const relation = row.relationId
  return db.transaction(async (tx) => {
    // Serialize with collection imports and explicit Core choices.
    await lockLibraryTrackWrites(tx)
    const inserted = await tx
      .insert(musicBrainzSeriesMatchVeto)
      .values({ seriesId, relationId: relation, groupId, albumId })
      .onConflictDoNothing()
      .returning({ albumId: musicBrainzSeriesMatchVeto.albumId })
    if (inserted.length && collectionId)
      await removeInferredMembership(tx, {
        seriesId,
        collectionId,
        groupId,
        albumId,
      })
    return { undone: inserted.length > 0 }
  })
}

const importEdgeProof = z.object({
  seriesId: MusicBrainzIdSchema,
  groupId: MusicBrainzIdSchema,
  relationId: z.int().positive(),
  relationIds: z.array(z.int().positive()).min(1).optional(),
  createdMembership: z.boolean(),
})

async function removeInferredMembership(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  {
    seriesId,
    collectionId,
    groupId,
    albumId,
  }: {
    seriesId: string
    collectionId: string
    groupId: string
    albumId: string
  },
) {
  const receipts = await tx
    .select({
      provider: catalogObservation.provider,
      operation: catalogObservation.operation,
      details: catalogObservation.details,
    })
    .from(catalogObservation)
    .where(
      and(
        eq(catalogObservation.subjectKind, 'collection'),
        eq(catalogObservation.subjectId, collectionId),
        eq(catalogObservation.relationshipRole, 'collection-member'),
        eq(catalogObservation.targetKind, 'album'),
        eq(catalogObservation.targetId, albumId),
        eq(catalogObservation.mediaItemId, albumId),
      ),
    )
  const proofs = receipts.map((receipt) =>
    receipt.provider === coreProvider &&
    receipt.operation === 'musicbrainz-core-series-import'
      ? importEdgeProof.safeParse(receipt.details).data
      : undefined,
  )
  if (
    !proofs.some((p) => p?.createdMembership) ||
    proofs.some((p) => !p || p.seriesId !== seriesId || p.groupId !== groupId)
  )
    return
  const vetoes = await tx
    .select({ relation: musicBrainzSeriesMatchVeto.relationId })
    .from(musicBrainzSeriesMatchVeto)
    .where(
      and(
        eq(musicBrainzSeriesMatchVeto.albumId, albumId),
        eq(musicBrainzSeriesMatchVeto.seriesId, seriesId),
        eq(musicBrainzSeriesMatchVeto.groupId, groupId),
      ),
    )
  const removed = new Set(vetoes.map((v) => v.relation))
  if (
    proofs.some(
      (p) =>
        p && (p.relationIds ?? [p.relationId]).some((id) => !removed.has(id)),
    )
  )
    return
  await tx
    .delete(playlistItem)
    .where(
      and(
        eq(playlistItem.playlistId, collectionId),
        eq(playlistItem.mediaItemId, albumId),
        eq(playlistItem.admitsToLibrary, false),
        sql`${playlistItem.musicBrainzCoreSnapshotId} is null`,
        sql`not exists(select from catalog_observation o where o.target_kind='collection' and o.target_id=${collectionId} and o.relationship_role='cross-listed-album' and o.details->>'albumId'=${albumId})`,
      ),
    )
}
