import type {
  MusicBrainzSeriesLinkStep,
  MusicBrainzSeriesLinkTarget,
  MusicBrainzSeriesPassWrites,
} from '@repo/schemas/musicbrainz-series-pass'
import {
  emptyMusicBrainzSeriesPassWrites,
  musicBrainzSeriesLinkKey,
} from './persist'
import type { MusicBrainzSeriesPassPlan } from './plan'

/** Examples kept per list. Counts are always complete. */
const exampleLimit = 20

type Examples<T> = { count: number; examples: T[] }

const examples = <T>(): Examples<T> => ({ count: 0, examples: [] })

function record<T>(list: Examples<T>, example: () => T) {
  list.count += 1
  if (list.examples.length < exampleLimit) list.examples.push(example())
}

type LinkExample = {
  seriesId: string
  relationId: number
  entityId: string
  linked: string | null
}

function linkTotals() {
  return {
    set: {
      only: 0,
      owned: 0,
      collection: 0,
      id: 0,
      'lowest-id': 0,
    } satisfies Record<MusicBrainzSeriesLinkStep, number>,
    kept: 0,
    none: 0,
    conflicts: examples<LinkExample>(),
    vetoed: examples<LinkExample>(),
  }
}

const memberKey = (row: { seriesId: string; relationId: number }) =>
  `${row.seriesId}/${String(row.relationId)}`

const increment = (map: Map<string, number>, key: string, by = 1) =>
  map.set(key, (map.get(key) ?? 0) + by)

const sorted = (map: Map<string, number>) =>
  Object.fromEntries(
    [...map].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  )

/**
 * Collects a dry run window by window into a JSON report. A series or
 * relationship that several windows plan to write counts once, as an apply
 * writes it once.
 */
export function createMusicBrainzSeriesPassReport() {
  let exportName: string | null = null
  const timings = { sourceMs: 0, libraryMs: 0, decideMs: 0 }
  let windows = 0
  const seriesByType = new Map<string, number>()
  const seriesByMemberType = new Map<string, number>()
  const membersByType = new Map<string, number>()
  const series = {
    inserted: new Set<string>(),
    updated: new Set<string>(),
    removed: new Set<string>(),
  }
  const relationships = {
    inserted: new Set<number>(),
    updated: new Set<number>(),
    removed: new Set<number>(),
  }
  const writes = emptyMusicBrainzSeriesPassWrites()
  const historyKeys = new Set<string>()
  const removedMembers = new Set<string>()
  const links = new Map<
    MusicBrainzSeriesLinkTarget,
    ReturnType<typeof linkTotals>
  >()
  let collectionItemsWithoutMember = 0

  return {
    add(plan: MusicBrainzSeriesPassPlan) {
      exportName = plan.exportName
      windows += 1
      timings.sourceMs += plan.timings.sourceMs
      timings.libraryMs += plan.timings.libraryMs
      timings.decideMs += plan.timings.decideMs
      for (const row of plan.series.window) {
        increment(seriesByType, row.type)
        increment(seriesByMemberType, row.entityType)
      }
      for (const member of plan.members.source)
        increment(membersByType, member.entityType)
      for (const row of plan.series.insert) series.inserted.add(row.id)
      for (const row of plan.series.update) series.updated.add(row.id)
      for (const id of plan.series.remove) series.removed.add(id)
      for (const row of plan.relationships.insert)
        relationships.inserted.add(row.id)
      for (const row of plan.relationships.update)
        relationships.updated.add(row.id)
      for (const id of plan.relationships.remove) relationships.removed.add(id)
      writes.membersInserted += plan.members.insert.length
      writes.membersUpdated += plan.members.update.length
      writes.membersRemoved += plan.members.remove.length
      // An apply clears a link to a gone series only while the row is still
      // there, and keeps one before-image per row whatever the run does to it.
      for (const row of plan.members.unlink)
        if (!removedMembers.has(memberKey(row))) {
          writes.memberLinksCleared += 1
          historyKeys.add(memberKey(row))
        }
      for (const row of [
        ...plan.members.update.map((update) => update.member),
        ...plan.members.remove,
      ])
        historyKeys.add(memberKey(row))
      for (const row of plan.members.remove) removedMembers.add(memberKey(row))
      for (const write of plan.links.writes) {
        const key = musicBrainzSeriesLinkKey(write.target, write.basis)
        writes.links[key] = (writes.links[key] ?? 0) + 1
      }
      writes.collectionsCreated += plan.collections.create.length
      writes.collectionItemsAdded += plan.collections.add.length
      writes.collectionItemsRemoved += plan.collections.remove.length
      collectionItemsWithoutMember += plan.collections.itemsWithoutMember
      for (const outcome of plan.links.outcomes) {
        const { link } = outcome
        if (link.target === null) continue
        const totals = links.get(link.target) ?? linkTotals()
        links.set(link.target, totals)
        const example = () => ({
          seriesId: outcome.seriesId,
          relationId: outcome.relationId,
          entityId: outcome.entityId,
          linked: link.id,
        })
        if (link.state === 'set' && link.decidedBy)
          totals.set[link.decidedBy] += 1
        else if (link.state === 'kept') totals.kept += 1
        else totals.none += 1
        if (link.conflict) record(totals.conflicts, example)
        if (link.vetoed > 0) record(totals.vetoed, example)
      }
    },
    result(elapsedMs: number) {
      // A relationship one window removes and another writes is moved, not removed.
      const written = new Set([
        ...relationships.inserted,
        ...relationships.updated,
      ])
      const total: MusicBrainzSeriesPassWrites = {
        ...writes,
        seriesInserted: series.inserted.size,
        seriesUpdated: series.updated.size,
        seriesRemoved: series.removed.size,
        relationshipsInserted: relationships.inserted.size,
        relationshipsUpdated: relationships.updated.size,
        relationshipsRemoved: [...relationships.removed].filter(
          (id) => !written.has(id),
        ).length,
        historyRows: historyKeys.size,
        links: sorted(new Map(Object.entries(writes.links))),
      }
      return {
        exportName,
        elapsedMs: Math.round(elapsedMs),
        windows,
        timings: {
          sourceMs: Math.round(timings.sourceMs),
          libraryMs: Math.round(timings.libraryMs),
          decideMs: Math.round(timings.decideMs),
        },
        series: {
          byType: sorted(seriesByType),
          byMemberType: sorted(seriesByMemberType),
        },
        members: { byType: sorted(membersByType) },
        writes: total,
        links: Object.fromEntries(
          [...links].sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        ),
        collectionItemsWithoutMember,
      }
    },
  }
}

export type MusicBrainzSeriesPassReport = ReturnType<
  ReturnType<typeof createMusicBrainzSeriesPassReport>['result']
>
