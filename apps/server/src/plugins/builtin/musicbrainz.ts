import {
  isProviderItemNotFoundError,
  PluginResultSchema,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  recordMatchCandidates,
  type MatchCandidateInput,
  type MediaProviderPlugin,
  type MediaPluginScrapeContext,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import { z } from 'zod'
import {
  MusicBrainzGroupIdentitySchema as GroupIdentitySchema,
  MusicBrainzReleaseGroupSchema as ReleaseGroupSchema,
  albumProviderDetailBrowseFields,
  albumProviderDetailsMetadata,
} from '@/lib/album-provider-details'
import { isJsonRecord } from '@/lib/provider-normalizers'
import {
  AlbumMbidSchema,
  albumBarcode,
  albumNameMatches,
  albumNames,
  albumReference,
  albumSecret,
  requestAlbumJson,
  requireAlbum,
} from './album-provider-helpers'
import {
  musicBrainzCatalogueEdition,
  matchesMusicBrainzAlbumCredit,
  musicBrainzCatalogueEditionLinks,
  musicBrainzGroupReference,
  musicBrainzReleaseReference,
  rejectedMusicBrainz,
  resolveMusicBrainzCatalogue,
} from './musicbrainz-catalogue'
import { readMusicBrainzSeriesMemberships } from './musicbrainz-series'

export async function musicBrainzRequest(
  context: MediaPluginTestContext,
  path: string,
  params: Record<string, string>,
  requestOptions?: Parameters<MediaPluginTestContext['request']>[2],
) {
  const app = albumSecret(context, 'appName', 'MusicBrainz')
  const version = albumSecret(context, 'appVersion', 'MusicBrainz')
  const contact = albumSecret(context, 'contact', 'MusicBrainz')
  const url = new URL(`https://musicbrainz.org/ws/2/${path}`)
  for (const [key, value] of Object.entries({ ...params, fmt: 'json' }))
    url.searchParams.set(key, value)
  const payload = await requestAlbumJson(
    context,
    'MusicBrainz',
    url,
    {
      headers: {
        'User-Agent': `${app}/${version} (${contact})`,
        Accept: 'application/json',
      },
    },
    undefined,
    requestOptions,
  )
  if ('error' in payload)
    throw new Error('MusicBrainz returned a service error.')
  return payload
}

/** Why a record's names do not agree with the album's, or null when they do. */
function groupMismatch(
  group: z.infer<typeof GroupIdentitySchema>,
  names: ReturnType<typeof albumNames>,
) {
  if (!albumNameMatches(group.title, names.title)) return 'title-mismatch'
  return group['artist-credit'].some((credit) =>
    albumNameMatches(credit.name ?? credit.artist.name, names.artist),
  )
    ? null
    : 'artist-mismatch'
}

function groupMatches(
  group: z.infer<typeof GroupIdentitySchema>,
  names: ReturnType<typeof albumNames>,
) {
  return groupMismatch(group, names) === null
}

/**
 * A release group as a `match.candidates` record, with the identifier pair
 * Find match stores for it.
 */
function groupCandidate(
  id: string,
  record: z.infer<typeof GroupIdentitySchema> & {
    'first-release-date'?: string
    'primary-type'?: string
  },
  reason: string,
  plausible: boolean,
): MatchCandidateInput {
  return {
    referenceType: 'release-group',
    externalId: id,
    title: record.title,
    credits: record['artist-credit'].map(
      (credit) => credit.name ?? credit.artist.name,
    ),
    year: record['first-release-date'] || null,
    type: record['primary-type'] ?? null,
    url: `https://musicbrainz.org/release-group/${id}`,
    reason,
    plausible,
  }
}

/** Plausible candidates first, so one release group keeps its best row. */
function plausibleFirst(candidates: MatchCandidateInput[]) {
  return [
    ...candidates.filter(({ plausible }) => plausible),
    ...candidates.filter(({ plausible }) => !plausible),
  ]
}

/**
 * Free text for a MusicBrainz search, with the query syntax characters
 * escaped so that a title such as `Help!` is searched, not parsed.
 */
export function musicBrainzText(value: string) {
  return value.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, '\\$&')
}

function releaseGroupQuery(names: { title: string; artist: string }) {
  const quote = (value: string) => `"${musicBrainzText(value)}"`
  return `releasegroup:${quote(names.title)} AND artist:${quote(names.artist)}`
}

