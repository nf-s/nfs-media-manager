import { and, desc, eq, sql } from 'drizzle-orm'
import type { JsonValue, PluginReference } from '@repo/media-plugin-sdk'
import {
  preferredAlbumBarcode,
  isAcceptedAlbumReference,
  isSpotifyAlbumIdentification,
  spotifyAlbumId,
  UsableAlbumBarcodeSchema,
} from '@repo/schemas/provider-identification'
import type { z } from 'zod'
import {
  ALBUM_ADMISSION_METADATA_TASK,
  type AlbumAdmissionConfirmation,
  AlbumAdmissionAddressSchema,
  AlbumAdmissionOptionsSchema,
  AlbumAdmissionProviderSchema,
  AlbumAdmissionStageSchema,
  AlbumAdmissionStepSchema,
} from '@repo/schemas/album-admission'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import { createStableId } from '@/lib/media-utils'
import {
  createAlbumMatchRejectionPredicate,
  effectiveReferenceOverrides,
} from '@/lib/album-match-identities'
import {
  mediaItem,
  musicBrainzCoreMatch,
  providerCurrentState,
  scrapeJob,
  scrapeJobLog,
} from '@/schemas/db'
import { MatchClassificationSchema } from '@repo/schemas/match-decisions'
import { readAlbumMatchRejections } from './album-match-rejections'
import { lockLibraryTrackWrites } from './album-library-tracks'
import {
  verifiedRymAlbumAddress,
  verifiedRymAlbumAddresses,
} from './album-verified-rym-address'
import { wakeJobProvider } from './job-dispatch-context'
import {
  enqueueAlbumAdmissionLookup,
  type JobTransaction,
  type TaskJobContext,
  type TaskJobResult,
} from './jobs'
import { readMusicBrainzIdPassItemsById } from './musicbrainz-id-pass/library'
import { persistMusicBrainzIdPassDecisions } from './musicbrainz-id-pass/persist'
import { decideMusicBrainzIdPassResolved } from './musicbrainz-id-pass/plan'
import { matchStoredCoreItems } from './musicbrainz-core-backfill'
import { lookupMusicBrainzLocalIdPass } from './musicbrainz-local/lookup'
import {
  albumRequestAddressHints,
  getProviderReferenceHints,
} from './provider-reference-hints'
import { hasCompleteStoredSpotifyTrackList } from './spotify-album-reference'

type AlbumAdmissionProvider = z.infer<typeof AlbumAdmissionProviderSchema>
const stages = AlbumAdmissionStageSchema.options
type Stage = z.infer<typeof AlbumAdmissionStageSchema>
type Step = z.infer<typeof AlbumAdmissionStepSchema>
type Address = z.infer<typeof AlbumAdmissionAddressSchema>

const addressTypes: Record<
  Exclude<AlbumAdmissionProvider, 'spotify' | 'serply'>,
  string[]
> = {
  musicbrainz: ['release-group', 'release'],
  discogs: ['master', 'release'],
  lastfm: ['mbid', 'url'],
}

async function currentAlbum(id: string) {
  return db.query.mediaItem.findFirst({
    where: (table, operators) =>
      operators.and(
        operators.eq(table.id, id),
        operators.eq(table.inLibrary, true),
        operators.eq(table.mediaType, 'album'),
        sql`${table.metadata}->>'legacyHidden' is distinct from 'true'`,
      ),
    columns: { id: true, title: true, releaseDate: true },
    with: {
      album: { columns: { spotifyUrl: true } },
      providerReferences: true,
      credits: {
        where: (table, operators) => operators.eq(table.role, 'artist'),
        orderBy: (table, operators) => [
          operators.asc(table.billingOrder),
          operators.asc(table.artistId),
        ],
        with: { artist: { columns: { name: true } } },
      },
    },
  })
}

