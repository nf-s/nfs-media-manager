import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  LASTFM_SPOTIFY_SEARCH_TASK,
  LastfmSpotifySearchGroupSchema,
  LastfmSpotifySearchInputSchema,
  LastfmSpotifySearchJobSchema,
  LastfmSpotifySearchSchema,
  type LastfmSpotifySearchInput,
} from '@repo/schemas/lastfm'
import { EnrichmentResultSchema } from '@repo/schemas/job'
import { ManualMediaSearchResultSchema } from '@repo/schemas/manual-add'
import {
  MusicBrainzIdSchema,
  musicBrainzIdPattern,
} from '@repo/schemas/musicbrainz-core'
import { UsableAlbumBarcodeSchema } from '@repo/schemas/provider-identification'
import { albumNameKey } from '@/lib/album-import-candidates'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import { mediaItem, scrapeJob, scrapeJobLog } from '@/schemas/db'
import { musicBrainzCatalogueBatchLookup } from './album-catalogue'
import { createTaskJob, type TaskJobContext, type TaskJobResult } from './jobs'
import { getLastfmAccount, getLastfmGroupTracks } from './lastfm-scrobbles'
import { prepareManualMediaSearch, searchManualMedia } from './manual-add'
import { matchCoreIdentity } from './musicbrainz-core-match'
import type { SpotifyAlbumLookupInput } from './provider-search-task-replay'

type SearchGroup = z.infer<typeof LastfmSpotifySearchGroupSchema>
const SearchOptionsSchema = LastfmSpotifySearchGroupSchema.extend({
  groupKey: z.string().min(1),
  query: z.string().min(1).max(200),
}).strip()
const StoredResultSchema = z.object({
  diagnostics: z.array(
    z.object({
      kind: z.literal(LASTFM_SPOTIFY_SEARCH_TASK),
      query: z.string(),
      result: ManualMediaSearchResultSchema,
    }),
  ),
})

export function lastfmSpotifyGroupKey(account: string, group: SearchGroup) {
  return createStableId(
    'lastfm-album',
    JSON.stringify([
      account,
      albumNameKey(group.artistName),
      albumNameKey(group.albumName),
    ]),
  )
}

function searchQuery(group: SearchGroup) {
  return `${group.artistName} ${group.albumName}`.slice(0, 200)
}

type AlbumLookup = Omit<SpotifyAlbumLookupInput, 'market'>
const EditionFactsSchema = z.object({
  edition: z.object({
    date: z
      .string()
      .regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/)
      .optional()
      .catch(undefined),
    'track-count': z.number().int().positive().optional().catch(undefined),
    barcode: UsableAlbumBarcodeSchema.optional().catch(undefined),
  }),
})

/** The Last.fm field is untyped. Only a confirmed Core release can select a Spotify edition. */
async function albumLookupPlan(
  account: string,
  group: SearchGroup,
): Promise<
  | { kind: 'text' }
  | { kind: 'review' }
  | { kind: 'key'; input: AlbumLookup; revision: string; releaseId: string }
> {
  const result = await db.execute(sql`
    select distinct lower(btrim(album_mbid)) as id from lastfm_scrobble
    where username=${account} and artist_key=${albumNameKey(group.artistName)}
      and album_key=${albumNameKey(group.albumName)}
      and btrim(album_mbid) ~* ${musicBrainzIdPattern.source}
    limit 2
  `)
  const ids = z.array(z.object({ id: MusicBrainzIdSchema })).parse(result.rows)
  const [identity] = ids
  if (!identity) return { kind: 'text' }
  if (ids.length !== 1) return { kind: 'review' }
  const batch = musicBrainzCatalogueBatchLookup('albums')
  if (!batch) return { kind: 'review' }
  const editionKey = `edition:${identity.id}`
  const groupKey = `group:${identity.id}`
  const rows = await batch([editionKey, groupKey])
  if (!rows.has(editionKey) || rows.has(groupKey)) return { kind: 'review' }
  const core = await matchCoreIdentity(
    {
      kind: 'album',
      title: group.albumName,
      artists: [group.artistName],
      references: [
        {
          referenceType: 'release',
          externalId: identity.id,
          isPrimary: true,
          metadata: { sourceProvider: 'musicbrainz' },
        },
      ],
    },
    async (key) => rows.get(key) ?? (await batch([key])).get(key) ?? null,
  )
  const release = core?.identities.find(
    ({ provider, referenceType }) =>
      provider === 'musicbrainz' && referenceType === 'release',
  )
  const spotify = core?.identities.find(
    ({ provider, referenceType }) =>
      provider === 'spotify' && referenceType === 'album',
  )
  const facts = EditionFactsSchema.safeParse(core?.record).data?.edition
  if (!core || !release || !facts) return { kind: 'review' }
  const key: AlbumLookup['key'] | undefined = spotify
    ? { kind: 'id', value: spotify.externalId }
    : facts.barcode
      ? { kind: 'barcode', value: facts.barcode }
      : undefined
  return key
    ? {
        kind: 'key',
        input: {
          key,
          title: core.comparison?.sourceTitle ?? group.albumName,
          artists: core.comparison?.sourceArtists ?? [group.artistName],
          ...(facts.date ? { releaseDate: facts.date } : {}),
          ...(facts['track-count'] ? { trackCount: facts['track-count'] } : {}),
          ...(facts.barcode ? { barcode: facts.barcode } : {}),
        },
        revision: core.revision,
        releaseId: release.externalId,
      }
    : { kind: 'review' }
}

