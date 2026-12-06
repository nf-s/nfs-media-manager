import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { SimilarMatchSourceSchema } from '@repo/schemas/tidal'
import { similarMatchDecision } from '@/schemas/db'
import { defineChangeEffect } from './library-change-effect'

export const similarMatchDecisionEffect = defineChangeEffect({
  type: 'similar-match-decision',
  payload: z.object({
    source: SimilarMatchSourceSchema,
    seedTrackId: z.string(),
    suggestionKey: z.string(),
  }),
  async blocker(reader, identity, _direction, { changeId }) {
    const { rows } = await reader.execute(sql`
      select 1 from ${similarMatchDecision}
      where ${eq(similarMatchDecision.source, identity.source)}
        and ${eq(similarMatchDecision.seedTrackId, identity.seedTrackId)}
        and ${eq(similarMatchDecision.suggestionKey, identity.suggestionKey)}
        and ${eq(similarMatchDecision.mergeChangeId, changeId)}
    `)
    return rows.length
      ? null
      : 'A later review changed this recommendation match.'
  },
  // The decision's active state follows the journal entry's undoneAt.
  async apply() {
    return null
  },
})