/** The release-group search the scrape uses to match by name. */
async function searchReleaseGroups(
  context: MediaPluginTestContext,
  query: string,
) {
  const payload = await musicBrainzRequest(context, 'release-group/', {
    query,
    limit: '5',
  })
  return z
    .object({
      count: z.number().int().nonnegative().optional(),
      'release-groups': z.array(
        GroupIdentitySchema.extend({
          'first-release-date': z.string().optional(),
          // Recorded as candidate details only; never fails the parse.
          'primary-type': z.string().optional().catch(undefined),
        }),
      ),
    })
    .parse(payload)
}

async function resolveReleaseGroup(
  context: MediaPluginScrapeContext,
): Promise<string> {
  const reference = musicBrainzGroupReference(context)
  if (reference) return AlbumMbidSchema.parse(reference.externalId)
  const release = musicBrainzReleaseReference(context)
  if (release) {
    const releaseId = AlbumMbidSchema.parse(release.externalId)
    const payload = await musicBrainzRequest(context, `release/${releaseId}`, {
      inc: 'release-groups',
    })
    const identity = z
      .object({
        id: AlbumMbidSchema,
        'release-group': z.object({ id: AlbumMbidSchema }),
      })
      .parse(payload)
    if (rejectedMusicBrainz(context, 'release', identity.id))
      throw new ProviderItemNotFoundError(
        'The MusicBrainz release match was rejected.',
      )
    return identity['release-group'].id
  }
  const isRejected = (id: string) =>
    rejectedMusicBrainz(context, 'release-group', id)
  const barcode = albumBarcode(context)
  if (barcode) {
    const payload = await musicBrainzRequest(context, 'release/', {
      query: `barcode:${barcode}`,
      limit: '5',
    })
    const result = z
      .object({
        count: z.number().int().nonnegative().optional(),
        releases: z.array(
          GroupIdentitySchema.extend({
            // Recorded as candidate details only; never fails the parse.
            date: z.string().optional().catch(undefined),
            'release-group': z
              .object({
                id: AlbumMbidSchema,
                'primary-type': z.string().optional().catch(undefined),
              })
              .optional(),
          }),
        ),
      })
      .parse(payload)
    const names =
      context.media?.title && context.media.artists.length
        ? albumNames(context)
        : undefined
    const candidates = result.releases.filter(
      (release) => !names || groupMatches(release, names),
    )
    const ids = [
      ...new Set(
        candidates.flatMap((release) =>
          release['release-group'] ? [release['release-group'].id] : [],
        ),
      ),
    ].filter((id) => !isRejected(id))
    const truncated =
      result.count !== undefined && result.count > result.releases.length
    if (ids.length === 1 && ids[0] && !truncated) return ids[0]
    const eligibleReason =
      ids.length > 1 ? 'several-matches' : 'window-exceeded'
    const listed = plausibleFirst(
      result.releases.flatMap((release) => {
        const releaseGroup = release['release-group']
        if (!releaseGroup) return []
        const reason = isRejected(releaseGroup.id)
          ? 'rejected-identity'
          : ((names && groupMismatch(release, names)) ?? eligibleReason)
        return [
          groupCandidate(
            releaseGroup.id,
            {
              ...release,
              'first-release-date': release.date,
              'primary-type': releaseGroup['primary-type'],
            },
            reason,
            reason === eligibleReason,
          ),
        ]
      }),
    )
    if (
      result.releases.some((release) => {
        const id = release['release-group']?.id
        return !id || !isRejected(id)
      }) ||
      truncated
    ) {
      recordMatchCandidates(context, {
        reason: truncated
          ? 'window-exceeded'
          : ids.length > 1
            ? 'several-matches'
            : 'name-mismatch',
        total: result.count,
        candidates: listed,
      })
      throw new ProviderItemAmbiguousError(
        'MusicBrainz barcode match is ambiguous. Set a release-group ID.',
      )
    }
    recordMatchCandidates(context, {
      reason: result.releases.length ? 'rejected-identity' : 'no-results',
      total: result.count,
      candidates: listed,
    })
    throw new ProviderItemNotFoundError('MusicBrainz found no barcode match.')
  }
  const names = albumNames(context)
  const result = await searchReleaseGroups(context, releaseGroupQuery(names))
  const truncated =
    result.count !== undefined && result.count > result['release-groups'].length
  const matches = result['release-groups'].filter(
    (group) => groupMatches(group, names) && !isRejected(group.id),
  )
  if (!truncated && matches.length === 1 && matches[0]) return matches[0].id
  const eligibleReason = truncated ? 'window-exceeded' : 'several-matches'
  const listed = result['release-groups'].map((group) => {
    const reason = isRejected(group.id)
      ? 'rejected-identity'
      : (groupMismatch(group, names) ?? eligibleReason)
    return groupCandidate(group.id, group, reason, reason === eligibleReason)
  })
  if (truncated || matches.length > 1) {
    recordMatchCandidates(context, {
      reason: eligibleReason,
      total: result.count,
      candidates: listed,
    })
    throw new ProviderItemAmbiguousError(
      truncated
        ? 'MusicBrainz search exceeds the bounded matching window. Set a release-group ID.'
        : 'MusicBrainz search is ambiguous. Set a release-group ID.',
    )
  }
  recordMatchCandidates(context, {
    reason: !listed.length
      ? 'no-results'
      : listed.some(({ reason }) => reason === 'rejected-identity')
        ? 'rejected-identity'
        : 'not-exact',
    total: result.count,
    candidates: listed,
  })
  throw new ProviderItemNotFoundError(
    'MusicBrainz found no matching release group.',
  )
}

