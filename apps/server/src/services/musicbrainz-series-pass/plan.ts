import {
  musicBrainzAlbumSeriesMemberTypes,
  type MusicBrainzSeriesLinkBasis,
  type MusicBrainzSeriesLinkTarget,
  type MusicBrainzSeriesPassCandidate,
  type MusicBrainzSeriesPassLink,
  type MusicBrainzSeriesPassMember,
  type MusicBrainzSeriesPassRelationship,
  type MusicBrainzSeriesPassSeries,
  type MusicBrainzSeriesPassWindow,
} from '@repo/schemas/musicbrainz-series-pass'
import type { db } from '@/lib/db'
import { nativeCollectionId } from '@/lib/media-utils'
import type { MusicBrainzLocalDatabase } from '@/services/musicbrainz-local/database'
import { readMusicBrainzLocalExport } from '@/services/musicbrainz-local/resolver'
import {
  candidateKey,
  readMusicBrainzSeriesPassLibrary,
  type MusicBrainzSeriesPassStoredMember,
  type MusicBrainzSeriesPassStoredRelationship,
  type MusicBrainzSeriesPassStoredSeries,
} from './library'
import {
  decideMusicBrainzSeriesLink,
  musicBrainzSeriesLinkTargets,
} from './links'
import { readMusicBrainzSeriesPassSource } from './source'

export type MusicBrainzSeriesPassMemberKey = {
  seriesId: string
  relationId: number
}

export type MusicBrainzSeriesPassSeriesInsert = MusicBrainzSeriesPassSeries & {
  revision: string
  snapshotDate: string
}

export type MusicBrainzSeriesPassLinkWrite = MusicBrainzSeriesPassMemberKey & {
  target: MusicBrainzSeriesLinkTarget
  id: string
  basis: MusicBrainzSeriesLinkBasis
}

export type MusicBrainzSeriesPassLinkOutcome =
  MusicBrainzSeriesPassMemberKey & {
    entityId: string
    link: MusicBrainzSeriesPassLink
  }

export type MusicBrainzSeriesPassPlan = {
  windowIds: string[]
  next: string | null
  exportName: string
  series: {
    /** The window's own series, for the report. */
    window: MusicBrainzSeriesPassSeries[]
    insert: MusicBrainzSeriesPassSeriesInsert[]
    update: MusicBrainzSeriesPassSeries[]
    /** Stored series the local database no longer has. */
    remove: string[]
  }
  relationships: {
    insert: MusicBrainzSeriesPassRelationship[]
    update: MusicBrainzSeriesPassRelationship[]
    remove: number[]
  }
  members: {
    /** The window's members as the source holds them, for the report. */
    source: MusicBrainzSeriesPassMember[]
    insert: MusicBrainzSeriesPassMember[]
    /** `entityChanged`: the update clears the row's links. */
    update: { member: MusicBrainzSeriesPassMember; entityChanged: boolean }[]
    remove: MusicBrainzSeriesPassMemberKey[]
    /**
     * Rows of other series whose link to a gone series is cleared before the
     * series goes. A dry run lists them even when an earlier window removes
     * the row; the report counts each once.
     */
    unlink: MusicBrainzSeriesPassMemberKey[]
  }
  links: {
    writes: MusicBrainzSeriesPassLinkWrite[]
    outcomes: MusicBrainzSeriesPassLinkOutcome[]
  }
  collections: {
    create: { seriesId: string; id: string; name: string }[]
    add: { seriesId: string; albumId: string; position: number }[]
    remove: { playlistId: string; albumId: string }[]
    /** Items without a run marker that are no member's candidate. */
    itemsWithoutMember: number
  }
  timings: { sourceMs: number; libraryMs: number; decideMs: number }
}

const memberKey = (member: MusicBrainzSeriesPassMemberKey) =>
  `${member.seriesId}\u001f${String(member.relationId)}`

/** `YYYY-MM-DD` of an export timestamp such as `2026-11-28 00:00:00+00`. */
export function exportDate(timestamp: string) {
  const date = /^(\d{4}-\d{2}-\d{2})/.exec(timestamp)?.[1]
  if (!date) throw new Error('The export timestamp has no date.')
  return date
}

const sameSet = (left: readonly string[], right: readonly string[]) => {
  const a = new Set(left)
  const b = new Set(right)
  return a.size === b.size && [...a].every((value) => b.has(value))
}

function seriesChanged(
  stored: MusicBrainzSeriesPassStoredSeries,
  source: MusicBrainzSeriesPassSeries,
) {
  return (
    stored.name !== source.name ||
    stored.type !== source.type ||
    stored.typeId !== source.typeId ||
    stored.entityType !== source.entityType ||
    stored.ordering !== source.ordering ||
    stored.disambiguation !== source.disambiguation ||
    !sameSet(stored.aliases, source.aliases)
  )
}

