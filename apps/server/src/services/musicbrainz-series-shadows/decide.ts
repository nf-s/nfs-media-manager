import type { JsonValue } from '@repo/media-plugin-sdk'
import { coreSeriesCreditsMetadataKey } from '@repo/schemas/album-artist-credits'
import {
  coreSeriesAlbumMetadataKey,
  coreSeriesCoverArtUrl,
  coreSeriesMemberDate,
  SeriesMemberSchema,
} from '@repo/schemas/musicbrainz-series-directory'
import {
  musicBrainzSeriesShadowsSource,
  type MusicBrainzSeriesShadowDecision,
  type MusicBrainzSeriesShadowGroup,
  type MusicBrainzSeriesShadowMember,
} from '@repo/schemas/musicbrainz-series-shadows'
import { parseOptionalDate } from '@/lib/media-utils'
import type { CatalogMedia } from '@/services/catalog-discoveries'

/** A member by its relationship: the key of `linkedMembers`. */
export const musicBrainzSeriesShadowMemberKey = (
  member: Pick<MusicBrainzSeriesShadowMember, 'seriesId' | 'relationId'>,
) => `${member.seriesId}\u001f${String(member.relationId)}`

export type MusicBrainzSeriesShadowInput = {
  group: MusicBrainzSeriesShadowGroup
  /** Albums identified with the release group. */
  held: number
  /** Releases an album is identified with (release basis). */
  heldReleases: ReadonlySet<string>
  /** Members whose stored row already links an album, by `musicBrainzSeriesShadowMemberKey`. */
  linkedMembers: ReadonlySet<string>
  /** An item with the shadow's ID already exists. */
  taken: boolean
}

/**
 * Whether a release group gets a shadow album. Never a second album for a
 * group the library holds, none when every member already has an album, and
 * none over an existing item with the shadow's ID.
 */
export function decideMusicBrainzSeriesShadow(
  input: MusicBrainzSeriesShadowInput,
): MusicBrainzSeriesShadowDecision {
  if (input.held > 0) return 'held'
  const covered = input.group.members.every(
    (member) =>
      (member.entityType === 'release' &&
        input.heldReleases.has(member.entityId)) ||
      input.linkedMembers.has(musicBrainzSeriesShadowMemberKey(member)),
  )
  if (covered) return 'linked'
  return input.taken ? 'taken' : 'create'
}

/** The export a shadow is pinned to. */
export type MusicBrainzSeriesShadowPin = {
  exportName: string
  snapshotDate: string
}

/** The group's first release date when it is a valid partial date. */
function groupReleaseDate(group: MusicBrainzSeriesShadowGroup) {
  return group.firstReleaseDate !== null &&
    SeriesMemberSchema.shape.releaseDate.safeParse(group.firstReleaseDate)
      .success
    ? group.firstReleaseDate
    : undefined
}

/**
 * The album a release group's shadow is: the catalogue media, the series
 * credits and album pin it carries in its metadata, and the partial release
 * date it was given.
 */
export function musicBrainzSeriesShadowFields(
  group: MusicBrainzSeriesShadowGroup,
  pin: MusicBrainzSeriesShadowPin,
): {
  media: CatalogMedia
  initialMetadata: Record<string, JsonValue>
  releaseDate: string | null
} {
  const releaseDate = groupReleaseDate(group)
  const coverArtReleaseId = group.coverArtReleaseId ?? undefined
  const pinned = { revision: pin.exportName, snapshotDate: pin.snapshotDate }
  return {
    media: {
      kind: 'album',
      provider: 'musicbrainz',
      referenceType: 'release-group',
      externalId: group.id,
      title: group.title,
      artworkUrl: coreSeriesCoverArtUrl({ coverArtReleaseId }),
      releaseDate: parseOptionalDate(coreSeriesMemberDate({ releaseDate })),
      referenceMetadata: {
        verified: true,
        source: musicBrainzSeriesShadowsSource,
        sourceRevision: pin.exportName,
        snapshotDate: pin.snapshotDate,
      },
    },
    initialMetadata: {
      [coreSeriesCreditsMetadataKey]: {
        ...pinned,
        credits: group.artists.map((artist, index) => ({
          name: artist.creditedAs,
          musicbrainzId: artist.mbid,
          billingOrder: index,
          joinPhrase: artist.joinPhrase,
        })),
      },
      [coreSeriesAlbumMetadataKey]: {
        ...pinned,
        groupId: group.id,
        ...(releaseDate ? { releaseDate } : {}),
        ...(coverArtReleaseId ? { coverArtReleaseId } : {}),
        appliedReleaseDate: Boolean(coreSeriesMemberDate({ releaseDate })),
      },
    },
    releaseDate: releaseDate ?? null,
  }
}

/** The details of the observation that marks a shadow as the run's. */
export function musicBrainzSeriesShadowDetails(
  group: MusicBrainzSeriesShadowGroup,
  albumId: string,
  releaseDate: string | null,
  pin: MusicBrainzSeriesShadowPin,
): Record<string, JsonValue> {
  return {
    decision: 'newShadow',
    reason: 'No library album is identified with the release group.',
    source: musicBrainzSeriesShadowsSource,
    revision: pin.exportName,
    snapshotDate: pin.snapshotDate,
    outcome: 'shadow',
    albumId,
    groupId: group.id,
    releaseDate,
    coverArtReleaseId: group.coverArtReleaseId,
    members: group.members.map((member) => ({
      seriesId: member.seriesId,
      relationId: member.relationId,
    })),
  }
}
