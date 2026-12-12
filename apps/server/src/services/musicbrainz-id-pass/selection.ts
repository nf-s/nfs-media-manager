import {
  type MusicBrainzIdPassBasis,
  type MusicBrainzIdPassCandidate,
  type MusicBrainzIdPassDecision,
  type MusicBrainzIdPassItem,
  type MusicBrainzIdPassMatch,
  type MusicBrainzIdPassResolution,
  type MusicBrainzIdPassSelection,
  type MusicBrainzIdPassStep,
  type MusicBrainzIdPassUnresolved,
} from '@repo/schemas/musicbrainz-id-pass'
import {
  decideMusicBrainzIdPassHeldMbid,
  type MusicBrainzIdPassHeldMbidContext,
  type MusicBrainzIdPassHeldMbidOutcome,
} from './held-mbid'

type Candidate = MusicBrainzIdPassCandidate

/** What a step sees: the item, how it was identified, and every candidate of one service and kind. */
type StepContext = {
  item: MusicBrainzIdPassItem
  identity: MusicBrainzIdPassMatch
  matches: readonly MusicBrainzIdPassMatch[]
  /** Every candidate of this service and kind, before any step narrowed them. */
  all: readonly Candidate[]
  /** Candidate values the library's own held values stand for. */
  libraryHeld: ReadonlySet<string>
  /** True when the item holds a value of origin `library` for this service and kind. */
  libraryHolds: boolean
}

/**
 * A step returns the candidates it keeps, or `conflict` when the library's own
 * value is not among them and nothing may be written.
 */
type SelectionStep = {
  step: MusicBrainzIdPassStep
  narrow: (
    pool: readonly Candidate[],
    context: StepContext,
  ) => readonly Candidate[] | 'conflict'
}

/** Keeps the candidates that pass, or all of them when none does. */
function prefer(
  pool: readonly Candidate[],
  test: (candidate: Candidate) => boolean,
) {
  const kept = pool.filter(test)
  return kept.length > 0 ? kept : pool
}

/**
 * Prefers releases that pass `test`. Group-level candidates are neutral: they
 * stay, but they do not count as a release that passed.
 */
function preferReleases(
  pool: readonly Candidate[],
  test: (release: NonNullable<Candidate['release']>) => boolean,
) {
  if (!pool.some((candidate) => candidate.release && test(candidate.release))) {
    return pool
  }
  return pool.filter(
    (candidate) => candidate.release === null || test(candidate.release),
  )
}

function codePointCompare(a: string, b: string) {
  const left = Array.from(a)
  const right = Array.from(b)
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference =
      (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0)
    if (difference !== 0) return difference
  }
  return left.length - right.length
}

/**
 * Earliest release first (undated and group-level last), then a worldwide
 * release, then the lowest release row ID, then the lowest value.
 */
function originalOrder(a: Candidate, b: Candidate) {
  const date = (candidate: Candidate) => candidate.release?.firstDate ?? null
  const [left, right] = [date(a), date(b)]
  if (left !== right) {
    if (left === null) return 1
    if (right === null) return -1
    return codePointCompare(left, right)
  }
  const worldwide = (candidate: Candidate) =>
    candidate.release?.countries.includes('XW') ? 0 : 1
  const place = worldwide(a) - worldwide(b)
  if (place !== 0) return place
  const row = (candidate: Candidate) =>
    candidate.release?.rowId ?? Number.MAX_SAFE_INTEGER
  const rows = row(a) - row(b)
  if (rows !== 0) return rows
  return (
    codePointCompare(a.value, b.value) ||
    codePointCompare(a.source.mbid, b.source.mbid)
  )
}

/** Keeps the values with the highest count. */
function mostCounted(
  pool: readonly Candidate[],
  counts: ReadonlyMap<string, number>,
) {
  const most = Math.max(
    ...pool.map((candidate) => counts.get(candidate.value) ?? 0),
  )
  return pool.filter((candidate) => (counts.get(candidate.value) ?? 0) === most)
}

/**
 * The one release the item is tied to: a release MBID it holds that matched,
 * or a barcode it holds that matches exactly one release of the group.
 */