export async function albumAdmissionLookupAddress(
  id: string,
  provider: AlbumAdmissionProvider,
): Promise<Address | undefined> {
  const record = await currentAlbum(id)
  if (!record) return
  if (provider === 'serply') return verifiedRymAlbumAddress(id)
  const [overrides, rejected] = await Promise.all([
    db.query.providerReferenceOverride.findMany({
      where: (table, operators) => operators.eq(table.mediaItemId, id),
      orderBy: (table, { asc }) => [asc(table.createdAt), asc(table.id)],
    }),
    readAlbumMatchRejections(db, id),
  ])
  const rejects = createAlbumMatchRejectionPredicate(provider, rejected)
  const references = record.providerReferences.filter(
    (ref) => isAcceptedAlbumReference(ref) && !rejects(ref),
  )
  const { active } = effectiveReferenceOverrides(
    overrides.filter((ref) => ref.provider === provider),
    rejects,
  )
  const explicit: PluginReference[] = active.map((ref) => ({
    ...ref,
    isPrimary: true,
    metadata: { sourceProvider: provider, manualOverride: true },
  }))
  const cross = albumRequestAddressHints(
    provider,
    {
      spotifyUrl: record.album?.spotifyUrl ?? null,
      references: record.providerReferences,
      overrides,
      rejected,
    },
    provider === 'spotify',
  )
  const stored = references
    .filter((ref) => ref.provider === provider)
    .map((ref) => ({
      ...ref,
      metadata: { ...ref.metadata, sourceProvider: provider },
    }))
  const core = await getProviderReferenceHints({
    provider,
    mediaType: 'album',
    mediaItemId: id,
    existingReferences: [...explicit, ...stored],
    identifierTypes:
      provider === 'spotify' ? ['album'] : addressTypes[provider],
  })
  if (provider === 'spotify') {
    const native = references.filter(isSpotifyAlbumIdentification)
    const candidates = explicit.length
      ? explicit
      : [...native, ...core, ...cross]
    const ids = new Set(
      candidates.flatMap((ref) => spotifyAlbumId(ref.externalId) ?? []),
    )
    const [edition] = ids
    if (ids.size > 1) return
    if (edition) return { referenceType: 'album', externalId: edition }
    if (
      record.providerReferences.some(isSpotifyAlbumIdentification) ||
      explicit.length
    )
      return
  } else {
    const candidates = explicit.length
      ? explicit
      : [...stored, ...core, ...cross]
    for (const type of addressTypes[provider]) {
      const matches = candidates.filter(
        (ref) => ref.referenceType === type && !rejects(ref),
      )
      const ids = new Set(matches.map((ref) => ref.externalId))
      const [externalId] = ids
      if (ids.size > 1) return
      if (externalId) return { referenceType: type, externalId }
    }
    if (
      provider === 'lastfm' ||
      record.providerReferences.some(
        (ref) =>
          ref.provider === provider &&
          addressTypes[provider].includes(ref.referenceType),
      )
    )
      return
  }
  if (rejected.some((ref) => ref.provider === provider)) return
  const barcode = preferredAlbumBarcode(
    references,
    provider === 'spotify' ? provider : undefined,
  )
  if (barcode) return { referenceType: 'upc', externalId: barcode }
  if (
    references.some(
      (ref) =>
        ['upc', 'ean'].includes(ref.referenceType) &&
        UsableAlbumBarcodeSchema.safeParse(ref.externalId).success,
    )
  )
    return
  const names = record.credits
    .map(({ artist }) => artist.name.trim())
    .filter(Boolean)
  if (record.title.trim() && names.length)
    return {
      referenceType: 'name-search',
      externalId: createStableId(
        'album-search',
        JSON.stringify([record.title, names, record.releaseDate]),
      ),
    }
}

