import type {
  MusicBrainzIdPassBasis,
  MusicBrainzIdPassItem,
  MusicBrainzIdPassItemKind,
  MusicBrainzIdPassResolution,
  MusicBrainzIdPassSelection,
  MusicBrainzIdPassSelectionState,
  MusicBrainzIdPassStep,
  MusicBrainzIdPassUnresolved,
} from '@repo/schemas/musicbrainz-id-pass'
import type {
  MusicBrainzIdPassHeldMbidRefusal,
  MusicBrainzIdPassHeldMbidSource,
} from './held-mbid'
import { isWorkingIdPair, writesWorkingId } from './persist'
import { coreSpotifyAlbumLinkType, type MusicBrainzIdPassPlan } from './plan'
import {
  persistsMusicBrainzIdPassDecision,
  type MusicBrainzIdPassDecided,
} from './selection'

/** Examples kept per list. Counts are always complete. */
const exampleLimit = 20

type Split = { owned: number; shadow: number }

type Example = {
  id: string
  title: string | null
  artist: string | null
  held: string[]
  candidates: string[]
}

type Examples<T> = { count: number; examples: T[] }

const split = (): Split => ({ owned: 0, shadow: 0 })
const examples = <T>(): Examples<T> => ({ count: 0, examples: [] })

function record<T>(list: Examples<T>, example: () => T) {
  list.count += 1
  if (list.examples.length < exampleLimit) list.examples.push(example())
}

const lateSteps = new Set<MusicBrainzIdPassStep>(['most-linked', 'original'])

function kindTotals() {
  return {
    items: 0,
    resolved: { id: 0, name: 0, 'name-fallback': 0 } satisfies Record<
      MusicBrainzIdPassBasis,
      number
    >,
    unresolved: {
      'no-match': 0,
      'ambiguous-name': 0,
      'ambiguous-id': 0,
      'ids-disagree': 0,
      'name-not-accepted': 0,
    } satisfies Record<MusicBrainzIdPassUnresolved, number>,
    /** `name-not-accepted`: an album or track whose IDs MusicBrainz does not know, and artists. */
    nameNotAccepted: { idsUnknownUniqueName: 0, artists: 0 },
    /** Items by how many IDs the library held of its own before the pass. */
    heldIdentities: { none: split(), one: split(), several: split() },
    /** Items an apply gives at least one new or replaced working ID. */
    itemsGainingWorkingIds: split(),
    timings: { readMs: 0, resolveMs: 0, decideMs: 0 },
  }
}

function selectionTotals() {
  return {
    states: {
      new: split(),
      confirmed: split(),
      conflict: split(),
      kept: split(),
      replaced: split(),
    } satisfies Record<MusicBrainzIdPassSelectionState, Split>,
    steps: {
      only: split(),
      library: split(),
      release: split(),
      edition: split(),
      official: split(),
      'most-linked': split(),
      original: split(),
    } satisfies Record<MusicBrainzIdPassStep, Split>,
  }
}

/** What the held-MBID rule did for one kind and source. */
function heldMbidTotals() {
  return {
    identified: 0,
    refused: {
      'held-mbids-disagree': examples<string>(),
      'held-mbid-contradicted': examples<string>(),
      'held-mbid-version-unclear': examples<string>(),
    } satisfies Record<MusicBrainzIdPassHeldMbidRefusal, Examples<string>>,
  }
}

const sorted = <Value>(map: Map<string, Value>) =>
  Object.fromEntries(
    [...map].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  )

type GroupExample = { releaseGroup: string; owned: string[]; shadows: string[] }

const pairKey = (
  kind: MusicBrainzIdPassItemKind,
  selection: Pick<MusicBrainzIdPassSelection, 'service' | 'kind'>,
) => `${kind} ${selection.service}/${selection.kind}`

const identityText = (value: {
  service: string
  kind: string
  value: string
}) => `${value.service}/${value.kind}/${value.value}`

/**
 * Collects a dry run or an apply window by window into a JSON report. Memory
 * stays bounded: counts, capped example lists and one map from release group
 * to album IDs. With `heldMbid`, the report adds what the held-MBID rule
 * identified and refused per kind and source, with example item IDs.
 */