function relationshipChanged(
  stored: MusicBrainzSeriesPassStoredRelationship,
  source: MusicBrainzSeriesPassRelationship,
) {
  return (
    stored.source !== source.source ||
    stored.target !== source.target ||
    stored.type !== source.type ||
    stored.typeId !== source.typeId ||
    stored.forward !== source.forward ||
    stored.reverse !== source.reverse ||
    stored.ended !== source.ended ||
    stored.linkOrder !== source.linkOrder ||
    stored.number !== source.number
  )
}

function memberChanged(
  stored: MusicBrainzSeriesPassStoredMember,
  source: MusicBrainzSeriesPassMember,
) {
  return (
    stored.ordinal !== source.ordinal ||
    stored.entityType !== source.entityType ||
    stored.entityId !== source.entityId ||
    stored.title !== source.title ||
    stored.artistCredit !== source.artistCredit ||
    stored.number !== source.number ||
    stored.linkOrder !== source.linkOrder ||
    stored.ended !== source.ended
  )
}

/** The link a stored row holds in the column of a link target. */
function linkColumn(
  stored: MusicBrainzSeriesPassStoredMember,
  target: MusicBrainzSeriesLinkTarget,
) {
  return target === 'album'
    ? stored.albumId
    : target === 'track'
      ? stored.localTrackId
      : target === 'artist'
        ? stored.localArtistId
        : stored.memberSeriesId
}

/** A collection position: the member's number when it is a whole number that fits, else 0. */
function collectionPosition(number: string | null) {
  if (number === null || !/^\d+$/.test(number)) return 0
  const value = Number(number)
  return value <= 2147483647 ? value : 0
}

/**
 * Plans one window of series: what to insert, update and remove so the app
 * database holds the window's series, relationships and members as the local
 * MusicBrainz database does, the links each member gets by MBID and the
 * album collections that follow. Reads only; used by the dry run and the job.
 */
