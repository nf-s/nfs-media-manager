import {
  PluginResultSchema,
  ProviderItemAmbiguousError,
  ProviderItemNotFoundError,
  ProviderRequestError,
  isProviderItemNotFoundError,
  matchCandidateInput,
  recordMatchCandidates,
  type MatchCandidateInput,
  type MediaProviderPlugin,
  type MediaPluginScrapeContext,
  type MediaPluginTestContext,
  type PluginMatchCandidate,
  type PluginReference,
} from '@repo/media-plugin-sdk'
import { z } from 'zod'
import { albumNameKey } from '@/lib/album-import-candidates'
import {
  LastFmAlbumSchema,
  LastFmSnapshotSchema,
  LastFmUrlSchema,
  albumProviderDetailsMetadata,
  lastFmAlbumTagEvidence,
} from '@/lib/album-provider-details'
import { albumTrackTitleKey } from '@/lib/lastfm-album-matching'
import {
  AlbumMbidSchema,
  albumNameMatches,
  albumNames,
  albumReference,
  albumSecret,
  requestAlbumJson,
  requireAlbum,
} from './album-provider-helpers'

/** Identifies this app to Last.fm on every request it sends. */
export const LASTFM_USER_AGENT = 'media-manager-lastfm-sync/1.0'

export function lastFmErrorCode(
  body: unknown,
): ProviderRequestError['code'] | null {
  const parsed = z.object({ error: z.number().int() }).safeParse(body)
  if (!parsed.success) return null
  if (parsed.data.error === 29) return 'rate-limit'
  return [4, 9, 10, 13, 26].includes(parsed.data.error) ? 'access-denied' : null
}

function lastFmLookup(
  context: MediaPluginScrapeContext,
  reference: PluginReference | undefined,
): Record<string, string> {
  if (reference?.referenceType === 'mbid')
    return { mbid: AlbumMbidSchema.parse(reference.externalId) }
  if (reference) {
    const url = new URL(LastFmUrlSchema.parse(reference.externalId))
    const segments = url.pathname.split('/').filter(Boolean)
    const [artist, album] = segments.slice(
      segments[1] === '+noredirect' ? 2 : 1,
    )
    if (!artist || !album) throw new Error('Invalid Last.fm album URL.')
    return {
      artist: decodeURIComponent(artist.replaceAll('+', ' ')),
      album: decodeURIComponent(album.replaceAll('+', ' ')),
    }
  }
  const names = albumNames(context)
  // A MusicBrainz release-group ID is not a Last.fm album/release MBID.
  return { artist: names.artist, album: names.title }
}

function conflictsWithFullAlbum(
  context: MediaPluginScrapeContext,
  tracks: readonly { name: string; duration?: number }[],
) {
  if (tracks.length < 3 || tracks.length > 4) return false
  const evidence = context.media?.releaseHints?.find(
    (hint) => hint.source === 'spotify' && hint.releaseType === 'album',
  )?.trackEvidence
  if (!evidence?.exactSequence) return false
  const library = evidence.tracks
  if (
    !library ||
    library.length !== evidence.libraryTracks ||
    tracks.length * 2 > library.length
  )
    return false

  const durations = tracks.flatMap(({ duration }) =>
    duration && duration > 0 ? [duration] : [],
  )
  if (durations.length < 3) return false

  const titles = new Set(library.map(({ title }) => albumNameKey(title)))
  const variants = new Set(
    library.map(({ title }) => albumTrackTitleKey(title)),
  )
  const sharedTitles = tracks.filter(
    ({ name }) =>
      titles.has(albumNameKey(name)) || variants.has(albumTrackTitleKey(name)),
  )
  if (sharedTitles.length * 2 > tracks.length) return false

  // Even one possible recording alignment is enough to leave the match alone.
  return !durations.some((seconds) =>
    library.some(({ durationSec }) => Math.abs(seconds - durationSec) <= 10),
  )
}