export function createMusicBrainzIdPassReport(
  options: { heldMbid: boolean } = { heldMbid: false },
) {
  let exportName: string | null = null
  const kinds = new Map<
    MusicBrainzIdPassItemKind,
    ReturnType<typeof kindTotals>
  >()
  /** Allow-listed pairs an apply writes, apart from pairs selected as evidence only. */
  const selections = {
    workingIds: new Map<string, ReturnType<typeof selectionTotals>>(),
    evidenceOnly: new Map<string, ReturnType<typeof selectionTotals>>(),
  }
  const unresolvedExamples = {
    'ids-disagree': examples<Example>(),
    'ambiguous-id': examples<Example>(),
    'ambiguous-name': examples<Example>(),
  }
  const libraryNotCandidate = new Map<string, Examples<Example>>()
  const late = {
    byService: new Map<string, number>(),
    spotifyAlbum: examples<Example>(),
    anyService: examples<Example & { services: string[] }>(),
  }
  const groups = new Map<string, { owned: string[]; shadow: string[] }>()
  const core = { rows: 0, albums: 0, albumsGainingSpotifyId: 0 }
  const writes = { evidenceRows: 0, workingIds: 0, nativeColumns: 0 }
  type HeldMbidSources = Map<
    MusicBrainzIdPassHeldMbidSource,
    ReturnType<typeof heldMbidTotals>
  >
  const heldMbid = new Map<string, HeldMbidSources>()

  function addHeldMbid(
    item: MusicBrainzIdPassItem,
    decision: MusicBrainzIdPassDecided,
  ) {
    const outcome = decision.heldMbid
    if (!outcome) return
    const sources: HeldMbidSources = heldMbid.get(item.kind) ?? new Map()
    heldMbid.set(item.kind, sources)
    const totals = sources.get(outcome.source) ?? heldMbidTotals()
    sources.set(outcome.source, totals)
    if (outcome.outcome === 'identified') totals.identified += 1
    else record(totals.refused[outcome.reason], () => item.id)
  }

  function addDecision(
    item: MusicBrainzIdPassItem,
    resolution: MusicBrainzIdPassResolution | undefined,
    decision: MusicBrainzIdPassDecided,
  ) {
    addHeldMbid(item, decision)
    const totals = kinds.get(item.kind) ?? kindTotals()
    kinds.set(item.kind, totals)
    totals.items += 1
    const side = item.inLibrary ? 'owned' : 'shadow'
    const own = item.identities.filter(
      (identity) => identity.origin === 'library',
    ).length
    totals.heldIdentities[own === 0 ? 'none' : own === 1 ? 'one' : 'several'][
      side
    ] += 1
    const held = item.identities.map(identityText)
    const example = (candidates: string[]): Example => ({
      id: item.id,
      title: item.title,
      artist: item.artist,
      held,
      candidates,
    })
    if (decision.unresolved) {
      totals.unresolved[decision.unresolved] += 1
      if (decision.unresolved === 'name-not-accepted') {
        if (item.kind === 'artist') totals.nameNotAccepted.artists += 1
        else totals.nameNotAccepted.idsUnknownUniqueName += 1
      }
      if (
        decision.unresolved === 'ids-disagree' ||
        decision.unresolved === 'ambiguous-id' ||
        decision.unresolved === 'ambiguous-name'
      )
        record(unresolvedExamples[decision.unresolved], () =>
          example([
            ...new Set(
              (resolution?.matches ?? []).map(
                (match) =>
                  `${match.target.entityType}/${match.target.mbid}${match.input ? ` via ${identityText(match.input)}` : ''}`,
              ),
            ),
          ]),
        )
      return
    }
    if (decision.basis) totals.resolved[decision.basis] += 1
    // What the run writes: with the held-MBID rule, only items it identified.
    const writing = persistsMusicBrainzIdPassDecision(
      decision,
      options.heldMbid,
    )
    const target = decision.identity?.target
    if (item.kind === 'album' && target?.entityType === 'release-group') {
      const group = groups.get(target.mbid) ?? { owned: [], shadow: [] }
      group[side].push(item.id)
      groups.set(target.mbid, group)
    }
    if (writing)
      writes.evidenceRows += new Set(
        decision.evidence.map((candidate) =>
          JSON.stringify([
            candidate.service,
            candidate.kind,
            candidate.value,
            candidate.source.mbid,
          ]),
        ),
      ).size
    const lateServices: string[] = []
    let gains = false
    for (const selection of decision.selections) {
      const key = pairKey(item.kind, selection)
      const group = isWorkingIdPair(item.kind, selection)
        ? selections.workingIds
        : selections.evidenceOnly
      const pair = group.get(key) ?? selectionTotals()
      group.set(key, pair)
      pair.states[selection.state][side] += 1
      if (selection.decidedBy) pair.steps[selection.decidedBy][side] += 1
      if (selection.state === 'conflict') {
        const list = libraryNotCandidate.get(key) ?? examples<Example>()
        libraryNotCandidate.set(key, list)
        record(list, () => ({
          ...example(selection.candidateValues),
          held: selection.heldValues,
        }))
      }
      if (writing && writesWorkingId(item.kind, selection)) {
        gains = true
        writes.workingIds += 1
        if (
          selection.state === 'new' &&
          selection.service === 'spotify' &&
          selection.kind === (item.kind === 'album' ? 'album' : 'track')
        )
          writes.nativeColumns += 1
      }
      if (
        writing &&
        item.kind === 'album' &&
        selection.service === 'spotify' &&
        selection.kind === 'album' &&
        selection.state === 'new' &&
        selection.candidate?.linkType === coreSpotifyAlbumLinkType
      )
        core.albumsGainingSpotifyId += 1
      if (
        item.kind === 'album' &&
        item.inLibrary &&
        selection.state !== 'confirmed' &&
        selection.state !== 'conflict' &&
        selection.decidedBy &&
        lateSteps.has(selection.decidedBy)
      ) {
        lateServices.push(`${selection.service}/${selection.kind}`)
        late.byService.set(key, (late.byService.get(key) ?? 0) + 1)
        if (selection.service === 'spotify' && selection.kind === 'album')
          record(late.spotifyAlbum, () => ({
            ...example(selection.candidateValues),
            held: selection.heldValues,
          }))
      }
    }
    if (gains) totals.itemsGainingWorkingIds[side] += 1
    if (lateServices.length)
      record(late.anyService, () => ({
        ...example([]),
        services: lateServices,
      }))
  }

  return {
    add(
      plan: Pick<
        MusicBrainzIdPassPlan,
        | 'items'
        | 'resolutions'
        | 'decisions'
        | 'coreSpotifyAlbums'
        | 'timings'
        | 'exportName'
      >,
    ) {
      exportName = plan.exportName
      plan.items.forEach((item, index) => {
        const decision = plan.decisions[index]
        if (decision) addDecision(item, plan.resolutions[index], decision)
      })
      const kind = plan.items[0]?.kind
      const totals = kind ? kinds.get(kind) : undefined
      if (totals) {
        totals.timings.readMs += plan.timings.readMs
        totals.timings.resolveMs += plan.timings.resolveMs
        totals.timings.decideMs += plan.timings.decideMs
      }
      for (const values of plan.coreSpotifyAlbums.values()) {
        core.albums += 1
        core.rows += values.length
      }
    },
    result(elapsedMs: number) {
      const shared: {
        groups: number
        shadows: number
        examples: GroupExample[]
      } = { groups: 0, shadows: 0, examples: [] }
      const owned: {
        groups: number
        albums: number
        examples: Omit<GroupExample, 'shadows'>[]
      } = { groups: 0, albums: 0, examples: [] }
      for (const [releaseGroup, group] of groups) {
        if (group.owned.length && group.shadow.length) {
          shared.groups += 1
          shared.shadows += group.shadow.length
          if (shared.examples.length < exampleLimit)
            shared.examples.push({
              releaseGroup,
              owned: group.owned,
              shadows: group.shadow,
            })
        }
        if (group.owned.length > 1) {
          owned.groups += 1
          owned.albums += group.owned.length
          if (owned.examples.length < exampleLimit)
            owned.examples.push({ releaseGroup, owned: group.owned })
        }
      }
      return {
        exportName,
        elapsedMs: Math.round(elapsedMs),
        kinds: Object.fromEntries(
          [...kinds].map(([kind, totals]) => [
            kind,
            {
              ...totals,
              timings: {
                readMs: Math.round(totals.timings.readMs),
                resolveMs: Math.round(totals.timings.resolveMs),
                decideMs: Math.round(totals.timings.decideMs),
              },
            },
          ]),
        ),
        selections: {
          workingIds: sorted(selections.workingIds),
          evidenceOnly: sorted(selections.evidenceOnly),
        },
        conflicts: {
          ...unresolvedExamples,
          libraryNotCandidate: Object.fromEntries(libraryNotCandidate),
        },
        ownedAlbumsDecidedLate: {
          byService: Object.fromEntries(late.byService),
          spotifyAlbum: late.spotifyAlbum,
          anyService: late.anyService,
        },
        releaseGroups: { shadowAndOwned: shared, severalOwned: owned },
        coreSpotifyAlbums: core,
        writes,
        ...(options.heldMbid
          ? {
              heldMbid: Object.fromEntries(
                [...heldMbid].map(([kind, sources]) => [
                  kind,
                  Object.fromEntries(sources),
                ]),
              ),
            }
          : {}),
      }
    },
  }
}

export type MusicBrainzIdPassReport = ReturnType<
  ReturnType<typeof createMusicBrainzIdPassReport>['result']
>