async function runCore(
  context: TaskJobContext,
  albumId: string,
  stage: Stage,
): Promise<Step> {
  await context.activity('Checking local MusicBrainz IDs')
  const heldMatch = async (database: Pick<typeof db, 'select'>) => {
    const [match] = await database
      .select({ status: musicBrainzCoreMatch.status })
      .from(musicBrainzCoreMatch)
      .where(eq(musicBrainzCoreMatch.mediaItemId, albumId))
    if (match?.status === 'dismissed')
      return 'The local MusicBrainz match was dismissed. Open Sources to review it.'
    if (match?.status === 'manual')
      return 'The chosen MusicBrainz match was kept.'
  }
  const held = await heldMatch(db)
  if (held) return { stage, status: 'skipped', message: held }
  const library = await readMusicBrainzIdPassItemsById(db, {
    kind: 'album',
    ids: [albumId],
  })
  const lookup = await lookupMusicBrainzLocalIdPass('album', library.items)
  if (lookup.status === 'ok') {
    const decisions = decideMusicBrainzIdPassResolved(
      { nameFallback: false },
      { library, held: new Map() },
      lookup,
    )
    const heldBeforeWrite = await context.checkpoint(async (tx) => {
      await lockLibraryTrackWrites(tx)
      const current = await heldMatch(tx)
      if (current) return current
      await persistMusicBrainzIdPassDecisions(tx, decisions, {
        runId: context.jobId,
        jobId: context.jobId,
        exportName: lookup.exportName,
      })
    })
    if (heldBeforeWrite)
      return { stage, status: 'skipped', message: heldBeforeWrite }
    if (decisions.some((decision) => decision.identity))
      return { stage, status: 'saved' }
    if (
      decisions.some(
        ({ unresolved }) =>
          unresolved === 'ids-disagree' ||
          unresolved === 'ambiguous-id' ||
          unresolved === 'ambiguous-name',
      )
    )
      return {
        stage,
        status: 'review',
        message:
          'Local MusicBrainz found conflicting matches. Review the album’s Sources before searching by name.',
      }
  }
  const matched = await context.checkpoint((tx) =>
    matchStoredCoreItems(tx, 'album', [albumId], {
      apply: true,
      jobId: context.jobId,
    }),
  )
  return matched
    ? { stage, status: 'saved' }
    : {
        stage,
        status: 'skipped',
        message:
          lookup.status === 'unavailable'
            ? 'Local MusicBrainz lookup unavailable. No match was found in the stored catalogue.'
            : 'No confirmed local MusicBrainz match.',
      }
}

async function providerAlreadySaved(
  albumId: string,
  provider: AlbumAdmissionProvider,
  address: Address,
) {
  if (provider === 'spotify')
    return (
      address.referenceType === 'album' &&
      hasCompleteStoredSpotifyTrackList(db, albumId, address.externalId)
    )
  const [state] = await db
    .select({ latestSnapshotId: providerCurrentState.latestSnapshotId })
    .from(providerCurrentState)
    .where(
      and(
        eq(providerCurrentState.mediaItemId, albumId),
        eq(providerCurrentState.provider, provider),
      ),
    )
  return Boolean(state?.latestSnapshotId)
}

export async function runAlbumAdmissionMetadata(
  context: TaskJobContext,
  raw: Record<string, JsonValue>,
): Promise<TaskJobResult> {
  const { albumId, albumAdmission } = AlbumAdmissionOptionsSchema.parse(raw)
  if (!(await currentAlbum(albumId)))
    return {
      outcome: 'stopped',
      stoppedMessage: 'Album is no longer in the library.',
    }
  const steps = [...albumAdmission.steps]
  if (albumAdmission.waitingFor) {
    const stage = AlbumAdmissionProviderSchema.parse(stages[steps.length])
    const childJobId = albumAdmission.waitingFor
    const [child] = await db
      .select({
        status: scrapeJob.status,
        message: scrapeJob.errorMessage,
      })
      .from(scrapeJob)
      .where(eq(scrapeJob.id, childJobId))
    if (child?.status === 'queued' || child?.status === 'running')
      return { outcome: 'continue' }
    const [failure] =
      child?.status === 'failed'
        ? await db
            .select({
              classification: sql<
                string | null
              >`${scrapeJobLog.metadata}->>'classification'`,
            })
            .from(scrapeJobLog)
            .where(
              and(
                eq(scrapeJobLog.jobId, childJobId),
                eq(scrapeJobLog.level, 'error'),
              ),
            )
            .orderBy(desc(scrapeJobLog.createdAt), desc(scrapeJobLog.id))
            .limit(1)
        : []
    const status =
      child?.status === 'succeeded'
        ? 'saved'
        : child?.status === 'cancelled'
          ? 'cancelled'
          : MatchClassificationSchema.safeParse(failure?.classification).success
            ? 'review'
            : 'failed'
    steps.push({
      stage,
      status,
      childJobId,
      ...(child?.message && { message: child.message }),
    })
    if (status === 'cancelled') {
      await context.checkpoint((tx) =>
        tx
          .update(scrapeJob)
          .set({
            options: sql`${scrapeJob.options} || ${JSON.stringify({ albumAdmission: { steps } })}::jsonb`,
          })
          .where(eq(scrapeJob.id, context.jobId)),
      )
      return {
        outcome: 'stopped',
        stoppedMessage: 'Album metadata lookup was cancelled.',
      }
    }
  }
  for (const stage of stages.slice(steps.length)) {
    await context.assertActive()
    if (stage === 'core' || stage === 'core-after-spotify') {
      steps.push(
        stage === 'core-after-spotify' &&
          !steps.some(
            (step) =>
              step.stage === 'spotify' &&
              step.status === 'saved' &&
              step.childJobId,
          )
          ? { stage, status: 'skipped' }
          : await runCore(context, albumId, stage),
      )
      continue
    }
    const address = await albumAdmissionLookupAddress(albumId, stage)
    if (!address) {
      steps.push({
        stage,
        status: 'review',
        message:
          stage === 'serply'
            ? 'No verified Rate Your Music release URL. No paid search queued.'
            : 'No verified address. Choose a match in Sources.',
      })
      continue
    }
    if (
      address.referenceType === 'name-search' &&
      steps.some(
        (step) =>
          ((step.stage === 'core' || step.stage === 'core-after-spotify') &&
            step.status === 'review') ||
          (step.stage === 'spotify' &&
            (step.status === 'review' || step.status === 'failed')),
      )
    ) {
      steps.push({
        stage,
        status: 'review',
        message:
          'An earlier match needs review. Choose a verified release in Sources.',
      })
      continue
    }
    if (await providerAlreadySaved(albumId, stage, address)) {
      steps.push({
        stage,
        status: 'skipped',
        message: 'Provider metadata is already stored.',
      })
      continue
    }
    const queued = await context.checkpoint(async (tx) => {
      const result = await enqueueAlbumAdmissionLookup(
        tx,
        context,
        albumId,
        stage,
        address,
      )
      if ('message' in result) return result
      await tx
        .update(scrapeJob)
        .set({
          status: 'queued',
          updatedAt: new Date(),
          options: sql`${scrapeJob.options} || ${JSON.stringify({ albumAdmission: { steps, waitingFor: result.id } })}::jsonb`,
        })
        .where(eq(scrapeJob.id, context.jobId))
      return result
    })
    if ('message' in queued) {
      steps.push({ stage, status: 'skipped', message: queued.message })
      continue
    }
    await wakeJobProvider(stage).catch(() => undefined)
    return { outcome: 'checkpoint-complete' }
  }
  return {
    outcome: 'complete',
    noProviderRequests: true,
    message: steps.some(
      (step) => step.status === 'review' || step.status === 'failed',
    )
      ? 'Album metadata checked. Open Sources or the provider jobs to review missing metadata.'
      : 'Album metadata checked.',
    options: { albumAdmission: { steps } },
  }
}