export async function requestLastFm(
  context: MediaPluginTestContext &
    Pick<MediaPluginScrapeContext, 'recordDiagnostic'>,
  method:
    | 'album.getInfo'
    | 'album.getTopTags'
    | 'album.search'
    | 'artist.search'
    | 'artist.getInfo'
    | 'artist.getTopTracks'
    | 'track.getInfo'
    | 'track.getSimilar',
  params: Record<string, string>,
) {
  const url = new URL('https://ws.audioscrobbler.com/2.0/')
  url.search = new URLSearchParams({
    method,
    format: 'json',
    api_key: albumSecret(context, 'apiKey', 'Last.fm'),
    ...(['album.getInfo', 'album.getTopTags'].includes(method)
      ? { autocorrect: '1' }
      : {}),
    ...params,
  }).toString()
  const payload = await requestAlbumJson(
    context,
    'Last.fm',
    url,
    undefined,
    lastFmErrorCode,
  )
  if ('error' in payload) {
    const error = z
      .object({ error: z.number().int(), message: z.string() })
      .parse(payload)
    if (
      method === 'album.getInfo' &&
      error.error === 6 &&
      /^album not found\.?$/i.test(error.message.trim())
    )
      throw new ProviderItemNotFoundError('Last.fm album not found.')
    if (
      (method === 'artist.getInfo' || method === 'artist.getTopTracks') &&
      error.error === 6 &&
      /^(?:artist not found|the artist you supplied could not be found)\.?$/i.test(
        error.message.trim(),
      )
    )
      throw new ProviderItemNotFoundError('Last.fm artist not found.')
    // A seed Last.fm does not know has no similar tracks: not an access failure.
    if (
      (method === 'track.getInfo' || method === 'track.getSimilar') &&
      error.error === 6 &&
      /^(?:track not found|the track you supplied could not be found)\.?$/i.test(
        error.message.trim(),
      )
    )
      throw new ProviderItemNotFoundError('Last.fm track not found.')
    if (method.startsWith('artist.') || method.startsWith('track.'))
      throw new Error(
        'Last.fm returned a service error (code ' + error.error + ').',
      )
    throw new Error('Last.fm returned a service error.')
  }
  return payload
}

/** Last.fm's album search by name: the request Find match sends. */
async function searchLastFmAlbums(
  context: MediaPluginTestContext &
    Pick<MediaPluginScrapeContext, 'recordDiagnostic'>,
  album: string,
): Promise<PluginMatchCandidate[]> {
  const response = await requestLastFm(context, 'album.search', {
    album,
    limit: '10',
  })
  const result = z.object({
    name: z.string().min(1),
    artist: z.string().min(1),
    url: LastFmUrlSchema,
    mbid: z.union([AlbumMbidSchema, z.literal('')]).optional(),
  })
  const { results } = z
    .object({
      results: z.object({
        albummatches: z.object({ album: z.array(result).max(10) }),
      }),
    })
    .parse(response)
  return results.albummatches.album.map(({ name, artist, url, mbid }) => ({
    referenceType: mbid ? 'mbid' : 'url',
    externalId: mbid || url,
    title: name,
    subtitle: artist,
    url,
  }))
}

/**
 * After `album.getInfo` found no album, records what Last.fm's album search
 * lists for the album's title. One request, best-effort: a failed search
 * records nothing and leaves the lookup's not-found ending unchanged.
 */
async function recordLastFmMissCandidates(context: MediaPluginScrapeContext) {
  const title = context.media?.title.trim()
  if (!title) return
  const artist = context.media?.artists.find((name) => name.trim())?.trim()
  try {
    const candidates = await searchLastFmAlbums(context, title)
    recordMatchCandidates(context, {
      reason: candidates.length ? 'lookup-miss' : 'no-results',
      candidates: candidates.map((candidate) => {
        const reason = !albumNameMatches(candidate.title, title)
          ? 'title-mismatch'
          : !artist ||
              !candidate.subtitle ||
              !albumNameMatches(candidate.subtitle, artist)
            ? 'artist-mismatch'
            : 'lookup-miss'
        return matchCandidateInput(candidate, {
          reason,
          plausible: reason === 'lookup-miss',
        })
      }),
    })
  } catch {
    // The search only adds evidence; the lookup still ends not found.
  }
}

