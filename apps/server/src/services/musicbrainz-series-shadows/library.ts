import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { MusicBrainzSeriesShadowGroup } from '@repo/schemas/musicbrainz-series-shadows'
import type { db } from '@/lib/db'
import {
  candidateKey,
  mbidList,
  musicBrainzSeriesIdentifiedSql,
} from '@/services/musicbrainz-series-pass/library'
import {
  decideMusicBrainzSeriesShadow,
  musicBrainzSeriesShadowMemberKey,
} from './decide'

type Reader = Pick<typeof db, 'execute'>

const IdentifiedRowsSchema = z.array(
  z.object({ basis: z.string(), mbid: z.string(), id: z.string() }),
)

const LinkedRowsSchema = z.array(
  z.object({
    seriesId: z.string(),
    relationId: z.number().int(),
    entityId: z.string(),
  }),
)

const IdRowsSchema = z.array(z.object({ id: z.string() }))

export type MusicBrainzSeriesShadowsLibrary = {
  /** Albums identified with each release group, by `candidateKey('release-group', mbid)`. */
  heldGroups: Map<string, number>
  /** Releases an album is identified with. */
  heldReleases: Set<string>
  /** Members whose stored row links an album, by `musicBrainzSeriesShadowMemberKey`. */
  linkedMembers: Set<string>
  /** Planned shadow IDs that already exist in `media_item`. */
  existingIds: Set<string>
}

/** The decision for a group whose shadow would have `id`, from what the library holds. */
export function decideMusicBrainzSeriesShadowWith(
  library: MusicBrainzSeriesShadowsLibrary,
  group: MusicBrainzSeriesShadowGroup,
  id: string,
) {
  return decideMusicBrainzSeriesShadow({
    group,
    held: library.heldGroups.get(candidateKey('release-group', group.id)) ?? 0,
    heldReleases: library.heldReleases,
    linkedMembers: library.linkedMembers,
    taken: library.existingIds.has(id),
  })
}

/**
 * What the app database holds for one window of release groups: the albums
 * identified with each group and with each release member, by the series
 * pass's own definition, the stored members that already link an album, and
 * which planned shadow IDs exist. One statement at a time, so the dry run
 * can read through a single transaction.
 */
export async function readMusicBrainzSeriesShadowsLibrary(
  database: Reader,
  groups: readonly MusicBrainzSeriesShadowGroup[],
  shadowIds: readonly string[],
): Promise<MusicBrainzSeriesShadowsLibrary> {
  const groupIds = groups.map((group) => group.id)
  const releaseIds = groups.flatMap((group) =>
    group.members
      .filter((member) => member.entityType === 'release')
      .map((member) => member.entityId),
  )
  const identified = IdentifiedRowsSchema.parse(
    (
      await database.execute(
        musicBrainzSeriesIdentifiedSql({
          releaseGroup: mbidList(groupIds),
          release: mbidList(releaseIds),
          recording: mbidList([]),
          artist: mbidList([]),
        }),
      )
    ).rows,
  )
  const linked = LinkedRowsSchema.parse(
    (
      await database.execute(sql`
        select m.series_id as "seriesId", m.relation_id as "relationId",
          m.entity_id as "entityId"
        from typed_series_member m
        where m.album_id is not null and (
          (m.entity_type = 'release_group' and m.entity_id = any(${sql.param(groupIds)}::text[]))
          or (m.entity_type = 'release' and m.entity_id = any(${sql.param(releaseIds)}::text[])))`)
    ).rows,
  )
  const existing = IdRowsSchema.parse(
    (
      await database.execute(
        sql`select id from media_item where id = any(${sql.param([...shadowIds])}::text[])`,
      )
    ).rows,
  )
  const heldGroups = new Map<string, number>()
  const heldReleases = new Set<string>()
  for (const row of identified) {
    if (row.basis === 'release') heldReleases.add(row.mbid)
    if (row.basis === 'release-group') {
      const key = candidateKey(row.basis, row.mbid)
      heldGroups.set(key, (heldGroups.get(key) ?? 0) + 1)
    }
  }
  // A stored link counts for the member only while the row holds the same entity.
  const members = new Map(
    groups.flatMap((group) =>
      group.members.map((member) => [
        musicBrainzSeriesShadowMemberKey(member),
        member.entityId,
      ]),
    ),
  )
  const linkedMembers = new Set(
    linked
      .filter(
        (row) =>
          members.get(musicBrainzSeriesShadowMemberKey(row)) === row.entityId,
      )
      .map((row) => musicBrainzSeriesShadowMemberKey(row)),
  )
  return {
    heldGroups,
    heldReleases,
    linkedMembers,
    existingIds: new Set(existing.map((row) => row.id)),
  }
}
