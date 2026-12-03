import type { JsonValue } from '@repo/media-plugin-sdk'
import {
  musicBrainzSeriesShadowsObservation,
  type MusicBrainzSeriesShadowDecision,
  type MusicBrainzSeriesShadowGroup,
  type MusicBrainzSeriesShadowsWindow,
} from '@repo/schemas/musicbrainz-series-shadows'
import type { db } from '@/lib/db'
import {
  newCatalogMediaId,
  type CatalogMedia,
} from '@/services/catalog-discoveries'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import { exportDate } from '@/services/musicbrainz-series-pass/plan'
import {
  musicBrainzSeriesShadowDetails,
  musicBrainzSeriesShadowFields,
} from './decide'
import {
  decideMusicBrainzSeriesShadowWith,
  readMusicBrainzSeriesShadowsLibrary,
} from './library'
import { readMusicBrainzSeriesShadowsSource } from './source'

/** One shadow album to create. */
export type MusicBrainzSeriesShadowEntry = {
  id: string
  group: MusicBrainzSeriesShadowGroup
  media: CatalogMedia
  initialMetadata: Record<string, JsonValue>
  /** The partial release date the album was given, or null. */
  releaseDate: string | null
  /** The details of the run's observation on the album. */
  details: Record<string, JsonValue>
}

export type MusicBrainzSeriesShadowsPlan = {
  exportName: string
  /** Release groups in the window. */
  groups: number
  /** The window's members by entity type. */
  members: Record<string, number>
  next: string | null
  decisions: { groupId: string; decision: MusicBrainzSeriesShadowDecision }[]
  create: MusicBrainzSeriesShadowEntry[]
  /** Groups whose shadow ID belongs to an item that is not identified with them. */
  taken: { groupId: string; id: string }[]
  timings: { sourceMs: number; libraryMs: number; decideMs: number }
}

/**
 * Plans one window of release groups that are album or edition series
 * members: which get a shadow album and its exact fields. Reads only; used by
 * the dry run and the job.
 */
export async function planMusicBrainzSeriesShadowsWindow(
  appDb: Pick<typeof db, 'execute'>,
  localSession: MusicBrainzLocalDatabase,
  window: Pick<MusicBrainzSeriesShadowsWindow, 'after' | 'limit'>,
): Promise<MusicBrainzSeriesShadowsPlan> {
  const exported = await readMusicBrainzLocalExport(localSession)
  if (!exported)
    throw new Error('The local MusicBrainz database has no export record.')
  const pin = {
    exportName: exported.exportName,
    snapshotDate: exportDate(exported.exportTimestamp),
  }
  const started = performance.now()
  const source = await readMusicBrainzSeriesShadowsSource(localSession, window)
  const read = performance.now()
  const shadows = source.groups.map((group) => {
    const fields = musicBrainzSeriesShadowFields(group, pin)
    const id = newCatalogMediaId(fields.media, {
      ...musicBrainzSeriesShadowsObservation,
      occurrenceKey: group.id,
    })
    return { group, fields, id }
  })
  const library = await readMusicBrainzSeriesShadowsLibrary(
    appDb,
    source.groups,
    shadows.map((shadow) => shadow.id),
  )
  const libraryRead = performance.now()

  const plan: MusicBrainzSeriesShadowsPlan = {
    exportName: exported.exportName,
    groups: source.groups.length,
    members: {},
    next: source.next,
    decisions: [],
    create: [],
    taken: [],
    timings: { sourceMs: read - started, libraryMs: 0, decideMs: 0 },
  }
  for (const { group, fields, id } of shadows) {
    for (const member of group.members)
      plan.members[member.entityType] =
        (plan.members[member.entityType] ?? 0) + 1
    const decision = decideMusicBrainzSeriesShadowWith(library, group, id)
    plan.decisions.push({ groupId: group.id, decision })
    if (decision === 'taken') plan.taken.push({ groupId: group.id, id })
    if (decision === 'create')
      plan.create.push({
        id,
        group,
        media: fields.media,
        initialMetadata: fields.initialMetadata,
        releaseDate: fields.releaseDate,
        details: musicBrainzSeriesShadowDetails(
          group,
          id,
          fields.releaseDate,
          pin,
        ),
      })
  }
  const finished = performance.now()
  plan.timings.libraryMs = libraryRead - read
  plan.timings.decideMs = finished - libraryRead
  return plan
}
