import type {
  MusicBrainzLocalIdPassLookupRequest,
  MusicBrainzLocalIdPassLookupResult,
} from '@repo/schemas/musicbrainz-local-id-pass'
import {
  resolveMusicBrainzIdPassItems,
  type MusicBrainzIdPassResolved,
} from '@/services/musicbrainz-id-pass/plan'
import type { MusicBrainzLocalDatabase } from './database'
import {
  limitMusicBrainzLocalLookupStatements,
  musicBrainzLocalLookupUnavailable,
  withinMusicBrainzLocalLookupDeadline,
  type MusicBrainzLocalLookupSessions,
} from './lookup-session'

/**
 * The session as the pass's resolver sees it: each statement first gets what
 * is left of the deadline, so none holds the session long after the caller
 * has its answer. Once one statement fails the transaction is aborted, and
 * every later statement, such as the resolver dropping its temporary tables,
 * fails with that first error, so a cancelled statement is still reported as
 * one. The rollback that follows drops the temporary tables.
 */
function withinDeadline(
  session: MusicBrainzLocalDatabase,
  deadline: number,
): MusicBrainzLocalDatabase {
  let failed: { error: unknown } | null = null
  return {
    query: async (text, values) => {
      if (failed) throw failed.error
      try {
        await limitMusicBrainzLocalLookupStatements(session, deadline)
        return await session.query(text, values)
      } catch (error) {
        failed = { error }
        throw error
      }
    },
  }
}

/**
 * Answers an ID pass lookup from the local database within the request's
 * deadline: what the pass's resolver knows of each item, and the facts of
 * every recording a track whose IDs reach several recordings reaches, since
 * the service does not know which tracks the held-MBID rule applies to. It
 * answers every item or, on a failure or when the deadline comes first, none:
 * the result is then `unavailable`.
 */
export async function answerMusicBrainzLocalIdPassLookup(
  sessions: MusicBrainzLocalLookupSessions,
  request: MusicBrainzLocalIdPassLookupRequest,
): Promise<MusicBrainzLocalIdPassLookupResult> {
  const read: { resolved: MusicBrainzIdPassResolved | null } = {
    resolved: null,
  }
  const { started, failure } = await withinMusicBrainzLocalLookupDeadline(
    sessions,
    request.timeoutMs,
    async (session, deadline) => {
      read.resolved = await resolveMusicBrainzIdPassItems(
        withinDeadline(session, deadline),
        request.items,
        { recordingFacts: () => true },
      )
    },
  )
  if (failure) return failure
  if (read.resolved === null) {
    return musicBrainzLocalLookupUnavailable('timeout')
  }
  return {
    status: 'ok',
    exportName: read.resolved.exportName,
    elapsedMs: Math.round(performance.now() - started),
    resolutions: read.resolved.resolutions,
    recordings: read.resolved.recordings,
  }
}