async function requireAccount() {
  const account = await getLastfmAccount()
  if (!account)
    throw new ServerError({
      statusCode: 422,
      message: 'Configure Last.fm before searching scrobbled albums.',
    })
  return account
}

async function requireUnlinkedGroup(account: string, group: SearchGroup) {
  const rows = z.array(z.object({ linked: z.boolean() })).parse(
    (
      await db.execute(sql`
    select exists (
      select 1 from lastfm_album_link l where l.username = ${account}
        and l.artist_key = ${albumNameKey(group.artistName)}
        and l.album_key = ${albumNameKey(group.albumName)}
        and l.album_media_item_id is not null
    ) as linked
    where exists (
      select 1 from lastfm_scrobble s where s.username = ${account}
        and s.artist_key = ${albumNameKey(group.artistName)}
        and s.album_key = ${albumNameKey(group.albumName)}
    )`)
    ).rows,
  )
  if (!rows[0])
    throw new ServerError({
      statusCode: 404,
      message: 'Scrobbled album no longer exists.',
    })
  if (rows[0].linked)
    throw new ServerError({
      statusCode: 409,
      message: 'Scrobbled album is already linked.',
    })
}

export async function prepareLastfmSpotifySearch(
  _userId: string | null,
  input: Record<string, unknown>,
) {
  const group = LastfmSpotifySearchGroupSchema.parse({
    artistName: input.artistName,
    albumName: input.albumName,
  })
  const account = await requireAccount()
  const groupKey = lastfmSpotifyGroupKey(account, group)
  if (input.groupKey !== undefined && input.groupKey !== groupKey)
    throw new ServerError({
      statusCode: 409,
      message: 'The Last.fm account has changed.',
    })
  await requireUnlinkedGroup(account, group)
  await prepareManualMediaSearch('album')
  return { ...group, groupKey, query: searchQuery(group) }
}

export async function runLastfmSpotifySearch(
  context: TaskJobContext,
  input: Record<string, unknown>,
): Promise<TaskJobResult> {
  try {
    const options = SearchOptionsSchema.parse(input)
    await context.assertActive()
    await context.activity('Checking the scrobbled album')
    const account = await requireAccount()
    if (lastfmSpotifyGroupKey(account, options) !== options.groupKey)
      throw new ServerError({
        statusCode: 409,
        message: 'The Last.fm account has changed.',
      })
    try {
      await requireUnlinkedGroup(account, options)
    } catch (error) {
      if (
        error instanceof ServerError &&
        [404, 409].includes(error.response.statusCode)
      )
        return {
          outcome: 'complete',
          message:
            'Search skipped: the scrobbled album is missing or already linked.',
        }
      throw error
    }
    const lookup = await albumLookupPlan(account, options)
    if (lookup.kind === 'review')
      return {
        outcome: 'complete',
        message:
          'Spotify search skipped because the MusicBrainz album evidence does not identify one edition.',
        noProviderRequests: true,
        options: { resultCount: 0 },
      }
    const query =
      lookup.kind === 'text'
        ? options.query
        : lookup.input.key.kind === 'id'
          ? `spotify:album:${lookup.input.key.value}`
          : `upc:${lookup.input.key.value}`
    await context.activity(
      lookup.kind === 'key'
        ? 'Checking the Spotify edition'
        : 'Searching Spotify for the album',
    )
    const result = await searchManualMedia(
      {
        mediaType: 'album',
        q: query,
        page: 1,
        ...(lookup.kind === 'key' ? { exactMembership: true } : {}),
      },
      {
        assertActive: context.assertActive,
        jobId: context.jobId,
        subjectId: options.groupKey,
        ...(lookup.kind === 'key' ? { albumLookup: lookup.input } : {}),
      },
    )
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return {
      outcome: 'complete',
      message: `Spotify search returned ${result.items.length} albums.`,
      options: {
        query,
        resultCount: result.items.length,
        ...(lookup.kind === 'key'
          ? {
              musicbrainzReleaseId: lookup.releaseId,
              catalogueRevision: lookup.revision,
            }
          : {}),
      },
      metadata: {
        diagnostics: [{ kind: LASTFM_SPOTIFY_SEARCH_TASK, query, result }],
      },
    }
  } catch (error) {
    if (!(await context.isActive())) return { outcome: 'stopped' }
    return { outcome: 'failed', error }
  }
}

