import { and, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import {
  SimilarMatchRequestSchema,
  type SimilarMatchRequest,
  type SimilarMatchUndo,
} from '@repo/schemas/tidal'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { libraryChange, similarMatchDecision, tidalSimilar } from '@/schemas/db'
import type { ChangeTransaction } from './library-change-effect'
import { undoLibraryChange } from './library-changes'
import {
  findStoredLastfmMatchReview,
  recordLastfmSimilarMatch,
} from './lastfm-similar'
import {
  matchCandidate,
  matchIdentity,
  mediaItemSubject,
  recordMatchDecision,
  type MatchDecisionInput,
} from './match-decisions'
import { similarMatchDecisionEffect } from './similar-match-decision-effect'
import {
  activeSimilarMatchDecision,
  readSimilarMatchScrobbles,
  similarMatchIdentity,
} from './similar-match-decisions'
import { findStoredTidalMatchReview } from './tidal-similar'
import { lockTrackMerge, recordTrackMerge } from './track-merges'
import { findStoredSoundchartsMatchReview } from './soundcharts-catalogue'

const reviewReader = {
  lastfm: findStoredLastfmMatchReview,
  soundcharts: findStoredSoundchartsMatchReview,
  tidal: findStoredTidalMatchReview,
}
const updated: { updated: true } = { updated: true }
const decisionKey = [
  similarMatchDecision.source,
  similarMatchDecision.seedTrackId,
  similarMatchDecision.suggestionKey,
]

function changed(): never {
  throw new ServerError({
    statusCode: 409,
    message: 'This recommendation match has changed. Refresh and try again.',
  })
}

function identityOf(
  seedTrackId: string,
  { source, key: suggestionKey }: SimilarMatchRequest | SimilarMatchUndo,
) {
  return { source, seedTrackId, suggestionKey }
}

/** The suggestion as a decision's subject. The review does not name it. */
function decisionSubject({
  source,
  seedTrackId,
  suggestionKey,
}: ReturnType<typeof identityOf>): MatchDecisionInput['subject'] {
  return {
    kind: 'similar-suggestion',
    id: JSON.stringify([source, seedTrackId, suggestionKey]),
    identity: matchIdentity({}),
  }
}

/** A Last.fm row the owner decided records what it opens now (SIMILAR-27). */
async function recordLastfmDecision(
  seedId: string,
  { source, key }: SimilarMatchRequest | SimilarMatchUndo,
) {
  if (source === 'lastfm') await recordLastfmSimilarMatch(seedId, key)
}

async function activeDecision(
  tx: ChangeTransaction,
  identity: ReturnType<typeof identityOf>,
) {
  const [decision] = await tx
    .select({
      revision: similarMatchDecision.revision,
      mergeChangeId: similarMatchDecision.mergeChangeId,
    })
    .from(similarMatchDecision)
    .leftJoin(
      libraryChange,
      eq(libraryChange.id, similarMatchDecision.mergeChangeId),
    )
    .where(and(similarMatchIdentity(identity), activeSimilarMatchDecision()))
  return decision
}

async function validateSelection(
  tx: ChangeTransaction,
  seedId: string,
  input: SimilarMatchRequest,
) {
  const validated = SimilarMatchRequestSchema.safeParse(input)
  if (!validated.success) changed()
  const { source, key, expectedChangeId, trackIds, targetId } = validated.data
  const identity = identityOf(seedId, validated.data)
  const previous = await activeDecision(tx, identity)
  if ((previous?.revision ?? null) !== expectedChangeId) changed()
  if (previous?.mergeChangeId)
    throw new ServerError({
      statusCode: 409,
      message:
        'Undo the existing recommendation merge before choosing new entries.',
    })

  // A provider refresh can replace this page independently of library writes.
  if (source !== 'soundcharts') {
    const [page] = await tx
      .select({ id: tidalSimilar.mediaItemId })
      .from(tidalSimilar)
      .where(
        and(
          eq(tidalSimilar.mediaItemId, seedId),
          eq(tidalSimilar.provider, source),
          eq(tidalSimilar.kind, 'track'),
        ),
      )
      .for('share')
    if (!page) changed()
  }
  const review = await reviewReader[source](tx, seedId, key)
  if (!review) changed()
  const candidates = new Set(review.candidates.map(({ id }) => id))
  if (trackIds.some((id) => !candidates.has(id))) changed()
  return {
    identity,
    basis: review.basis,
    value: review.value,
    candidates: review.candidates,
    targetId,
    trackIds,
  }
}

export async function planSimilarTrackMatch(
  seedId: string,
  input: SimilarMatchRequest,
) {
  return db.transaction(async (tx) => {
    await lockTrackMerge(tx, true)
    const { trackIds } = await validateSelection(tx, seedId, input)
    return { scrobbles: await readSimilarMatchScrobbles(tx, trackIds) }
  })
}

export async function saveSimilarTrackMatch(
  seedId: string,
  input: SimilarMatchRequest,
  userId: string | null = null,
) {
  const result = await db.transaction(async (tx) => {
    await lockTrackMerge(tx, true)
    const { identity, basis, value, candidates, targetId, trackIds } =
      await validateSelection(tx, seedId, input)
    const target = await mediaItemSubject(tx, targetId)
    const mergeChangeId =
      trackIds.length > 1
        ? await recordTrackMerge(
            tx,
            { targetId, trackIds, follow: false, reviewed: true },
            similarMatchDecisionEffect.entry(identity, trackIds),
          )
        : null
    const values = {
      targetId,
      trackIds,
      basis,
      value,
      mergeChangeId,
      revision: mergeChangeId ?? nanoid(),
    }
    await tx
      .insert(similarMatchDecision)
      .values({ ...identity, ...values })
      .onConflictDoUpdate({ target: decisionKey, set: values })
    await recordMatchDecision(tx, {
      subject: decisionSubject(identity),
      provider: identity.source,
      step: 'similar-edition-review',
      action: 'choose-candidate',
      chosen: {
        referenceType: 'library-track',
        externalId: targetId,
        identity: target?.identity ?? null,
      },
      origin: 'stored-candidates',
      matcher: {
        candidates: candidates.map((candidate, index) =>
          matchCandidate(index + 1, {
            referenceType: 'library-track',
            externalId: candidate.id,
            title: candidate.title,
            credits: [candidate.artist],
            year: candidate.releaseDate,
          }),
        ),
      },
      details: { basis, value, trackIds, libraryChangeId: mergeChangeId },
      userId,
    })
    return updated
  })
  await recordLastfmDecision(seedId, input)
  return result
}

export async function undoSimilarTrackMatch(
  seedId: string,
  input: SimilarMatchUndo,
  userId: string | null = null,
) {
  const result = await db.transaction(async (tx) => {
    await lockTrackMerge(tx, true)
    const identity = identityOf(seedId, input)
    const decision = await activeDecision(tx, identity)
    if (!decision || decision.revision !== input.expectedChangeId) changed()
    if (decision.mergeChangeId)
      await undoLibraryChange(decision.mergeChangeId, tx)
    else
      await tx
        .delete(similarMatchDecision)
        .where(similarMatchIdentity(identity))
    await recordMatchDecision(tx, {
      subject: decisionSubject(identity),
      provider: identity.source,
      step: 'similar-edition-review',
      action: 'undo',
      origin: 'current-match',
      details: { libraryChangeId: decision.mergeChangeId },
      userId,
    })
    return updated
  })
  await recordLastfmDecision(seedId, input)
  return result
}