const PreviousTagsSchema = z.object({
  releaseGroupId: AlbumMbidSchema,
  tags: z.array(
    z.object({
      rawName: z.string().min(1),
      sourceKind: z.enum(['genre', 'tag']),
      count: z.number().int().safe().nullish(),
      sourceId: AlbumMbidSchema.nullish(),
    }),
  ),
  coverage: z
    .object({
      releaseGroupId: AlbumMbidSchema,
      genres: z.boolean(),
      tags: z.boolean(),
    })
    .optional()
    .catch(undefined),
})

type PreviousTags = z.infer<typeof PreviousTagsSchema>

function priorGroupTags(
  previous: PreviousTags | undefined,
  field: 'genres' | 'tags',
) {
  if (!previous) return undefined
  const kind = field === 'genres' ? 'genre' : 'tag'
  const tags = previous.tags.filter(({ sourceKind }) => sourceKind === kind)
  const coverage = previous.coverage
  const verified =
    coverage?.releaseGroupId.toLowerCase() ===
      previous.releaseGroupId.toLowerCase() && coverage[field]
  if (!tags.length && !verified) return undefined
  return tags.map((tag) => ({
    name: tag.rawName,
    ...(tag.sourceId ? { id: tag.sourceId } : {}),
    ...(tag.count == null ? {} : { count: tag.count }),
  }))
}

async function readReleaseGroup(context: MediaPluginScrapeContext, id: string) {
  if (rejectedMusicBrainz(context, 'release-group', id))
    throw new ProviderItemNotFoundError(
      'The MusicBrainz release-group match was rejected.',
    )
  const payload = await musicBrainzRequest(context, `release-group/${id}`, {
    inc: 'artists+tags+genres+url-rels+series-rels',
  })
  const group = ReleaseGroupSchema.parse(payload)
  // Merged MusicBrainz entities can legitimately resolve to a replacement MBID.
  if (rejectedMusicBrainz(context, 'release-group', group.id))
    throw new ProviderItemNotFoundError(
      'The MusicBrainz release-group match was rejected.',
    )
  return payload
}

/** A historical MBID is only an album match after checking its type and credits. */
async function readLegacyAlbumReference(context: MediaPluginScrapeContext) {
  const reference = albumReference(context, 'musicbrainz', 'mbid')
  const id = AlbumMbidSchema.safeParse(reference?.externalId).data
  if (
    !id ||
    !context.media?.title.trim() ||
    !context.media.artists.some((name) => name.trim())
  )
    return null
  const probe = (path: string, inc: string) =>
    musicBrainzRequest(context, path, { inc }, { notFoundOn404: true }).catch(
      (error: unknown) => {
        if (isProviderItemNotFoundError(error)) return null
        throw error
      },
    )
  if (!rejectedMusicBrainz(context, 'release-group', id)) {
    const payload = await probe(
      `release-group/${id}`,
      'artists+tags+genres+url-rels+series-rels',
    )
    if (payload) {
      const group = ReleaseGroupSchema.parse(payload)
      return matchesMusicBrainzAlbumCredit(context.media, group) &&
        !rejectedMusicBrainz(context, 'release-group', group.id)
        ? { releaseGroup: payload, releaseId: undefined }
        : null
    }
  }
  if (rejectedMusicBrainz(context, 'release', id)) return null
  const payload = await probe(`release/${id}`, 'release-groups+artist-credits')
  if (!payload) return null
  const release = GroupIdentitySchema.extend({
    'release-group': z.object({ id: AlbumMbidSchema }),
  }).parse(payload)
  if (
    !matchesMusicBrainzAlbumCredit(context.media, release) ||
    rejectedMusicBrainz(context, 'release', release.id)
  )
    return null
  return {
    releaseGroup: await readReleaseGroup(context, release['release-group'].id),
    releaseId: release.id,
  }
}