/** The queue lock covers both the new job and the link back to its review. */
export async function confirmAdmissionLookup(
  tx: JobTransaction,
  confirmation: AlbumAdmissionConfirmation,
  provider: string,
  ids: string[],
  jobId: string,
) {
  const { jobId: parentId, url } = confirmation
  const [parent] = await tx
    .select({ options: scrapeJob.options })
    .from(scrapeJob)
    .where(
      and(
        eq(scrapeJob.id, parentId),
        eq(scrapeJob.status, 'succeeded'),
        sql`${scrapeJob.options}->>'task' = ${ALBUM_ADMISSION_METADATA_TASK}`,
      ),
    )
    .for('update')
  const admission = AlbumAdmissionOptionsSchema.safeParse(parent?.options).data
  if (
    provider !== 'serply' ||
    !admission ||
    ids.length !== 1 ||
    admission.albumId !== ids[0] ||
    !admission.albumAdmission.steps.some(
      (step) => step.stage === 'serply' && step.status === 'review',
    )
  )
    throw new ServerError({
      statusCode: 409,
      message:
        'Open the latest library addition for this album to check its Rate Your Music URL.',
    })
  const previous = admission.albumAdmission.confirmedRymJobId
  if (previous) return previous
  const current = await tx.query.mediaItem.findFirst({
    columns: { inLibrary: true },
    where: (table, { eq }) => eq(table.id, admission.albumId),
  })
  if (
    !current?.inLibrary ||
    (await verifiedRymAlbumAddresses(ids, tx)).get(admission.albumId)
      ?.externalId !== url
  )
    throw new ServerError({
      statusCode: 409,
      message:
        'Check library membership and the saved Rate Your Music URL in Sources before requesting a search.',
    })
  await tx
    .update(scrapeJob)
    .set({
      options: sql`jsonb_set(${scrapeJob.options},'{albumAdmission,confirmedRymJobId}',to_jsonb(${jobId}::text))`,
      updatedAt: new Date(),
    })
    .where(eq(scrapeJob.id, parentId))
}
