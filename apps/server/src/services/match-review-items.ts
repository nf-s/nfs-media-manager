import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { db } from '@/lib/db'
import { createStableId } from '@/lib/media-utils'
import { matchReviewItem } from '@/schemas/db'
import { matchCandidate, matchIdentity } from './match-decisions'
import type { MusicBrainzIdPassDecided } from './musicbrainz-id-pass/selection'

export type ReviewItem = typeof matchReviewItem.$inferInsert
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

export function reviewItemId(step: string, sourceId: string, key: string) {
  return createStableId('review', JSON.stringify([step, sourceId, key]))
}

/** A repeat observation refreshes the evidence, never the owner's target. */
export async function storeReviewItems(tx: Transaction, items: ReviewItem[]) {
  const distinct = [...new Map(items.map((item) => [item.id, item])).values()]
  for (let start = 0; start < distinct.length; start += 500) {
    await tx
      .insert(matchReviewItem)
      .values(distinct.slice(start, start + 500))
      .onConflictDoUpdate({
        target: matchReviewItem.id,
        set: {
          identity: sql`excluded.identity`,
          reason: sql`excluded.reason`,
          candidates: sql`excluded.candidates`,
          jobId: sql`excluded.job_id`,
          position: sql`excluded.position`,
          previousId: sql`excluded.previous_id`,
          revision: sql`excluded.revision`,
          observedAt: sql`excluded.observed_at`,
        },
        // Film aliases follow new provider spellings. The decision keeps the original evidence.
        setWhere: or(
          isNull(matchReviewItem.targetId),
          inArray(matchReviewItem.step, ['film-person', 'film-collection']),
        ),
      })
  }
}

export async function retainIdPassReviews(
  tx: Transaction,
  decisions: readonly MusicBrainzIdPassDecided[],
  jobId: string | null,
) {
  const step = 'id-pass'
  const pending: ReviewItem[] = []
  const cleared: string[] = []
  for (const decision of decisions) {
    const { kind, review, unresolved } = decision
    const id = reviewItemId(step, decision.id, kind)
    if (!unresolved || !decision.inLibrary) {
      cleared.push(id)
      continue
    }
    if (!review) continue
    pending.push({
      id,
      library: kind,
      provider: 'musicbrainz',
      step,
      sourceId: decision.id,
      sourceKey: kind,
      identity: matchIdentity({
        title: review.title ?? review.artist,
        credits: kind === 'artist' ? [] : [review.artist],
      }),
      reason: unresolved,
      jobId,
      revision: nanoid(),
      candidates: review.targets.map((value, index) =>
        matchCandidate(index + 1, {
          referenceType: value.entityType,
          externalId: value.mbid,
          reason: unresolved,
        }),
      ),
    })
  }
  if (cleared.length)
    await tx
      .delete(matchReviewItem)
      .where(
        and(
          eq(matchReviewItem.step, step),
          inArray(matchReviewItem.id, cleared),
        ),
      )
  await storeReviewItems(tx, pending)
}