async function readMusicBrainzAlbum(context: MediaPluginScrapeContext) {
  const match = await resolveMusicBrainzCatalogue(context)
  const ownedRelease = AlbumMbidSchema.safeParse(
    musicBrainzReleaseReference(context)?.externalId,
  ).data
  if (!match) {
    const ownedGroup = musicBrainzGroupReference(context)
    const releaseId = ownedGroup ? undefined : ownedRelease
    if (!ownedGroup && !ownedRelease) {
      const legacy = await readLegacyAlbumReference(context)
      if (legacy) return legacy
      if (
        albumReference(context, 'musicbrainz', 'mbid') &&
        !albumBarcode(context)
      )
        throw new ProviderItemNotFoundError(
          'The saved MusicBrainz ID did not identify this album.',
        )
    }
    return {
      releaseGroup: await readReleaseGroup(
        context,
        await resolveReleaseGroup(context),
      ),
      releaseId,
    }
  }

  const group = ReleaseGroupSchema.parse(match.group)
  const previous = PreviousTagsSchema.safeParse(
    context.albumCatalogue?.previousDetails,
  ).data
  const sameGroupPrevious =
    previous?.releaseGroupId.toLowerCase() === match.groupId.toLowerCase()
      ? previous
      : undefined
  const carriedGenres =
    group.genres === undefined
      ? priorGroupTags(sameGroupPrevious, 'genres')
      : undefined
  const carriedTags =
    group.tags === undefined
      ? priorGroupTags(sameGroupPrevious, 'tags')
      : undefined
  const firstReleaseDate = group['first-release-date']
  const primaryType = group['primary-type']
  const genres = group.genres ?? carriedGenres
  const tags = group.tags ?? carriedTags
  const missingFields = [
    ...(!firstReleaseDate ? ['first-release-date'] : []),
    ...(!primaryType ? ['primary-type'] : []),
    ...(genres === undefined ? ['genres'] : []),
    ...(tags === undefined ? ['tags'] : []),
  ]
  const carriedFields = [
    ...(carriedGenres ? ['genres'] : []),
    ...(carriedTags ? ['tags'] : []),
  ]
  const edition = musicBrainzCatalogueEdition(match)
  const releaseId = edition ? ownedRelease : undefined
  const catalogue = {
    provider: 'musicbrainz',
    snapshotDate: match.snapshotDate,
    revision: match.revision,
    mode: missingFields.length ? 'mixed' : 'snapshot',
    missingFields,
    matchedBy: match.matchedBy,
    releaseGroup: match.group,
    ...(edition
      ? { releaseEdition: edition.release, editionMatchedBy: edition.matchedBy }
      : {}),
  }
  context.recordCatalogueEvidence?.(catalogue)
  const releaseGroup = {
    ...(isJsonRecord(match.group) ? match.group : {}),
    ...(genres === undefined ? {} : { genres }),
    ...(tags === undefined ? {} : { tags }),
  }
  if (!missingFields.length)
    return {
      releaseGroup,
      catalogue: { ...catalogue, carriedFields },
      edition,
      releaseId,
    }
  const liveReleaseGroup = await readReleaseGroup(context, match.groupId)
  const live = ReleaseGroupSchema.parse(liveReleaseGroup)
  if (live.id.toLowerCase() !== match.groupId.toLowerCase())
    return {
      releaseGroup: liveReleaseGroup,
      catalogue: { ...catalogue, liveReleaseGroup, liveGroupChanged: true },
    }
  const liveFields = [
    ...(!firstReleaseDate && live['first-release-date']
      ? ['first-release-date']
      : []),
    ...(!primaryType && live['primary-type'] ? ['primary-type'] : []),
    ...(genres === undefined && live.genres !== undefined ? ['genres'] : []),
    ...(tags === undefined && live.tags !== undefined ? ['tags'] : []),
  ]
  return {
    releaseGroup: {
      ...liveReleaseGroup,
      ...releaseGroup,
      ...(!firstReleaseDate && live['first-release-date']
        ? { 'first-release-date': live['first-release-date'] }
        : {}),
      ...(!primaryType && live['primary-type']
        ? { 'primary-type': live['primary-type'] }
        : {}),
    },
    catalogue: { ...catalogue, liveReleaseGroup, carriedFields, liveFields },
    edition,
    releaseId,
  }
}

