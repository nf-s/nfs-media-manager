import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { db } from '@/lib/db'
import { albumSeriesCreditKey } from '@/lib/album-series-candidate-keys'
import { ServerError } from '@/lib/error'
import {
  artist,
  matchReviewItem,
  mediaCredit,
  playlistItem,
} from '@/schemas/db'
import { visibleArtist } from './entity-relationships'
import {
  matchCandidate,
  matchIdentity,
  recordMatchDecision,
} from './match-decisions'
import {
  reviewItemId,
  storeReviewItems,
  type ReviewItem,
} from './match-review-items'
import type { ReviewChoice } from '@repo/schemas/find-match'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const changed = () =>
  new ServerError({
    statusCode: 409,
    message: 'This match has changed. Refresh and try again.',
  })

/** One billing on one mix. A spelling shared by two artists need not have the same owner on every show. */
export async function retainMixBillings(tx: Transaction, ids: string[]) {
  if (!ids.length) return
  await tx
    .delete(matchReviewItem)
    .where(
      and(
        eq(matchReviewItem.step, 'mix-billing'),
        inArray(matchReviewItem.sourceId, ids),
        isNull(matchReviewItem.targetId),
      ),
    )
  await tx.execute(sql`
   with names as (
     select i.id,i.type,lower(trim(b.value)) key,min(trim(b.value)) name
     from subscription_item i cross join lateral jsonb_array_elements_text(i.artists) b
     where i.id=any(${sql.param(ids)}::text[]) and i.type in ('lotradio','rinse','nts') and trim(b.value)<>'' group by i.id,i.type,lower(trim(b.value))
   ), found as (
     select distinct n.key, artist.id,artist.name from (select distinct key from names) n
       join artist a on ${albumSeriesCreditKey(sql`a.name`)}=${albumSeriesCreditKey(sql`n.key`)} and lower(trim(a.name))=n.key
       join artist on artist.id=coalesce(a.merged_into_id,a.id) where ${visibleArtist}
   ), ranked as (
     select *,row_number() over(partition by key order by name,id) rank from found
   ), candidates as (
     select key,count(*) total,jsonb_agg(jsonb_build_object('rank',rank,'externalId',id,'referenceType','library-artist',
       'title',left(name,1000),'credits','[]'::jsonb,'year',null,'url',null,'type',null,'reason','several-matches','plausible',true)
       order by rank) filter(where rank<=20) items from ranked group by key
   )
   insert into match_review_item(id,library,provider,step,source_id,source_key,identity,reason,candidates,revision)
   select 'billing:'||md5(jsonb_build_array(n.id,n.key)::text),'artist',n.type,'mix-billing',n.id,n.key,
     jsonb_build_object('title',left(n.name,1000),'credits','[]'::jsonb,'year',null),
     case when f.total is null then 'no-match' else 'several-matches' end,coalesce(f.items,'[]'::jsonb),${nanoid()}
   from names n left join candidates f on f.key=n.key where f.total is distinct from 1
   on conflict do nothing`)
}

export type FilmRelation = {
  filmId: string
  provider: string
  role: 'director' | 'actor' | 'collection'
  name: string
  position: number
  externalId?: string
  observedId: string
}
export async function retainFilmRelations(
  tx: Transaction,
  filmId: string,
  provider: string,
  relations: FilmRelation[],
) {
  await tx
    .delete(matchReviewItem)
    .where(
      and(
        eq(matchReviewItem.sourceId, filmId),
        eq(matchReviewItem.provider, provider),
        inArray(matchReviewItem.step, ['film-person', 'film-collection']),
        isNull(matchReviewItem.targetId),
      ),
    )
  const pending: ReviewItem[] = []
  for (const relation of relations) {
    const { filmId, provider, role, name, externalId, position, observedId } =
      relation
    const step = role === 'collection' ? 'film-collection' : 'film-person'
    const sourceKey = JSON.stringify([
      provider,
      role,
      externalId ?? name.trim().toLowerCase(),
    ])
    const id = reviewItemId(step, filmId, sourceKey)
    pending.push({
      id,
      provider,
      step,
      sourceId: filmId,
      library: 'film',
      sourceKey,
      previousId: observedId,
      position,
      revision: nanoid(),
      identity: matchIdentity({ title: name, credits: [role] }),
      reason: externalId ? 'unverified-identity' : 'name-only',
      candidates: [
        matchCandidate(1, {
          referenceType: role === 'collection' ? 'collection' : 'person',
          externalId: observedId,
          title: name,
          type: role,
          reason: externalId ? 'unverified-identity' : 'name-only',
        }),
      ],
    })
  }
  if (!pending.length) return
  await storeReviewItems(tx, pending)
  const chosen = await tx
    .select()
    .from(matchReviewItem)
    .where(
      inArray(
        matchReviewItem.id,
        pending.map((row) => row.id),
      ),
    )
  for (const row of chosen)
    if (row.targetId) {
      const target = row.step === 'film-person' ? 'person' : 'collection'
      const [present] = (
        await tx.execute(
          sql`select id from (${aliasScope(target)}) choices where id=${row.targetId}`,
        )
      ).rows
      if (present) await applyFilmAlias(tx, row, row.targetId)
      else
        await tx
          .update(matchReviewItem)
          .set({ targetId: null, revision: nanoid() })
          .where(eq(matchReviewItem.id, row.id))
    }
}

