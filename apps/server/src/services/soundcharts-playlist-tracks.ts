import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { SoundchartsPlaylistEntry } from '@repo/schemas/soundcharts'
import { spotifyTrackUri } from '@repo/schemas/playback-items'
import type { db } from '@/lib/db'
import { validIsrc } from '@/lib/isrc'
import { spotifyTrackReferenceTypes } from '@/lib/musicbrainz-reference-identities'
import { SpotifyIdSchema } from '@/lib/spotify-api'
import {
  acceptedSoundchartsPlaylistReference,
  soundchartsSpotifyTargetIsCurrent,
} from './soundcharts-playlist-track-identity'
import {
  libraryItemsByCode,
  presentSimilarTrack,
  similarMatchReviews,
  similarTrackDetails,
  spotifyLookups,
} from './similar-library-matches'
import { readSimilarMatchDecisions } from './similar-match-decisions'
import {
  shadowTrackPlaybackMatches,
  storedSpotifyCodeMatch,
} from './similar-playback-match'
import { soundchartsProvider } from './soundcharts-playlists'
import {
  corroboratesSoundchartsIsrc,
  loadSoundchartsIsrcMatches,
  soundchartsTitleArtistMatch,
  type SoundchartsEntry,
} from './soundcharts-recordings'

type Reader = Pick<typeof db, 'execute' | 'select'>
export type StoredSoundchartsOccurrence = {
  key: string
  id: string | null
  entry: SoundchartsEntry
}

const EvidenceRowSchema = z.object({
  id: z.string(),
  isrcs: z.array(z.string()),
  choices: z.array(z.string()),
  excluded: z.array(z.string()),
  versionGroup: z.string().nullable(),
  versions: z.array(z.string()),
  titleRecordings: z.array(z.string()),
})

/** Read only references that belong to the stored recording and its explicit group. */
async function trackEvidence(database: Reader, ids: string[]) {
  if (!ids.length) return new Map<string, z.infer<typeof EvidenceRowSchema>>()
  const excluded = sql`exists (select from refs e where e.external_id = r.external_id
    and e.media_item_id = r.media_item_id and e.isrc = r.isrc and e.excluded)`
  const { rows } = await database.execute(sql`
    with refs as materialized (
      select r.media_item_id, r.provider, r.external_id, r.reference_type = 'isrc' as isrc,
        (${acceptedSoundchartsPlaylistReference}) is not true as excluded,
        r.provider = ${soundchartsProvider} and r.metadata->>'matchedBy' = ${soundchartsTitleArtistMatch} as by_title
      from provider_reference r
      where r.media_item_id = any(${sql.param(ids)}::text[])
        and (r.reference_type = 'isrc'
          or (r.provider = ${soundchartsProvider} and r.reference_type = 'track')
          or (r.provider = 'spotify' and r.reference_type = any(${sql.param(spotifyTrackReferenceTypes)}::text[]))
          or (r.provider = 'sonovault' and r.reference_type = 'spotify-track'))
    )
    select lt.media_item_id as id, lt.version_group_id as "versionGroup",
      array(select distinct r.external_id from refs r
        where r.media_item_id = lt.media_item_id and r.isrc and not ${excluded}) as isrcs,
      array(select distinct r.external_id from refs r
        where r.media_item_id = lt.media_item_id and not r.isrc and not r.by_title
          and r.provider <> ${soundchartsProvider} and not ${excluded}) as choices,
      array(select distinct r.external_id from refs r
        where r.media_item_id = lt.media_item_id and not r.isrc and r.excluded
          and r.provider = 'spotify') as excluded,
      array(select distinct r.external_id from refs r
        where r.media_item_id = lt.media_item_id and r.by_title and not r.excluded) as "titleRecordings",
      array(select sibling.media_item_id from library_track sibling
        join media_item m on m.id = sibling.media_item_id and m.media_type = 'track'
        where sibling.version_group_id = lt.version_group_id and m.in_library
          and m.metadata->>'legacyHidden' is distinct from 'true'
        order by sibling.media_item_id) as versions
    from library_track lt where lt.media_item_id = any(${sql.param(ids)}::text[])
  `)
  return new Map(
    EvidenceRowSchema.array()
      .parse(rows)
      .map((row) => [row.id, row]),
  )
}

async function readMatches(
  database: Reader,
  playlistId: string,
  occurrences: readonly StoredSoundchartsOccurrence[],
  browse: boolean,
) {
  const ids = [...new Set(occurrences.flatMap(({ id }) => id ?? []))]
  const [evidenceById, rawCodeMatches, decisions] = await Promise.all([
    trackEvidence(database, ids),
    loadSoundchartsIsrcMatches(
      database,
      occurrences.map(({ entry }) => entry),
    ),
    readSimilarMatchDecisions(
      database,
      'soundcharts',
      playlistId,
      occurrences.map(({ key }) => key),
      browse,
    ),
  ])
  const codeById = new Map(
    [...evidenceById].map(([id, { isrcs }]) => {
      const codes = [...new Set(isrcs.flatMap((code) => validIsrc(code) ?? []))]
      return [id, codes.length === 1 ? codes[0] : undefined]
    }),
  )
  const codes = [
    ...new Set([...codeById.values()].flatMap((code) => code ?? [])),
  ]
  const { candidateIds } = await libraryItemsByCode(database, 'track', codes)
  const reviews = await similarMatchReviews(
    database,
    occurrences.map(({ key, id, entry }) => {
      const rawCode = validIsrc(entry.isrc)
      const exactCode = id ? codeById.get(id) : undefined
      const linked = id ? evidenceById.get(id) : undefined
      const code =
        exactCode && (!rawCode || exactCode === rawCode) ? exactCode : undefined
      const corroborated = rawCode
        ? rawCodeMatches
            .get(rawCode)
            ?.filter((match) => corroboratesSoundchartsIsrc(entry, match))
        : undefined
      const sharedCodeIds = code
        ? [...(candidateIds.get(code) ?? [])]
        : (corroborated?.map((match) => match.id) ?? [])
      if (sharedCodeIds.length > 1 && (code || rawCode))
        return {
          key,
          evidence: {
            basis: 'isrc',
            value: code ?? rawCode ?? '',
            trackIds: sharedCodeIds,
          },
        }
      if (linked?.versionGroup && linked.versions.length > 1)
        return {
          key,
          evidence: {
            basis: 'version-group',
            value: linked.versionGroup,
            trackIds: linked.versions,
          },
        }
      return { key }
    }),
    decisions,
    sql`case when ${soundchartsSpotifyTargetIsCurrent(sql`m.id`, sql`lt.spotify_track_id`)}
      then lt.spotify_track_id end`,
  )
  return { reviews, decisions, evidenceById, codeById, codes, candidateIds }
}

