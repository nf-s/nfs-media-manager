import type { MusicBrainzSeriesShadowDecision } from '@repo/schemas/musicbrainz-series-shadows'
import {
  addMusicBrainzSeriesShadowsWrites,
  emptyMusicBrainzSeriesShadowsWrites,
} from './persist'
import type { MusicBrainzSeriesShadowsPlan } from './plan'

/** Examples kept of taken IDs. The count is always complete. */
const exampleLimit = 20

const increment = (map: Map<string, number>, key: string) =>
  map.set(key, (map.get(key) ?? 0) + 1)

const sorted = (map: Map<string, number>) =>
  Object.fromEntries(
    [...map].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  )

/** Collects a dry run window by window into a JSON report. */
export function createMusicBrainzSeriesShadowsReport() {
  let exportName: string | null = null
  const timings = { sourceMs: 0, libraryMs: 0, decideMs: 0 }
  let windows = 0
  let groups = 0
  const members = new Map<string, number>()
  const decisions = {
    create: 0,
    held: 0,
    linked: 0,
    taken: 0,
  } satisfies Record<MusicBrainzSeriesShadowDecision, number>
  const createByMemberType = new Map<string, number>()
  const createBySeriesCount = new Map<string, number>()
  const created = { withDate: 0, withArtwork: 0, withCredits: 0 }
  let writes = emptyMusicBrainzSeriesShadowsWrites()
  const taken: MusicBrainzSeriesShadowsPlan['taken'] = []

  return {
    add(plan: MusicBrainzSeriesShadowsPlan) {
      exportName = plan.exportName
      windows += 1
      timings.sourceMs += plan.timings.sourceMs
      timings.libraryMs += plan.timings.libraryMs
      timings.decideMs += plan.timings.decideMs
      groups += plan.groups
      for (const [type, count] of Object.entries(plan.members))
        members.set(type, (members.get(type) ?? 0) + count)
      for (const { decision } of plan.decisions) decisions[decision] += 1
      for (const entry of plan.create) {
        for (const type of new Set(
          entry.group.members.map((member) => member.entityType),
        ))
          increment(createByMemberType, type)
        increment(
          createBySeriesCount,
          String(
            new Set(entry.group.members.map((member) => member.seriesId)).size,
          ),
        )
        if (entry.media.releaseDate) created.withDate += 1
        if (entry.media.artworkUrl) created.withArtwork += 1
        if (entry.group.artists.length) created.withCredits += 1
      }
      // One album, reference and observation for each album created.
      writes = addMusicBrainzSeriesShadowsWrites(writes, {
        albums: plan.create.length,
        references: plan.create.length,
        observations: plan.create.length,
      })
      for (const row of plan.taken)
        if (taken.length < exampleLimit) taken.push(row)
    },
    result(elapsedMs: number) {
      return {
        exportName,
        elapsedMs: Math.round(elapsedMs),
        windows,
        timings: {
          sourceMs: Math.round(timings.sourceMs),
          libraryMs: Math.round(timings.libraryMs),
          decideMs: Math.round(timings.decideMs),
        },
        groups,
        members: sorted(members),
        decisions,
        create: {
          /** Created groups with at least one member of each entity type. */
          byMemberType: sorted(createByMemberType),
          /** Created groups by the number of series they are in. */
          bySeriesCount: sorted(createBySeriesCount),
          ...created,
        },
        writes,
        taken: { count: decisions.taken, examples: taken },
      }
    },
  }
}

export type MusicBrainzSeriesShadowsReport = ReturnType<
  ReturnType<typeof createMusicBrainzSeriesShadowsReport>['result']
>