function tiedRelease({ matches, identity }: StepContext) {
  const tied = new Set<string>()
  const barcodes = new Map<string, Set<string>>()
  for (const match of matches) {
    if (
      match.input === null ||
      match.entityType !== 'release' ||
      match.target.mbid !== identity.target.mbid
    ) {
      continue
    }
    if (
      match.input.service === 'musicbrainz' &&
      match.input.kind === 'release'
    ) {
      tied.add(match.mbid)
    } else if (
      match.input.service === 'barcode' &&
      match.input.kind === 'barcode'
    ) {
      const releases = barcodes.get(match.input.value) ?? new Set<string>()
      releases.add(match.mbid)
      barcodes.set(match.input.value, releases)
    }
  }
  for (const releases of barcodes.values()) {
    if (releases.size === 1) for (const release of releases) tied.add(release)
  }
  return tied.size === 1 ? [...tied][0] : undefined
}

const steps = {
  only: { step: 'only', narrow: (pool) => pool },
  library: {
    step: 'library',
    narrow: (pool, { libraryHolds, libraryHeld }) => {
      if (!libraryHolds) return pool
      const held = pool.filter((candidate) => libraryHeld.has(candidate.value))
      return held.length > 0 ? held : 'conflict'
    },
  },
  release: {
    step: 'release',
    narrow: (pool, context) => {
      const release = tiedRelease(context)
      return release === undefined
        ? pool
        : pool.filter((candidate) => candidate.release?.mbid === release)
    },
  },
  edition: {
    step: 'edition',
    narrow: (pool, { item }) => {
      if (item.trackCount === null) return pool
      const counted = prefer(
        pool,
        (candidate) => candidate.release?.trackCount === item.trackCount,
      )
      const shared = (candidate: Candidate) =>
        candidate.release?.sharedTrackIdentities ?? 0
      const most = Math.max(...counted.map(shared))
      return most > 0
        ? counted.filter((candidate) => shared(candidate) === most)
        : counted
    },
  },
  official: {
    step: 'official',
    narrow: (pool) => {
      const current = prefer(pool, (candidate) => !candidate.ended)
      const official = preferReleases(
        current,
        (release) => release.status === 'Official',
      )
      return preferReleases(official, (release) =>
        release.formats.includes('Digital Media'),
      )
    },
  },
  current: {
    step: 'official',
    narrow: (pool) => prefer(pool, (candidate) => !candidate.ended),
  },
  mostLinked: {
    step: 'most-linked',
    narrow: (pool, { all }) => {
      const sources = new Map<string, Set<string>>()
      for (const candidate of all) {
        if (candidate.ended) continue
        const pointing = sources.get(candidate.value) ?? new Set<string>()
        pointing.add(candidate.source.mbid)
        sources.set(candidate.value, pointing)
      }
      return mostCounted(
        pool,
        new Map([...sources].map(([value, set]) => [value, set.size])),
      )
    },
  },
  mostRelationships: {
    step: 'most-linked',
    narrow: (pool, { all }) => {
      const counts = new Map<string, number>()
      for (const candidate of all) {
        if (candidate.ended) continue
        counts.set(candidate.value, (counts.get(candidate.value) ?? 0) + 1)
      }
      return mostCounted(pool, counts)
    },
  },
  original: {
    step: 'original',
    narrow: (pool) => {
      const [first] = [...pool].sort(originalOrder)
      return first
        ? pool.filter((candidate) => candidate.value === first.value)
        : pool
    },
  },
} satisfies Record<string, SelectionStep>

/**
 * The owner's selection order. Each step only narrows; the first step that
 * leaves one value decides, and a step that would leave none is skipped. Edit
 * these lists to reorder or replace a step.
 */
export const musicBrainzIdPassSelectionOrder = {
  /** Albums choose between the release group's IDs and each of its releases'. */
  album: [
    steps.only,
    steps.library,
    steps.release,
    steps.edition,
    steps.official,
    steps.mostLinked,
    steps.original,
  ],
  /** Artists and recordings have no releases; `original` is the lowest value. */
  entity: [
    steps.only,
    steps.library,
    steps.current,
    steps.mostRelationships,
    steps.original,
  ],
} satisfies Record<string, readonly SelectionStep[]>

function distinctValues(candidates: readonly Candidate[]) {
  return [...new Set(candidates.map((candidate) => candidate.value))]
}

function runOrder(
  order: readonly SelectionStep[],
  context: StepContext,
): { pool: readonly Candidate[]; step: MusicBrainzIdPassStep } | 'conflict' {
  let pool = context.all
  for (const { step, narrow } of order) {
    const narrowed = narrow(pool, context)
    if (narrowed === 'conflict') return narrowed
    if (narrowed.length === 0) continue
    pool = narrowed
    if (distinctValues(pool).length === 1) return { pool, step }
  }
  throw new Error(
    'The selection order must end with a step that leaves one value',
  )
}