export const musicbrainzPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'musicbrainz',
    displayName: 'MusicBrainz',
    description: 'Album release groups, genres and public relationships',
    siteUrl: 'https://musicbrainz.org',
    mediaTypes: ['album'],
    identifierTypes: ['release-group', 'release', 'mbid', 'upc', 'ean'],
    supportsNameLookup: true,
    sourceNavigation: {
      collectionUrlTemplate: 'https://musicbrainz.org/series/{id}',
    },
    rateLimit: { maxConcurrent: 1, minTimeMs: 1000 },
    browseFields: albumProviderDetailBrowseFields.musicbrainz,
    secrets: [
      {
        key: 'appName',
        label: 'App Name',
        required: true,
        envVars: ['MB_APP_NAME'],
      },
      {
        key: 'appVersion',
        label: 'App Version',
        required: true,
        envVars: ['MB_APP_VERSION'],
      },
      {
        key: 'contact',
        label: 'Contact Email',
        required: true,
        envVars: ['MB_CONTACT'],
      },
    ],
  },
  readStoredCollections(payload) {
    return readMusicBrainzSeriesMemberships(payload).map(({ id, name }) => ({
      id,
      name,
    }))
  },
  async searchMatchCandidates(context) {
    if (context.mediaType !== 'album')
      throw new Error('MusicBrainz scraping only supports albums.')
    const artist = context.media.artists.find((name) => name.trim())?.trim()
    const result = await searchReleaseGroups(
      context,
      context.query
        ? musicBrainzText(context.query)
        : artist
          ? releaseGroupQuery({ title: context.media.title.trim(), artist })
          : musicBrainzText(context.media.title),
    )
    return result['release-groups'].map((group) => ({
      referenceType: 'release-group',
      externalId: group.id,
      title: group.title,
      subtitle: group['artist-credit']
        .map((credit) => credit.name ?? credit.artist.name)
        .join(', '),
      releaseDate: group['first-release-date'] || undefined,
      url: `https://musicbrainz.org/release-group/${group.id}`,
    }))
  },
  async scrapeMediaItem(context) {
    requireAlbum(context, 'MusicBrainz')
    const { edition, releaseGroup, catalogue, releaseId } =
      await readMusicBrainzAlbum(context)
    const group = ReleaseGroupSchema.parse(releaseGroup)
    const matchedEdition =
      edition?.releaseGroupId.toLowerCase() === group.id.toLowerCase()
        ? edition
        : null
    const editionLinks = matchedEdition
      ? musicBrainzCatalogueEditionLinks(context, matchedEdition)
      : []
    const snapshot = {
      releaseGroup,
      ...(catalogue
        ? {
            catalogue: {
              ...catalogue,
              ...(editionLinks.length ? { editionLinks } : {}),
            },
          }
        : {}),
    }
    const collections = readMusicBrainzSeriesMemberships(snapshot)
    const metadata = albumProviderDetailsMetadata('musicbrainz', snapshot)
    metadata['plugin.musicbrainz.groupCoverage'] = {
      releaseGroupId: group.id,
      genres: group.genres !== undefined,
      tags: group.tags !== undefined,
    }
    const details = metadata['plugin.musicbrainz.details']
    if (isJsonRecord(details))
      metadata['plugin.musicbrainz.details'] = { ...details, collections }
    return PluginResultSchema.parse({
      payload: snapshot,
      normalized: {
        mediaPatch: { metadata },
        playlists: collections.map(({ id, name, position }) => ({
          externalId: id,
          name,
          kind: 'collection',
          position,
        })),
        references: [
          {
            referenceType: 'release-group',
            externalId: group.id,
            isPrimary: true,
            ...(matchedEdition
              ? { metadata: { catalogueEdition: matchedEdition } }
              : {}),
          },
          ...(releaseId
            ? [
                {
                  referenceType: 'release',
                  externalId: releaseId,
                  isPrimary: false,
                },
              ]
            : []),
        ],
        links: [
          {
            provider: 'musicbrainz',
            label: 'MusicBrainz',
            url: `https://musicbrainz.org/release-group/${group.id}`,
          },
        ],
        tags: [
          ...(group.genres ?? []).map((tag) => ({
            name: tag.name,
            kind: 'genre',
            source: 'musicbrainz',
            sourceId: tag.id,
            rawName: tag.name,
          })),
          ...(group.tags ?? []).map((tag) => ({
            name: tag.name,
            kind: 'general',
            source: 'musicbrainz',
            rawName: tag.name,
          })),
        ],
      },
    })
  },
}