export async function queueLastfmSpotifySearches(
  input: LastfmSpotifySearchInput,
  userId: string | null,
) {
  const parsed = LastfmSpotifySearchInputSchema.parse(input)
  const account = await requireAccount()
  await prepareManualMediaSearch('album')
  const batchId = parsed.batchId ?? nanoid()
  let queued = 0
  let skipped = 0
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const group of parsed.groups) {
    const groupKey = lastfmSpotifyGroupKey(account, group)
    if (seen.has(groupKey)) {
      skipped += 1
      continue
    }
    seen.add(groupKey)
    try {
      await createTaskJob(LASTFM_SPOTIFY_SEARCH_TASK, userId, {
        taskOptions: { ...group, groupKey, batchId },
        skipActive: true,
      })
      queued += 1
    } catch (error) {
      if (
        error instanceof ServerError &&
        [404, 409].includes(error.response.statusCode)
      ) {
        skipped += 1
        continue
      }
      throw error
    }
  }
  if (skipped)
    warnings.push(
      'Linked, missing, duplicate or already queued albums were skipped.',
    )
  return EnrichmentResultSchema.parse({ batchId, queued, skipped, warnings })
}

export async function getLastfmSpotifySearchJobs(
  account: string,
  groups?: SearchGroup[],
) {
  const keys = groups?.map((group) => lastfmSpotifyGroupKey(account, group))
  const summaries = new Map<
    string,
    z.infer<typeof LastfmSpotifySearchJobSchema> & {
      artistKey: string
      albumKey: string
    }
  >()
  if (keys?.length === 0) return summaries
  const jobs = await db
    .selectDistinctOn([sql`${scrapeJob.options}->>'groupKey'`], {
      id: scrapeJob.id,
      status: scrapeJob.status,
      errorMessage: scrapeJob.errorMessage,
      groupKey: sql<unknown>`${scrapeJob.options}->>'groupKey'`,
      artistName: sql<unknown>`${scrapeJob.options}->>'artistName'`,
      albumName: sql<unknown>`${scrapeJob.options}->>'albumName'`,
      resultCount: sql<unknown>`${scrapeJob.options}->'resultCount'`,
    })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.provider, 'spotify'),
        sql`${scrapeJob.options}->>'task' = ${LASTFM_SPOTIFY_SEARCH_TASK}`,
        keys
          ? inArray(sql`${scrapeJob.options}->>'groupKey'`, keys)
          : undefined,
      ),
    )
    .orderBy(
      sql`${scrapeJob.options}->>'groupKey'`,
      desc(scrapeJob.createdAt),
      desc(scrapeJob.id),
    )
  for (const job of jobs) {
    const key = z.string().parse(job.groupKey)
    const group = LastfmSpotifySearchGroupSchema.safeParse({
      artistName: job.artistName,
      albumName: job.albumName,
    })
    if (!group.success || lastfmSpotifyGroupKey(account, group.data) !== key)
      continue
    summaries.set(key, {
      ...LastfmSpotifySearchJobSchema.parse({
        jobId: job.id,
        status: job.status,
        errorMessage: job.errorMessage,
        resultCount: job.resultCount,
      }),
      artistKey: albumNameKey(group.data.artistName),
      albumKey: albumNameKey(group.data.albumName),
    })
  }
  return summaries
}

export async function getLastfmSpotifySearch(input: SearchGroup) {
  const group = LastfmSpotifySearchGroupSchema.parse(input)
  const account = await requireAccount()
  const summaries = await getLastfmSpotifySearchJobs(account, [group])
  const job = summaries.get(lastfmSpotifyGroupKey(account, group)) ?? null
  // The different tracks scrobbled under the name tell its releases apart.
  const tracksPlayed = (await getLastfmGroupTracks(group)).items.length
  if (!job)
    return LastfmSpotifySearchSchema.parse({
      job: null,
      query: searchQuery(group),
      result: null,
      tracksPlayed,
    })
  const logs =
    job.status === 'succeeded'
      ? await db
          .select({ metadata: scrapeJobLog.metadata })
          .from(scrapeJobLog)
          .where(
            and(
              eq(scrapeJobLog.jobId, job.jobId),
              sql`${scrapeJobLog.metadata} ? 'diagnostics'`,
            ),
          )
      : []
  for (const log of logs) {
    const stored = StoredResultSchema.safeParse(log.metadata)
    const entry = stored.success ? stored.data.diagnostics[0] : undefined
    if (entry) {
      const ids = entry.result.items.flatMap((item) =>
        item.mediaItemId === null ? [] : [item.mediaItemId],
      )
      const existing = ids.length
        ? await db
            .select({ id: mediaItem.id })
            .from(mediaItem)
            .where(
              and(inArray(mediaItem.id, ids), eq(mediaItem.mediaType, 'album')),
            )
        : []
      const retainedIds = new Set(existing.map((item) => item.id))
      return LastfmSpotifySearchSchema.parse({
        job,
        query: entry.query,
        result: {
          ...entry.result,
          items: entry.result.items.map((item) => ({
            ...item,
            mediaItemId:
              item.mediaItemId !== null && retainedIds.has(item.mediaItemId)
                ? item.mediaItemId
                : null,
          })),
        },
        tracksPlayed,
      })
    }
  }
  return LastfmSpotifySearchSchema.parse({
    job,
    query: searchQuery(group),
    result: null,
    tracksPlayed,
  })
}
