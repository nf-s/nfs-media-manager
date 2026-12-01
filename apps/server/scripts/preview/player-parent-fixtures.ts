const artist = 'Kite Relay'

function release(id: string, title: string, inLibrary: boolean) {
  return {
    id: `pv-player-release-${id}`,
    spotifyId: `pvplayerrelease${id}`.padEnd(22, '0'),
    title,
    inLibrary,
  }
}

const saved = release('saved', 'Cloud Telegraph', true)
const outside = release('outside', 'Paper Signal', false)
const alternate = release('other', 'Paper Signal (Live)', false)

export const playerParentReleases = [saved, outside, alternate]

type PlayerParentTrack = {
  id: string
  spotifyId: string
  title: string
  artist: string
  albumName: string
  inLibrary: boolean
  candidates: ReturnType<typeof release>[]
  expected: ReturnType<typeof release> | null
  learnOnOpen?: true
}

export const playerParentTracks: PlayerParentTrack[] = [
  {
    id: 'pv-player-track-saved',
    spotifyId: 'pvplayertracksaved'.padEnd(22, '0'),
    title: 'Aerial Lines',
    artist,
    albumName: 'Cloud Telegraph (legacy title)',
    inLibrary: true,
    candidates: [saved],
    expected: saved,
  },
  {
    id: 'pv-player-track-outside',
    spotifyId: 'pvplayertrackoutside'.padEnd(22, '0'),
    title: 'Folded Signal',
    artist,
    albumName: 'Paper Signal (legacy title)',
    inLibrary: false,
    candidates: [outside],
    expected: outside,
  },
  {
    id: 'pv-player-track-ambiguous',
    spotifyId: 'pvplayertrackambiguous'.padEnd(22, '0'),
    title: 'Crossed Wires',
    artist,
    albumName: 'Conflicting release',
    inLibrary: true,
    candidates: [outside, alternate],
    expected: null,
  },
  {
    id: 'pv-player-track-lookup',
    spotifyId: 'pvplayertracklookup'.padEnd(22, '0'),
    title: 'Longwave Reply',
    artist,
    albumName: 'Cloud Telegraph (unmatched)',
    inLibrary: true,
    candidates: [saved],
    expected: saved,
    learnOnOpen: true,
  },
]
