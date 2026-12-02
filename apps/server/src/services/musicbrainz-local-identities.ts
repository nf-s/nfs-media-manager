import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { externalIdUrl } from '@repo/schemas/external-id-url'
import { MusicBrainzCoreEvidenceSchema } from '@repo/schemas/musicbrainz-core'
import { MusicBrainzIdPassStepSchema } from '@repo/schemas/musicbrainz-id-pass'
import type {
  MusicBrainzLocalIdentities,
  MusicBrainzLocalIdentityValue,
  MusicBrainzLocalWorkingId,
} from '@repo/schemas/musicbrainz-local-identities'
import { db } from '@/lib/db'
import { ServerError } from '@/lib/error'
import {
  heldKey,
  musicBrainzLocalMarker,
  readHeldIdentities,
  referenceIdentity,
} from './musicbrainz-id-pass/library'

type Scope = { kind: 'media'; id: string } | { kind: 'artist'; id: string }

const ItemRowsSchema = z.array(z.object({ kind: z.string() }))

const EvidenceRowsSchema = z.array(
  z.object({
    entityType: z.string(),
    entityMbid: z.string(),
    matchMethod: z.string(),
    basis: z.string(),
    service: z.string(),
    kind: z.string(),
    value: z.string(),
    sourceType: z.string(),
    sourceMbid: z.string(),
    linkType: z.string().nullable(),
    ended: z.boolean(),
    exportName: z.string(),
  }),
)

const PassRowsSchema = z.array(
  z.object({
    provider: z.string(),
    referenceType: z.string(),
    externalId: z.string(),
    decidedBy: MusicBrainzIdPassStepSchema.nullable().catch(null),
    sourceMbid: z.string().nullable(),
  }),
)

const CoreMatchRowsSchema = z.array(z.object({ evidence: z.unknown() }))

async function itemKind(scope: Scope) {
  const [row] = ItemRowsSchema.parse(
    (
      await db.execute(
        scope.kind === 'artist'
          ? sql`select 'artist' as kind from artist where id = ${scope.id}`
          : sql`select media_type as kind from media_item where id = ${scope.id}`,
      )
    ).rows,
  )
  const kind = row?.kind
  if (kind === 'album' || kind === 'track' || kind === 'artist') return kind
  throw new ServerError({
    statusCode: 404,
    message:
      scope.kind === 'artist' ? 'Artist not found' : 'Album or track not found',
  })
}

async function readEvidence(scope: Scope) {
  const owner =
    scope.kind === 'artist'
      ? sql`artist_id = ${scope.id}`
      : sql`media_item_id = ${scope.id}`
  return EvidenceRowsSchema.parse(
    (
      await db.execute(sql`
        select entity_type as "entityType", entity_mbid as "entityMbid",
          match_method as "matchMethod", basis, service, kind, value,
          source_type as "sourceType", source_mbid as "sourceMbid",
          link_type as "linkType", ended, export_name as "exportName"
        from musicbrainz_local_identity
        where ${owner}
        order by service, kind, value,
          -- The identified entity's own links first, then its releases.
          source_type = entity_type desc, source_mbid`)
    ).rows,
  )
}

/** The pass's rows for the item: which step decided each and where it came from. */
async function readPassRows(id: string) {
  return PassRowsSchema.parse(
    (
      await db.execute(sql`
        select provider, reference_type as "referenceType",
          external_id as "externalId",
          metadata->${musicBrainzLocalMarker}->>'decidedBy' as "decidedBy",
          metadata->${musicBrainzLocalMarker}->'source'->>'mbid' as "sourceMbid"
        from provider_reference
        where media_item_id = ${id}
          and metadata ? ${musicBrainzLocalMarker}`)
    ).rows,
  )
}

/** Release group and release MBIDs from a MusicBrainz Core match. */
async function readCoreMatchMbids(id: string) {
  const rows = CoreMatchRowsSchema.parse(
    (
      await db.execute(sql`
        select evidence from musicbrainz_core_match
        where media_item_id = ${id} and status <> 'dismissed'`)
    ).rows,
  )
  return rows.flatMap(
    ({ evidence }) =>
      MusicBrainzCoreEvidenceSchema.safeParse(evidence).data?.identities ?? [],
  )
}

async function workingIds(kind: 'album' | 'track', id: string) {
  const [held, passRows] = await Promise.all([
    readHeldIdentities(db, kind, [id]),
    readPassRows(id),
  ])
  const decided = new Map<string, (typeof passRows)[number]>()
  for (const row of passRows) {
    const value = referenceIdentity(
      kind,
      row.provider,
      row.referenceType,
      row.externalId,
    )
    if (value && value !== 'core-spotify') decided.set(heldKey(value), row)
  }
  const working = new Map<
    string,
    { kind: string; service: string; value: string } & {
      workingId: MusicBrainzLocalWorkingId
    }
  >()
  for (const [key, value] of held.get(id)?.identities ?? []) {
    const pass = value.origin === 'pass' ? decided.get(key) : undefined
    working.set(key, {
      service: value.service,
      kind: value.kind,
      value: value.value,
      workingId: {
        origin: value.origin === 'pass' ? 'pass' : 'library',
        decidedBy: pass?.decidedBy ?? null,
        sourceMbid: pass?.sourceMbid ?? null,
      },
    })
  }
  return working
}

const mbidPreference = ['release-group', 'release'] as const

function albumMbid(
  candidates: readonly { kind: string; value: string }[],
): MusicBrainzLocalIdentities['musicBrainz'] {
  for (const entityType of mbidPreference) {
    const found = candidates.find((candidate) => candidate.kind === entityType)
    if (found) return { entityType, mbid: found.value }
  }
  return null
}

/**
 * Every external ID the local MusicBrainz database holds for an album, track
 * or artist, grouped by value with the entities that carry it, and which
 * value the library uses for each pair.
 */
export async function getMusicBrainzLocalIdentities(
  scope: Scope,
): Promise<MusicBrainzLocalIdentities> {
  const kind = await itemKind(scope)
  const [evidence, working, coreMbids] = await Promise.all([
    readEvidence(scope),
    kind === 'artist' ? undefined : workingIds(kind, scope.id),
    kind === 'album' ? readCoreMatchMbids(scope.id) : [],
  ])
  const ids = new Map<string, MusicBrainzLocalIdentityValue>()
  for (const row of evidence) {
    const key = heldKey(row)
    const source = {
      entityType: row.sourceType,
      mbid: row.sourceMbid,
      linkType: row.linkType,
      ended: row.ended,
      exportName: row.exportName,
    }
    const existing = ids.get(key)
    if (existing) existing.sources.push(source)
    else
      ids.set(key, {
        service: row.service,
        kind: row.kind,
        value: row.value,
        url: externalIdUrl(row) ?? null,
        sources: [source],
        workingId: working?.get(key)?.workingId ?? null,
      })
  }
  const [first] = evidence
  const mbids =
    kind === 'album'
      ? [
          ...[...(working?.values() ?? [])].filter(
            (held) => held.service === 'musicbrainz',
          ),
          ...coreMbids
            .filter((identity) => identity.provider === 'musicbrainz')
            .map((identity) => ({
              kind: identity.referenceType,
              value: identity.externalId,
            })),
          ...(first?.entityType === 'release-group'
            ? [{ kind: 'release-group', value: first.entityMbid }]
            : []),
        ]
      : []
  return {
    identified: first
      ? {
          entityType: first.entityType,
          mbid: first.entityMbid,
          matchMethod: first.matchMethod,
          basis: first.basis,
        }
      : null,
    musicBrainz: albumMbid(mbids),
    ids: [...ids.values()],
  }
}