/** Pairs kept as evidence only: a release group has many editions. */
function evidenceOnly(service: string, kind: string) {
  return (
    (service === 'barcode' && kind === 'barcode') ||
    (service === 'musicbrainz' && kind === 'release')
  )
}

/**
 * Candidate values that held values stand for: the value itself and, for the
 * item's own MusicBrainz ID, the current MBID a held (redirected) MBID matched.
 */
function heldEquivalents(
  held: readonly string[],
  service: string,
  kind: string,
  matches: readonly MusicBrainzIdPassMatch[],
  identity: MusicBrainzIdPassMatch,
) {
  const values = new Set(held)
  for (const match of matches) {
    if (
      service === 'musicbrainz' &&
      match.input?.service === service &&
      match.input.kind === kind &&
      held.includes(match.input.value) &&
      match.entityType === kind &&
      match.target.mbid === identity.target.mbid
    ) {
      values.add(match.mbid)
    }
  }
  return values
}

/** Every candidate of one service and kind. */
type Pair = { service: string; kind: string; all: Candidate[] }

function withoutTarget(
  candidate: MusicBrainzIdPassResolution['candidates'][number],
): Candidate {
  return {
    service: candidate.service,
    kind: candidate.kind,
    value: candidate.value,
    source: candidate.source,
    linkType: candidate.linkType,
    ended: candidate.ended,
    release: candidate.release,
  }
}

function select(
  item: MusicBrainzIdPassItem,
  identity: MusicBrainzIdPassMatch,
  matches: readonly MusicBrainzIdPassMatch[],
  { service, kind, all }: Pair,
): MusicBrainzIdPassSelection {
  const holding = item.identities.filter(
    (held) => held.service === service && held.kind === kind,
  )
  const heldValues = [...new Set(holding.map((held) => held.value))]
  const library = holding
    .filter((held) => held.origin === 'library')
    .map((held) => held.value)
  const pass = holding
    .filter((held) => held.origin === 'pass')
    .map((held) => held.value)
  const libraryHeld = heldEquivalents(library, service, kind, matches, identity)
  const candidateValues = distinctValues(all).sort(codePointCompare)
  const result = runOrder(
    item.kind === 'album'
      ? musicBrainzIdPassSelectionOrder.album
      : musicBrainzIdPassSelectionOrder.entity,
    {
      item,
      identity,
      matches,
      all,
      libraryHeld,
      libraryHolds: library.length > 0,
    },
  )
  const base = { service, kind, candidateValues, heldValues }
  if (
    result === 'conflict' ||
    (library.length > 0 &&
      !result.pool.some((candidate) => libraryHeld.has(candidate.value)))
  ) {
    return {
      ...base,
      state: 'conflict',
      value: null,
      decidedBy: 'library',
      candidate: null,
    }
  }
  const [candidate] = [...result.pool].sort(originalOrder)
  if (!candidate) throw new Error('A selection step left no candidate')
  const passHeld = heldEquivalents(pass, service, kind, matches, identity)
  return {
    ...base,
    state:
      library.length > 0
        ? 'confirmed'
        : pass.length === 0
          ? 'new'
          : passHeld.has(candidate.value)
            ? 'kept'
            : 'replaced',
    value: candidate.value,
    decidedBy: result.step,
    candidate,
  }
}

type Identification =
  | { basis: MusicBrainzIdPassBasis; identity: MusicBrainzIdPassMatch }
  | { unresolved: MusicBrainzIdPassUnresolved }

const inputKey = (input: NonNullable<MusicBrainzIdPassMatch['input']>) =>
  `${input.service}\u0000${input.kind}\u0000${input.value}`

/** The identification rules: IDs first, then an exact, unique artist-and-title match. */
function identify(
  item: MusicBrainzIdPassItem,
  matches: readonly MusicBrainzIdPassMatch[],
  options: { nameFallback: boolean },
): Identification {
  const byId = matches.filter((match) => match.input !== null)
  const [first] = byId
  if (first) {
    const targets = new Set(byId.map((match) => match.target.mbid))
    if (targets.size === 1) return { basis: 'id', identity: first }
    const byInput = new Map<string, Set<string>>()
    for (const match of byId) {
      if (!match.input) continue
      const key = inputKey(match.input)
      byInput.set(
        key,
        (byInput.get(key) ?? new Set<string>()).add(match.target.mbid),
      )
    }
    return {
      unresolved: [...byInput.values()].some((reached) => reached.size > 1)
        ? 'ambiguous-id'
        : 'ids-disagree',
    }
  }
  const byName = matches.filter((match) => match.input === null)
  if (item.kind === 'artist') {
    return { unresolved: byName.length > 0 ? 'name-not-accepted' : 'no-match' }
  }
  const exact = byName.filter((match) => match.method === 'name')
  const targets = new Set(exact.map((match) => match.target.mbid))
  const [named] = exact
  if (!named) return { unresolved: 'no-match' }
  if (targets.size > 1) return { unresolved: 'ambiguous-name' }
  if (item.identities.length === 0) return { basis: 'name', identity: named }
  return options.nameFallback
    ? { basis: 'name-fallback', identity: named }
    : { unresolved: 'name-not-accepted' }
}

