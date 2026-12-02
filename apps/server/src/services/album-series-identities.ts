import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import {
  MusicBrainzCoreSelectionSchema,
  type MusicBrainzCoreSelection,
} from '@repo/schemas/musicbrainz-core'
import { db } from '@/lib/db'
import { typedMusicBrainzReference } from '@/lib/musicbrainz-reference-identities'
import { createAlbumMatchRejectionPredicate } from '@/lib/album-match-identities'
import {
  album,
  mediaItem,
  musicBrainzCoreMatch,
  providerReference,
  providerReferenceOverride,
} from '@/schemas/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { readMusicBrainzCoreStates } from './musicbrainz-core-state'
import {
  agreedCoreSeriesImportPin,
  readCoreSeriesImportObservations,
  savedCoreAlbumPin,
} from './musicbrainz-core-import-evidence'

/** The forward edition links and inverse series badges share the same identity decisions. */
export async function albumSeriesIdentities(ids: string[]) {
  const [overrides, refs, states, receipts, rejections] = await Promise.all([
    db.query.providerReferenceOverride.findMany({
      columns: { mediaItemId: true, referenceType: true, externalId: true },
      where: and(
        inArray(providerReferenceOverride.mediaItemId, ids),
        eq(providerReferenceOverride.provider, 'musicbrainz'),
        inArray(providerReferenceOverride.referenceType, [
          'release',
          'release-group',
        ]),
      ),
      orderBy: [
        desc(providerReferenceOverride.createdAt),
        desc(providerReferenceOverride.id),
      ],
    }),
    db.query.providerReference.findMany({
      columns: {
        mediaItemId: true,
        provider: true,
        referenceType: true,
        externalId: true,
        isPrimary: true,
        metadata: true,
        updatedAt: true,
      },
      where: and(
        inArray(providerReference.mediaItemId, ids),
        inArray(providerReference.referenceType, [
          'release',
          'release-group',
          'musicbrainz-release',
          'musicbrainz-release-group',
        ]),
      ),
    }),
    readMusicBrainzCoreStates(db, { mediaItemIds: ids }),
    readCoreSeriesImportObservations(ids),
    readAlbumMatchRejectionsForItems(db, ids),
  ])
  function resolve(albumId: string) {
    const rejected = rejections.get(albumId) ?? []
    const rejects = ['musicbrainz', 'musicbrainz-core'].map((provider) =>
      createAlbumMatchRejectionPredicate(provider, rejected),
    )
    const blocked = (id: MusicBrainzCoreSelection) =>
      rejects.some(
        (reject) =>
          reject(id) ||
          reject({
            referenceType: 'url',
            externalId: `https://musicbrainz.org/${id.referenceType}/${id.externalId}`,
          }),
      )
    const selected = overrides.find((ref) => ref.mediaItemId === albumId)
    if (selected) {
      const id = MusicBrainzCoreSelectionSchema.safeParse(selected).data
      return { identities: id && !blocked(id) ? [id] : [], blocked }
    }
    const core = states.media.get(albumId)
    if (core?.status === 'dismissed') return { identities: [], blocked }
    const references = refs.filter((ref) => ref.mediaItemId === albumId)
    const imported = agreedCoreSeriesImportPin(
      references.filter(
        (ref) =>
          ref.provider === 'musicbrainz' || ref.provider === 'musicbrainz-core',
      ),
      receipts.filter((row) => row.albumId === albumId),
    )
    const identities = references.flatMap(
      (ref) =>
        typedMusicBrainzReference('album', {
          ...ref,
          metadata: { ...ref.metadata, sourceProvider: ref.provider },
        }) ?? [],
    )
    for (const pin of [imported, core ? savedCoreAlbumPin(core) : null])
      if (pin) {
        identities.push({
          referenceType: 'release-group',
          externalId: pin.groupId,
        })
        if (pin.releaseId)
          identities.push({
            referenceType: 'release',
            externalId: pin.releaseId,
          })
      }
    const unique = [
      ...new Map(
        identities.map((id) => [id.referenceType + ':' + id.externalId, id]),
      ).values(),
    ]
    if (
      unique.some(
        (id) =>
          blocked(id) ||
          references.some(
            (ref) =>
              (ref.provider === 'musicbrainz' ||
                ref.provider === 'musicbrainz-core') &&
              ref.externalId.trim().toLowerCase() === id.externalId &&
              ref.referenceType === id.referenceType &&
              (String(ref.metadata?.verified) === 'false' ||
                String(ref.metadata?.rejected) === 'true'),
          ),
      ) ||
      ['release', 'release-group'].some(
        (type) => unique.filter((id) => id.referenceType === type).length > 1,
      )
    )
      return { identities: [], blocked }
    return { identities: unique, blocked }
  }
  return resolve
}

/** An edition in a series can link only to one owner of that exact pressing. */
export async function exactEditionAlbums(
  members: { id: string; groupId?: string }[],
) {
  const result = new Map<string, string>()
  if (!members.length) return result
  const ids = members.map((m) => m.id)
  // Probe normalized references and visibility for the requested IDs. Keeping
  // the lookups correlated avoids sorting the shadow catalogue for a roster.
  const { rows } = await db.execute<{
    release_id: string
    album_id: string
  }>(sql`
    with wanted as (select unnest(${sql.param(ids)}::text[]) release_id), owners as (
      select w.release_id,r.media_item_id from wanted w join lateral (
        select r.media_item_id from ${providerReference} r
        where lower(btrim(r.external_id))=w.release_id
          and r.reference_type in ('release','musicbrainz-release')
          and ((r.provider in ('musicbrainz','musicbrainz-core') and r.reference_type='release')
            or (r.provider='sonovault' and r.reference_type='musicbrainz-release' and r.metadata->>'matchedEdition'='true'))
        offset 0
      ) r on true
      union select w.release_id,o.media_item_id from wanted w join ${providerReferenceOverride} o on lower(btrim(o.external_id))=w.release_id
        where o.provider='musicbrainz' and o.reference_type='release' and not exists(select from ${providerReferenceOverride} n
          where n.media_item_id=o.media_item_id and n.provider=o.provider and n.reference_type in ('release','release-group') and (n.created_at,n.id)>(o.created_at,o.id))
      union select w.release_id,c.media_item_id from wanted w join ${musicBrainzCoreMatch} c
        on c.evidence @> jsonb_build_object('identities',jsonb_build_array(jsonb_build_object('provider','musicbrainz','referenceType','release','externalId',w.release_id)))
    ) select o.release_id,min(o.media_item_id) album_id from owners o
      join lateral (
        select from ${album} a join ${mediaItem} m on m.id=a.media_item_id
        where a.media_item_id=o.media_item_id and m.metadata->>'legacyHidden' is distinct from 'true'
          and not exists(select from catalog_media_alias r where r.alias_id=m.id)
        offset 0
      ) visible on true
      group by o.release_id having count(*)=1`)
  if (!rows.length) return result
  const resolve = await albumSeriesIdentities([
    ...new Set(rows.map((r) => r.album_id)),
  ])
  for (const { release_id, album_id } of rows) {
    const { identities, blocked } = resolve(album_id)
    const group = members.find((m) => m.id === release_id)?.groupId
    if (
      !identities.some(
        (i) => i.referenceType === 'release' && i.externalId === release_id,
      )
    )
      continue
    if (
      group &&
      (blocked({ referenceType: 'release-group', externalId: group }) ||
        identities.some(
          (i) => i.referenceType === 'release-group' && i.externalId !== group,
        ))
    )
      continue
    result.set(release_id, album_id)
  }
  return result
}
