import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  playerItemIdentity,
  playerMenuLibraryId,
  playerQueuedTrackToRead,
  type PlayerLibraryMembership,
} from './player-library-actions'
import type { PlaybackLibraryItem } from '@/utils/playback-library'

const recording = '0000000000000000000301'

/** The queued track T, playing Spotify recording R. */
const playing: PlaybackLibraryItem = {
  kind: 'track',
  title: 'Synthetic track',
  uri: `spotify:track:${recording}`,
  mediaItemId: 'queued-track',
  catalog: [{ mediaType: 'track', externalId: recording }],
}

/** Playback stored R as track U, outside the library; no library track has R. */
const membership: PlayerLibraryMembership = {
  data: {
    items: [
      {
        mediaType: 'track',
        externalId: recording,
        mediaItemId: null,
        ambiguous: false,
      },
    ],
  },
  observed: [
    {
      kind: 'track',
      spotifyId: recording,
      originatingTrackId: 'queued-track',
      title: 'Synthetic track',
      artists: [],
    },
  ],
  references: [
    {
      kind: 'track',
      spotifyId: recording,
      item: { id: 'played-track', inLibrary: false },
      album: null,
      artists: [],
    },
  ],
  unresolved: false,
}

test('D: Now Playing adds an outside track whose recording playback stored as another track', () => {
  assert.equal(playerQueuedTrackToRead(playing, membership), 'queued-track')
  const spotify = { spotifyItemId: 'played-track', spotifyTrackId: recording }
  // Until the queued track is read, nothing is offered to add.
  assert.deepEqual(playerItemIdentity(playing, membership), {
    spotify,
    mediaItemId: 'queued-track',
    add: null,
  })
  // Outside the library, Add to Library adds the queued track, and Spotify
  // playlists receive the stored track that has the recording as its own.
  assert.deepEqual(
    playerItemIdentity(playing, membership, {
      id: 'queued-track',
      inLibrary: false,
    }),
    {
      spotify,
      mediaItemId: 'queued-track',
      add: {
        mediaType: 'track',
        externalId: recording,
        catalogId: 'queued-track',
        title: 'Synthetic track',
      },
    },
  )
  // In the library, the queued track is the library item.
  assert.deepEqual(
    playerItemIdentity(playing, membership, {
      id: 'queued-track',
      inLibrary: true,
    }),
    { spotify, mediaItemId: 'queued-track', add: null },
  )
})

test('Now Playing offers no library playlist for an outside track until its details load', () => {
  // Before the read answers, the queued track is not offered as a library
  // item, so a library playlist cannot refuse it.
  assert.equal(
    playerMenuLibraryId({
      identity: playerItemIdentity(playing, membership),
      queuedPending: true,
    }),
    undefined,
  )
  // Read as outside the library: the menu adds it first, through `add`.
  const outside = playerItemIdentity(playing, membership, {
    id: 'queued-track',
    inLibrary: false,
  })
  assert.ok(outside.add)
  assert.equal(
    playerMenuLibraryId({ identity: outside, queuedPending: false }),
    undefined,
  )
  // Read as in the library, or once added: the queued track itself.
  assert.equal(
    playerMenuLibraryId({
      identity: playerItemIdentity(playing, membership, {
        id: 'queued-track',
        inLibrary: true,
      }),
      queuedPending: false,
    }),
    'queued-track',
  )
  assert.equal(
    playerMenuLibraryId({
      committedId: 'queued-track',
      identity: outside,
      queuedPending: false,
    }),
    'queued-track',
  )
})

test('Now Playing reads no queued track when playback stored the recording as that track', () => {
  const same: PlayerLibraryMembership = {
    ...membership,
    references: [
      {
        kind: 'track',
        spotifyId: recording,
        item: { id: 'queued-track', inLibrary: false },
        album: null,
        artists: [],
      },
    ],
  }
  assert.equal(playerQueuedTrackToRead(playing, same), undefined)
  assert.deepEqual(playerItemIdentity(playing, same).add, {
    mediaType: 'track',
    externalId: recording,
    catalogId: 'queued-track',
    title: 'Synthetic track',
  })
  // Before playback's record arrives, neither track is known.
  const unrecorded = { ...membership, references: [] }
  assert.equal(playerQueuedTrackToRead(playing, unrecorded), undefined)
  assert.deepEqual(playerItemIdentity(playing, unrecorded), {
    spotify: undefined,
    mediaItemId: 'queued-track',
    add: null,
  })
})