export async function planMusicBrainzSeriesPassWindow(
  appDb: Pick<typeof db, 'execute'>,
  localSession: MusicBrainzLocalDatabase,
  window: Pick<MusicBrainzSeriesPassWindow, 'after' | 'limit'>,
): Promise<MusicBrainzSeriesPassPlan> {
  const exported = await readMusicBrainzLocalExport(localSession)
  if (!exported)
    throw new Error('The local MusicBrainz database has no export record.')
  const snapshotDate = exportDate(exported.exportTimestamp)
  const started = performance.now()
  const source = await readMusicBrainzSeriesPassSource(localSession, window)
  const read = performance.now()
  const library = await readMusicBrainzSeriesPassLibrary(appDb, window, source)
  const libraryRead = performance.now()

  const windowSet = new Set(source.windowIds)
  const gone = new Set(library.goneIds)
  const last = source.next === null ? null : (source.windowIds.at(-1) ?? null)
  const inRange = (id: string) =>
    (window.after === null || id > window.after) &&
    (last === null || id <= last)

  const series: MusicBrainzSeriesPassPlan['series'] = {
    window: source.series.filter((row) => windowSet.has(row.id)),
    insert: [],
    update: [],
    remove: library.goneIds,
  }
  for (const row of source.series) {
    const stored = library.series.get(row.id)
    if (!stored)
      series.insert.push({
        ...row,
        revision: exported.exportName,
        snapshotDate,
      })
    else if (seriesChanged(stored, row)) series.update.push(row)
  }

  const storedRelationships = new Map(
    library.relationships.map((row) => [row.id, row]),
  )
  const sourceRelationships = new Set(source.relationships.map((row) => row.id))
  const relationships: MusicBrainzSeriesPassPlan['relationships'] = {
    insert: [],
    update: [],
    remove: library.relationships
      .filter(
        (row) =>
          gone.has(row.source) ||
          gone.has(row.target) ||
          ((windowSet.has(row.source) || inRange(row.source)) &&
            !sourceRelationships.has(row.id)),
      )
      .map((row) => row.id),
  }
  for (const row of source.relationships) {
    const stored = storedRelationships.get(row.id)
    if (!stored) relationships.insert.push(row)
    else if (relationshipChanged(stored, row)) relationships.update.push(row)
  }

  const storedMembers = new Map(
    library.members.map((row) => [memberKey(row), row]),
  )
  const sourceMembers = new Set(source.members.map(memberKey))
  const members: MusicBrainzSeriesPassPlan['members'] = {
    source: source.members,
    insert: [],
    update: [],
    remove: library.members
      .filter((row) => !sourceMembers.has(memberKey(row)))
      .map((row) => ({ seriesId: row.seriesId, relationId: row.relationId })),
    unlink: [],
  }
  const removed = new Set(members.remove.map(memberKey))
  members.unlink = library.linkedToGone
    .filter((row) => !removed.has(memberKey(row)))
    .map((row) => ({ seriesId: row.seriesId, relationId: row.relationId }))

  const candidatesOf = (basis: string, mbid: string | null) =>
    mbid === null
      ? []
      : (library.candidates.get(candidateKey(basis, mbid)) ?? [])
  const memberCandidates = (
    member: MusicBrainzSeriesPassMember,
  ): MusicBrainzSeriesPassCandidate[] =>
    member.entityType === 'release_group'
      ? candidatesOf('release-group', member.entityId)
      : member.entityType === 'release'
        ? [
            ...candidatesOf('release', member.entityId),
            ...candidatesOf('release-group', member.releaseGroupId),
          ]
        : member.entityType === 'recording'
          ? candidatesOf('recording', member.entityId)
          : member.entityType === 'artist'
            ? candidatesOf('artist', member.entityId)
            : []

  const links: MusicBrainzSeriesPassPlan['links'] = {
    writes: [],
    outcomes: [],
  }
  const decided = new Map<
    string,
    { member: MusicBrainzSeriesPassMember; link: MusicBrainzSeriesPassLink }[]
  >()
  for (const member of source.members) {
    const stored = storedMembers.get(memberKey(member))
    const entityChanged =
      stored !== undefined &&
      (stored.entityType !== member.entityType ||
        stored.entityId !== member.entityId)
    if (!stored) members.insert.push(member)
    else if (memberChanged(stored, member))
      members.update.push({ member, entityChanged })
    const target = musicBrainzSeriesLinkTargets[member.entityType]
    const existing =
      stored === undefined || entityChanged || target === null
        ? null
        : linkColumn(stored, target)
    const collection = library.collections.get(member.seriesId)
    const link = decideMusicBrainzSeriesLink({
      member,
      existing,
      candidates: memberCandidates(member),
      collection: new Set(
        collection?.items.map((item) => item.mediaItemId) ?? [],
      ),
      vetoed: new Set(
        library.vetoes
          .filter(
            (veto) =>
              veto.seriesId === member.seriesId &&
              veto.relationId === member.relationId &&
              veto.groupId === member.releaseGroupId,
          )
          .map((veto) => veto.albumId),
      ),
    })
    if (
      link.state === 'set' &&
      link.target !== null &&
      link.id !== null &&
      link.basis !== null
    )
      links.writes.push({
        seriesId: member.seriesId,
        relationId: member.relationId,
        target: link.target,
        id: link.id,
        basis: link.basis,
      })
    links.outcomes.push({
      seriesId: member.seriesId,
      relationId: member.relationId,
      entityId: member.entityId,
      link,
    })
    const list = decided.get(member.seriesId) ?? []
    decided.set(member.seriesId, list)
    list.push({ member, link })
  }

  const collections: MusicBrainzSeriesPassPlan['collections'] = {
    create: [],
    add: [],
    remove: [],
    itemsWithoutMember: 0,
  }
  for (const row of series.window) {
    if (!musicBrainzAlbumSeriesMemberTypes.includes(row.entityType)) continue
    const collection = library.collections.get(row.id)
    if (!collection)
      collections.create.push({
        seriesId: row.id,
        id: nativeCollectionId('musicbrainz', row.id),
        name: row.name,
      })
    const rows = [...(decided.get(row.id) ?? [])].sort(
      (a, b) => a.member.ordinal - b.member.ordinal,
    )
    // Each linked album, at the position of its first member.
    const linked = new Map<string, number>()
    const candidates = new Set<string>()
    for (const { member, link } of rows) {
      for (const candidate of memberCandidates(member))
        candidates.add(candidate.id)
      if (link.target !== 'album' || link.state === 'none' || link.id === null)
        continue
      candidates.add(link.id)
      if (!linked.has(link.id))
        linked.set(link.id, collectionPosition(member.number))
    }
    const items = collection?.items ?? []
    const held = new Set(items.map((item) => item.mediaItemId))
    for (const [albumId, position] of linked)
      if (!held.has(albumId))
        collections.add.push({ seriesId: row.id, albumId, position })
    for (const item of items) {
      if (item.runId !== null) {
        if (collection && !linked.has(item.mediaItemId))
          collections.remove.push({
            playlistId: collection.id,
            albumId: item.mediaItemId,
          })
      } else if (!candidates.has(item.mediaItemId))
        collections.itemsWithoutMember += 1
    }
  }
  const finished = performance.now()

  return {
    windowIds: source.windowIds,
    next: source.next,
    exportName: exported.exportName,
    series,
    relationships,
    members,
    links,
    collections,
    timings: {
      sourceMs: read - started,
      libraryMs: libraryRead - read,
      decideMs: finished - libraryRead,
    },
  }
}

/**
 * Windows in series MBID order until the series or `limit` run out. `step`
 * plans or runs one window and returns how many series it covered.
 */
export async function eachMusicBrainzSeriesPassWindow(
  options: { window: number; limit?: number },
  step: (window: { after: string | null; limit: number }) => Promise<{
    series: number
    next: string | null
  }>,
) {
  let after: string | null = null
  let seen = 0
  for (;;) {
    const limit = Math.min(options.window, (options.limit ?? Infinity) - seen)
    if (limit < 1) return
    const done = await step({ after, limit })
    seen += done.series
    if (!done.next) return
    after = done.next
  }
}