export const lastfmPlugin: MediaProviderPlugin = {
  manifest: {
    id: 'lastfm',
    displayName: 'Last.fm',
    description: 'Album listeners, personal scrobbles and tags',
    siteUrl: 'https://www.last.fm',
    mediaTypes: ['album'],
    identifierTypes: ['mbid', 'url'],
    supportsNameLookup: true,
    albumReleaseHints: true,
    // Last.fm's API terms: an average of at most two requests a second over
    // any five minutes, and at most 50,000 a calendar month across all of
    // the owner's keys and applications. Queued requests start at least
    // 600 ms apart, leaving the rest of two a second for the player's
    // scrobbles, which are spaced the same way; the budget stops queued work
    // at 48,000 to leave room for those scrobbles and other applications.
    // HTTP 5xx responses are backend faults, not throttling: wait briefly
    // before the next request without opening a provider cooldown. Rate
    // limits and access denials keep their own cooldown and halt.
    rateLimit: {
      maxConcurrent: 1,
      minTimeMs: 600,
      requestBudget: { period: 'month', limit: 48000 },
      errorBackoffMs: 5000,
      failureCooldownMs: 0,
    },
    secrets: [
      {
        key: 'apiKey',
        label: 'API Key',
        required: true,
        envVars: ['LASTFM_API_KEY'],
      },
      {
        key: 'username',
        label: 'Username',
        required: false,
        envVars: ['LASTFM_USERNAME'],
        helpText: 'Optional. Includes your album scrobble count when provided.',
      },
      {
        key: 'apiSecret',
        label: 'Shared secret',
        required: false,
        envVars: ['LASTFM_API_SECRET'],
        helpText:
          'Optional. Needed to sign in to Last.fm in the player and scrobble what plays on Sonos.',
      },
    ],
    browseFields: [
      {
        key: 'plugin.lastfm.playcount',
        label: 'Last.fm global plays',
        type: 'number',
        format: 'number',
        filterable: true,
      },
    ],
  },
  async searchMatchCandidates(context) {
    if (context.mediaType !== 'album')
      throw new Error('Last.fm searches only support albums.')
    return searchLastFmAlbums(context, context.query ?? context.media.title)
  },
  async scrapeMediaItem(context) {
    requireAlbum(context, 'Last.fm')
    const reference = albumReference(context, 'lastfm', 'mbid', 'url')
    const lookup = lastFmLookup(context, reference)
    const username = context.secrets['username']?.trim()
    const info = await requestLastFm(context, 'album.getInfo', {
      ...lookup,
      ...(username ? { username } : {}),
    }).catch(async (error: unknown) => {
      if (isProviderItemNotFoundError(error))
        await recordLastFmMissCandidates(context)
      throw error
    })
    const { album } = z.object({ album: LastFmAlbumSchema }).parse(info)
    const mbid = album.mbid || lookup['mbid']
    const albumCandidate = (reason: string): MatchCandidateInput => ({
      referenceType: album.mbid ? 'mbid' : 'url',
      externalId: album.mbid || album.url,
      title: album.name,
      credits: [
        typeof album.artist === 'string' ? album.artist : album.artist.name,
      ],
      url: album.url,
      reason,
      plausible: false,
    })
    if (
      (mbid &&
        context.isRejectedMatch?.({
          referenceType: 'mbid',
          externalId: mbid,
        })) ||
      context.isRejectedMatch?.({ referenceType: 'url', externalId: album.url })
    ) {
      recordMatchCandidates(context, {
        reason: 'rejected-identity',
        candidates: [albumCandidate('rejected-identity')],
      })
      throw new ProviderItemNotFoundError(
        'The album match was previously rejected.',
      )
    }
    if (
      lookup['mbid'] &&
      album.mbid &&
      lookup['mbid'].toLowerCase() !== album.mbid.toLowerCase()
    )
      throw new Error('Last.fm returned a different MBID.')
    const albumTracks = album.tracks?.track ?? []
    if (!reference && conflictsWithFullAlbum(context, albumTracks)) {
      recordMatchCandidates(context, {
        reason: 'track-list-conflict',
        candidates: [albumCandidate('track-list-conflict')],
      })
      throw new ProviderItemAmbiguousError(
        'The short Last.fm track list conflicts with the verified library album.',
      )
    }
    const includeTopTags = context.options?.['includeTopTags'] === true
    const payload = includeTopTags
      ? {
          ...info,
          topTagsResponse: await requestLastFm(context, 'album.getTopTags', {
            artist:
              typeof album.artist === 'string'
                ? album.artist
                : album.artist.name,
            album: album.name,
          }),
        }
      : info
    const snapshot = LastFmSnapshotSchema.parse(payload)
    const echoedMbid = snapshot.topTagsResponse?.toptags['@attr']?.mbid
    if (mbid && echoedMbid && mbid.toLowerCase() !== echoedMbid.toLowerCase())
      throw new Error('Last.fm returned top tags for a different MBID.')
    const tags = lastFmAlbumTagEvidence(snapshot).map((tag) => ({
      name: tag.name,
      kind: 'general',
      source: tag.source,
      rawName: tag.rawName,
    }))
    if (includeTopTags && context.options?.['tagsOnly'] === true)
      return PluginResultSchema.parse({ payload, normalized: { tags } })

    const tracks = albumTracks.map((track, index) => ({
      title: track.name,
      position: index + 1,
      durationSec: track.duration,
    }))
    const metadata = albumProviderDetailsMetadata('lastfm', payload)
    return PluginResultSchema.parse({
      payload,
      normalized: {
        mediaPatch: {
          artworkUrl: [...(album.image ?? [])]
            .reverse()
            .find((image) => image['#text'])?.['#text'],
          metadata: {
            ...metadata,
            browse: {
              ...metadata.browse,
              ...(album.listeners === undefined
                ? {}
                : { popularityLastFm: album.listeners }),
              ...(album.userplaycount === undefined
                ? {}
                : { scrobbles: album.userplaycount }),
              ...(album.playcount === undefined
                ? {}
                : { 'plugin.lastfm.playcount': album.playcount }),
            },
          },
        },
        references: [
          ...(album.mbid
            ? [
                {
                  referenceType: 'mbid',
                  externalId: album.mbid,
                  isPrimary: true,
                },
              ]
            : []),
          {
            referenceType: 'url',
            externalId: album.url,
            isPrimary: !album.mbid,
          },
        ],
        links: [{ provider: 'lastfm', label: 'Last.fm', url: album.url }],
        tags,
        tracks,
      },
    })
  },
}
