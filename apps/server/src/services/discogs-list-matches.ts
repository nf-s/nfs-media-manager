import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
} from '@/lib/album-match-identities'
import type { db } from '@/lib/db'
import { readAlbumMatchRejectionsForItems } from './album-match-rejections'
import { providerReferenceOverride } from '@/schemas/db'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const candidate = z.object({
  key: z.string(),
  albumId: z.string(),
  anchorType: z.string(),
  anchorId: z.string(),
  manual: z.boolean(),
  searchMatch: z.boolean(),
})

/** An edition proves membership of its master. A master alone cannot identify a pressing. */
export async function matchDiscogsListItems(tx: Transaction, keys: string[]) {
  const matches = new Map<string, Set<string>>()
  if (!keys.length) return matches
  const rows = z.array(candidate).parse(
    (
      await tx.execute(sql`
    with wanted as (
      select value as key, split_part(value, ':', 1) as kind, split_part(value, ':', 2) as id
      from jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)
    ), identities as (
      select r.media_item_id, r.reference_type, r.external_id, false as manual,
        coalesce(r.metadata->'discogsSearchMatch' = 'true'::jsonb,false) as search_match
      from provider_reference r where r.provider = 'discogs' and r.reference_type in ('master','release')
      and r.metadata->>'verified' is distinct from 'false' and r.metadata->>'rejected' is distinct from 'true'
      union all select media_item_id, reference_type, external_id, true, false
      from provider_reference_override where provider = 'discogs' and reference_type in ('master','release')
    ), candidates as (
      select w.key, i.* from wanted w join identities i on (i.reference_type, i.external_id) = (w.kind, w.id)
      union all
      select w.key, i.* from wanted w join provider_current_state s on s.provider = 'discogs'
        and w.kind = 'master' and s.payload #>> '{release,master_id}' = w.id
      join identities i on i.media_item_id = s.media_item_id and i.reference_type = 'release'
        and i.external_id = s.payload #>> '{release,id}'
    )
    select distinct c.key, c.media_item_id as "albumId", c.reference_type as "anchorType", c.external_id as "anchorId",
      c.manual, c.search_match as "searchMatch"
    from candidates c join media_item m on m.id = c.media_item_id and m.media_type = 'album' and m.in_library
    where m.metadata->>'legacyHidden' is distinct from 'true'
    and not exists (select 1 from catalog_media_alias a where a.alias_id = m.id)
  `)
    ).rows,
  )
  if (!rows.length) return matches
  const ids = [...new Set(rows.map((row) => row.albumId))]
  const rejections = await readAlbumMatchRejectionsForItems(tx, ids)
  const history = await tx
    .select({
      mediaItemId: providerReferenceOverride.mediaItemId,
      provider: providerReferenceOverride.provider,
      referenceType: providerReferenceOverride.referenceType,
      externalId: providerReferenceOverride.externalId,
    })
    .from(providerReferenceOverride)
    .where(
      and(
        eq(providerReferenceOverride.provider, 'discogs'),
        inArray(providerReferenceOverride.mediaItemId, ids),
      ),
    )
    .orderBy(
      asc(providerReferenceOverride.createdAt),
      asc(providerReferenceOverride.id),
    )
  const histories = new Map<string, typeof history>()
  for (const row of history) {
    const previous = histories.get(row.mediaItemId)
    if (previous) previous.push(row)
    else histories.set(row.mediaItemId, [row])
  }
  const policies = new Map(
    ids.map((id) => {
      const rejected = createAlbumMatchRejectionPredicate(
        'discogs',
        rejections.get(id) ?? [],
      )
      return [
        id,
        {
          rejected,
          overrides: effectiveReferenceOverrides(
            histories.get(id) ?? [],
            rejected,
          ),
        },
      ]
    }),
  )
  for (const row of rows) {
    const [referenceType, externalId] = row.key.split(':')
    const policy = policies.get(row.albumId)
    if (!policy) continue
    const { rejected, overrides } = policy
    const ref = {
      provider: 'discogs',
      referenceType: row.anchorType,
      externalId: row.anchorId,
      metadata: { discogsSearchMatch: row.searchMatch },
    }
    const selected = overrides.discogs
    if (
      row.manual
        ? selected?.referenceType !== ref.referenceType ||
          selected.externalId !== ref.externalId
        : !overrides.keepStoredReference(ref)
    )
      continue
    if (
      !referenceType ||
      !externalId ||
      rejected({ referenceType, externalId }) ||
      rejected({ referenceType: row.anchorType, externalId: row.anchorId })
    )
      continue
    const ids = matches.get(row.key) ?? new Set<string>()
    ids.add(row.albumId)
    matches.set(row.key, ids)
  }
  return matches
}