type Item = typeof matchReviewItem.$inferSelect
async function applyFilmAlias(tx: Transaction, row: Item, targetId: string) {
  const name = row.identity.title
  const role = row.identity.credits[0]
  if (!name || !role) throw changed()
  if (row.step === 'film-person') {
    const [target] = await tx
      .select({ id: artist.id })
      .from(artist)
      .where(and(eq(artist.id, targetId), isNull(artist.mergedIntoId)))
    if (!target) throw changed()
    const [source] = await tx
      .select({ id: mediaCredit.artistId, order: mediaCredit.billingOrder })
      .from(mediaCredit)
      .innerJoin(artist, eq(artist.id, mediaCredit.artistId))
      .where(
        and(
          eq(mediaCredit.mediaItemId, row.sourceId),
          eq(mediaCredit.role, role),
          isNull(artist.catalogProvider),
          isNull(mediaCredit.creditedAs),
          sql`lower(trim(${artist.name}))=lower(trim(${name}))`,
        ),
      )
      .orderBy(mediaCredit.billingOrder)
      .limit(1)
    if (source && source.id !== targetId) {
      await tx
        .delete(mediaCredit)
        .where(
          and(
            eq(mediaCredit.mediaItemId, row.sourceId),
            eq(mediaCredit.role, role),
            eq(mediaCredit.artistId, source.id),
          ),
        )
    }
    await tx
      .insert(mediaCredit)
      .values({
        mediaItemId: row.sourceId,
        artistId: targetId,
        role,
        billingOrder: source?.order ?? row.position ?? 0,
        creditedAs: name,
      })
      .onConflictDoNothing()
  } else {
    await tx.execute(sql`delete from playlist_item i using playlist p where i.playlist_id=p.id and i.media_item_id=${row.sourceId}
       and p.kind='collection' and lower(trim(p.name))=lower(trim(${name})) and p.id<>${targetId}
       and (p.id=${row.previousId} or p.catalog_provider is null)`)
    await tx
      .insert(playlistItem)
      .values({
        playlistId: targetId,
        mediaItemId: row.sourceId,
        position: row.position ?? 0,
      })
      .onConflictDoNothing()
  }
}

export function aliasScope(
  target: 'person' | 'artist' | 'collection' | 'film' | 'album',
) {
  switch (target) {
    case 'artist':
      return sql`select artist.id,artist.name title from artist where ${visibleArtist}`
    case 'person':
      return sql`select a.id,a.name title from artist a where a.merged_into_id is null and
    (exists(select from media_credit c join media_item m on m.id=c.media_item_id where c.artist_id=a.id and c.role in ('actor','director') and m.media_type='film' and m.in_library)
    or exists(select from catalog_observation o where o.target_kind='person' and o.target_id=a.id and o.subject_kind='film'))`
    case 'collection':
      return sql`select p.id,p.name title from playlist p where p.kind='collection' and exists(
    select from playlist_item i join media_item m on m.id=i.media_item_id where i.playlist_id=p.id and m.media_type='film' and m.in_library)`
    default:
      return sql`select m.id,m.title from media_item m where m.media_type=${target} and m.in_library and m.metadata->>'legacyHidden' is distinct from 'true'`
  }
}

export async function chooseAlias(
  tx: Transaction,
  choice: ReviewChoice,
  userId: string,
) {
  const [item] = await tx
    .select()
    .from(matchReviewItem)
    .where(
      and(
        eq(matchReviewItem.id, choice.id),
        eq(matchReviewItem.revision, choice.revision),
        isNull(matchReviewItem.targetId),
      ),
    )
    .for('update')
  if (!item || item.step === 'collection-member') return null
  const { targetId } = choice
  const target =
    item.step === 'mix-billing'
      ? 'artist'
      : item.step === 'film-person'
        ? 'person'
        : item.step === 'film-collection'
          ? 'collection'
          : item.step === 'film-import'
            ? 'film'
            : null
  if (!target) throw changed()
  const [found] = (
    await tx.execute(
      sql`select title from (${aliasScope(target)}) choices where id=${targetId}`,
    )
  ).rows
  if (typeof found?.title !== 'string') throw changed()
  if (target === 'person' || target === 'collection') {
    const [source] = (
      await tx.execute(
        sql`select id from media_item where id=${item.sourceId} and in_library and media_type='film' for update`,
      )
    ).rows
    if (!source) throw changed()
    await applyFilmAlias(tx, item, targetId)
  }
  if (target === 'artist') {
    const [source] = (
      await tx.execute(
        sql`select id from subscription_item where id=${item.sourceId} and ${item.sourceKey}=any(subscription_artist_name_keys(artists)) for update`,
      )
    ).rows
    if (!source) throw changed()
  }
  await tx
    .update(matchReviewItem)
    .set({ targetId })
    .where(eq(matchReviewItem.id, item.id))
  const decisionId = await recordMatchDecision(tx, {
    subject: {
      kind:
        target === 'artist'
          ? 'mix-billing'
          : target === 'person'
            ? 'film-person'
            : target === 'collection'
              ? 'film-collection'
              : 'film-import',
      id: item.id,
      identity: item.identity,
    },
    provider: item.provider,
    step: item.step,
    action: 'choose-candidate',
    origin: item.candidates.some((c) => c.externalId === targetId)
      ? 'stored-candidates'
      : 'search',
    chosen: {
      referenceType: 'library-' + target,
      externalId: targetId,
      identity: matchIdentity({ title: found.title }),
    },
    matcher: {
      classification: 'needs-review',
      reasonCode: item.reason,
      candidates: item.candidates,
    },
    details: { sourceId: item.sourceId },
    userId,
  })
  return { decisionId }
}
