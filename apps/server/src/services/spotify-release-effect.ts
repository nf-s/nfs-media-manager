import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { SpotifyReleaseParamsSchema } from '@repo/schemas/spotify-release-review'
import { ServerError } from '@/lib/error'
import { spotifyAlbumIdSql } from '@/lib/spotify-album-id-sql'
import {
  activeSpotifyReleaseDecisions,
  rawSpotifyAlbumReleaseIds,
  spotifyClaimVersion,
} from './spotify-release-claims'
import { spotifyReleaseDecision } from '@/schemas/db'
import { defineChangeEffect, type ChangeReader } from './library-change-effect'

const ChoiceSchema = SpotifyReleaseParamsSchema.extend({
  targetId: z.string(),
  otherIds: z.array(z.string()),
})
const StoredChoiceSchema = ChoiceSchema.extend({ changeId: z.string() })

export async function storedSpotifyReleaseChoice(
  reader: ChangeReader,
  id: string,
) {
  const { rows } =
    await reader.execute(sql`select spotify_album_id as "spotifyAlbumId",target_id as "targetId",
    other_ids as "otherIds",change_id as "changeId" from spotify_release_decision where spotify_album_id=${id}`)
  return rows.length ? StoredChoiceSchema.parse(rows[0]) : null
}

/** Restore the prior decision, including after a new claimant reopened review. */
export const spotifyReleaseEffect = defineChangeEffect({
  type: 'spotify-release',
  payload: z.object({
    choice: ChoiceSchema,
    previous: StoredChoiceSchema.nullable(),
    evidence: z.array(
      z.object({
        id: z.string(),
        version: z.string().nullable(),
        member: z.boolean(),
      }),
    ),
    revision: z.string(),
    trackId: z.string().nullable(),
  }),
  async blocker(
    reader,
    { choice, previous, trackId, evidence },
    direction,
    { changeId },
  ) {
    if (direction === 'undo') {
      // Admission, new track lists and plays are independent of release ownership.
      const scope = sql`=${choice.spotifyAlbumId}`
      const { rows } = await reader.execute(sql`
        with held as (${rawSpotifyAlbumReleaseIds(undefined, scope)})
        select 1 from (${activeSpotifyReleaseDecisions(scope, sql`select * from held`)}) current_choice
        where current_choice.change_id=${changeId}
          and (select count(*) from held)=${choice.otherIds.length + 1}
          and not exists (
            select from jsonb_to_recordset(${JSON.stringify(evidence)}::jsonb) original(id text,version text,member boolean)
            join media_item item on item.id=original.id
            where not (original.id=current_choice.target_id and not original.member and item.in_library)
              and original.version is distinct from ${spotifyClaimVersion(sql`original.id`, sql`current_choice.spotify_album_id`)})
          and (${trackId}::text is null or exists (
            select 1 from library_track t join media_item m on m.id=t.media_item_id
            where t.media_item_id=${trackId} and m.metadata->>'legacyHidden' is distinct from 'true'
              and ${spotifyAlbumIdSql(sql`t.spotify_album_id`)}=${choice.spotifyAlbumId}
          ))`)
      return rows.length
        ? null
        : 'The Spotify release evidence changed. Review the current matches.'
    }
    const current = await storedSpotifyReleaseChoice(
      reader,
      choice.spotifyAlbumId,
    )
    return current?.changeId === previous?.changeId
      ? null
      : 'A later review changed this Spotify release.'
  },
  async apply(
    tx,
    { choice, previous, revision, trackId },
    direction,
    { changeId },
  ) {
    if (direction === 'redo') {
      // The review service records journal entries, so load it only when replaying one.
      const { spotifyReleasePlan } = await import('./spotify-release-review')
      const { review } = await spotifyReleasePlan(
        tx,
        choice.spotifyAlbumId,
        trackId ?? undefined,
      )
      if (review.revision !== revision || review.blocked)
        throw new ServerError({
          statusCode: 409,
          message: 'The Spotify release matches changed. Review them again.',
        })
    }
    const values = direction === 'undo' ? previous : { ...choice, changeId }
    if (values)
      await tx
        .insert(spotifyReleaseDecision)
        .values(values)
        .onConflictDoUpdate({
          target: spotifyReleaseDecision.spotifyAlbumId,
          set: values,
        })
    else
      await tx
        .delete(spotifyReleaseDecision)
        .where(eq(spotifyReleaseDecision.spotifyAlbumId, choice.spotifyAlbumId))
    return null
  },
})