/** A decision, with the held-MBID rule's outcome when that rule ran. */
export type MusicBrainzIdPassDecided = MusicBrainzIdPassDecision & {
  review?: {
    title: string | null
    artist: string | null
    targets: MusicBrainzIdPassMatch['target'][]
  }
  heldMbid?: MusicBrainzIdPassHeldMbidOutcome
}

/**
 * Whether a run writes a decision: every decision of a run without the
 * held-MBID rule; with it, only those of items the rule identified, so such a
 * run leaves every other item as it is.
 */
export function persistsMusicBrainzIdPassDecision(
  decision: MusicBrainzIdPassDecided,
  heldMbid: boolean,
) {
  return !heldMbid || decision.heldMbid?.outcome === 'identified'
}

/**
 * The identification rules, then the held-MBID rule for an item left
 * `ambiguous-id` or `ids-disagree` when its context is given.
 */
function identifyWithHeld(
  item: MusicBrainzIdPassItem,
  matches: readonly MusicBrainzIdPassMatch[],
  options: {
    nameFallback: boolean
    heldMbid?: MusicBrainzIdPassHeldMbidContext
  },
): { found: Identification; heldMbid?: MusicBrainzIdPassHeldMbidOutcome } {
  const found = identify(item, matches, options)
  if (!('unresolved' in found) || !options.heldMbid) return { found }
  const heldMbid = decideMusicBrainzIdPassHeldMbid(
    item,
    matches,
    found.unresolved,
    options.heldMbid,
  )
  if (!heldMbid) return { found }
  return heldMbid.outcome === 'identified'
    ? { found: { basis: 'id', identity: heldMbid.identity }, heldMbid }
    : { found, heldMbid }
}

/**
 * Turns one item and its resolution into what the pass decides: how the item
 * is identified, the candidates of that entity as evidence, and one selection
 * per service and kind, in service and kind order. With `heldMbid`, an item
 * left ambiguous may be identified by a MusicBrainz ID it holds directly
 * (`decideMusicBrainzIdPassHeldMbid`); the decision then carries the outcome.
 */
export function decideMusicBrainzIdPass(
  item: MusicBrainzIdPassItem,
  resolution: MusicBrainzIdPassResolution,
  options: {
    nameFallback: boolean
    heldMbid?: MusicBrainzIdPassHeldMbidContext
  },
): MusicBrainzIdPassDecided {
  const decision = { kind: item.kind, id: item.id, inLibrary: item.inLibrary }
  const { found, heldMbid } = identifyWithHeld(
    item,
    resolution.matches,
    options,
  )
  const held = heldMbid ? { heldMbid } : {}
  if ('unresolved' in found) {
    return {
      ...decision,
      basis: null,
      identity: null,
      unresolved: found.unresolved,
      review: {
        title: item.title,
        artist: item.artist,
        targets: [
          ...new Map(
            resolution.matches.map(({ target }) => [target.mbid, target]),
          ).values(),
        ].slice(0, 20),
      },
      evidence: [],
      selections: [],
      ...held,
    }
  }
  const evidence = resolution.candidates
    .filter((candidate) => candidate.target === found.identity.target.mbid)
    .map(withoutTarget)
  const pairs = new Map<string, Pair>()
  for (const candidate of evidence) {
    const { service, kind } = candidate
    if (evidenceOnly(service, kind)) continue
    const key = `${service}\u0000${kind}`
    const pair = pairs.get(key)
    if (pair) pair.all.push(candidate)
    else pairs.set(key, { service, kind, all: [candidate] })
  }
  const selections = [...pairs.values()]
    .map((pair) => select(item, found.identity, resolution.matches, pair))
    .sort(
      (a, b) =>
        codePointCompare(a.service, b.service) ||
        codePointCompare(a.kind, b.kind),
    )
  return {
    ...decision,
    basis: found.basis,
    identity: found.identity,
    unresolved: null,
    evidence,
    selections,
    ...held,
  }
}