export async function readSoundchartsOccurrenceReview(
  database: Reader,
  playlistId: string,
  occurrence: StoredSoundchartsOccurrence,
) {
  const { reviews } = await readMatches(
    database,
    playlistId,
    [occurrence],
    false,
  )
  return reviews.get(occurrence.key)
}

export async function hydrateSoundchartsPlaylistTracks(
  database: Reader,
  playlistId: string,
  occurrences: readonly StoredSoundchartsOccurrence[],
): Promise<SoundchartsPlaylistEntry[]> {
  const { reviews, decisions, evidenceById, codeById, codes, candidateIds } =
    await readMatches(database, playlistId, occurrences, true)
  // A proposed review target has no effect until the owner accepts it.
  function selectedId({ key, id }: StoredSoundchartsOccurrence) {
    return reviews.get(key)?.decision?.targetId ?? id
  }
  const trackIds = [
    ...new Set(
      occurrences.flatMap((occurrence) => selectedId(occurrence) ?? []),
    ),
  ]
  const [tracks, lookups, selectedEvidence] = await Promise.all([
    similarTrackDetails(database, trackIds, true),
    spotifyLookups(
      database,
      'track',
      codes.filter((code) => (candidateIds.get(code)?.size ?? 0) < 2),
    ),
    trackEvidence(
      database,
      trackIds.filter((id) => !evidenceById.has(id)),
    ),
  ])
  const shadowPlayback = await shadowTrackPlaybackMatches(
    [...tracks.values()].flatMap((track) =>
      !track.inLibrary &&
      !track.spotifyTrackId &&
      track.providers?.includes('tidal')
        ? [track.id]
        : [],
    ),
    database,
  )
  return occurrences.map((occurrence) => {
    const { entry, key } = occurrence
    const id = selectedId(occurrence)
    const review = reviews.get(key)
    const { track } = presentSimilarTrack(
      id ? tracks.get(id) : undefined,
      review,
      decisions.get(key)?.listeningTimes,
    )
    const evidence = id
      ? (evidenceById.get(id) ?? selectedEvidence.get(id))
      : undefined
    const direct = track?.spotifyTrackId
    const spotifyTrackId =
      direct && spotifyTrackUri(direct) && !evidence?.excluded.includes(direct)
        ? direct
        : null
    const choices =
      evidence?.choices.flatMap(
        (value) => SpotifyIdSchema.safeParse(value).data ?? [],
      ) ?? []
    const fallbackId = choices.length === 1 ? choices[0] : undefined
    const code = id ? codeById.get(id) : undefined
    const lookup =
      code && (!entry.isrc || code === validIsrc(entry.isrc)) && !review
        ? storedSpotifyCodeMatch(lookups.get(code))
        : null
    const cachedIds = new Set(
      [
        lookup?.spotifyId,
        id ? shadowPlayback.get(id)?.playbackSpotifyTrackId : undefined,
      ].filter((value) => value && !evidence?.excluded.includes(value)),
    )
    const cachedId = cachedIds.size === 1 ? [...cachedIds][0] : undefined
    const playbackSpotifyTrackId = spotifyTrackId
      ? undefined
      : (fallbackId ?? (choices.length ? undefined : cachedId))
    // The link this entry's recording got from its title and artist alone.
    const byTitle = Boolean(
      id === occurrence.id &&
      track?.inLibrary &&
      entry.recordingId &&
      evidence?.titleRecordings.includes(entry.recordingId),
    )
    return {
      key,
      position: entry.position,
      recordingId: entry.recordingId,
      title: entry.title,
      artist: entry.artist,
      artworkUrl: entry.artworkUrl,
      durationSec: entry.durationSec,
      ...(review && { matchReview: review }),
      ...(byTitle && {
        libraryMatch: {
          basis: 'track-name' as const,
          value: `${entry.artist ?? ''} – ${entry.title ?? ''}`,
        },
      }),
      track: track
        ? {
            ...track,
            spotifyTrackId,
            playbackSpotifyTrackId,
            spotifyUrl:
              spotifyTrackId || playbackSpotifyTrackId
                ? `https://open.spotify.com/track/${spotifyTrackId ?? playbackSpotifyTrackId}`
                : null,
            spotifyMatch: spotifyTrackId ? track.spotifyMatch : 'unmatched',
            artworkUrl: track.artworkUrl ?? entry.artworkUrl,
            durationSec: track.durationSec ?? entry.durationSec,
            artists: track.artistCredits.length
              ? track.artistCredits.map(({ name }) => name)
              : entry.artist
                ? [entry.artist]
                : [],
          }
        : null,
    }
  })
}
