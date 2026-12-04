import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createMixWidgetPlayback,
  widgetCommandTimeout,
} from './mix-widget-playback'
import { mixWidgetUrl, type MixWidgetControls } from './mix-widget-sdk'

function setup(startPosition = 0, overrides: Partial<MixWidgetControls> = {}) {
  const commands: string[] = []
  const playing: boolean[] = []
  const positions: number[] = []
  let ended = 0
  let errors = 0
  const playback = createMixWidgetPlayback(startPosition, {
    onPlayingChange: (value) => playing.push(value),
    onPosition: (value) => positions.push(value),
    onEnded: () => {
      ended++
    },
    onError: () => {
      errors++
    },
  })
  const controls: MixWidgetControls = {
    play: () => {
      commands.push('play')
    },
    pause: () => {
      commands.push('pause')
    },
    seek: (value) => {
      commands.push(`seek ${value}`)
    },
    ...overrides,
  }
  return {
    playback,
    controls,
    commands,
    playing,
    positions,
    ended: () => ended,
    errors: () => errors,
  }
}

test('uses the provider embeds with encoded recording URLs', () => {
  const soundcloud =
    'https://soundcloud.com/station/episode?secret_token=fixture'
  const soundcloudEmbed = new URL(mixWidgetUrl('soundcloud', soundcloud))
  assert.equal(soundcloudEmbed.origin, 'https://w.soundcloud.com')
  assert.equal(soundcloudEmbed.searchParams.get('url'), soundcloud)
  assert.equal(soundcloudEmbed.searchParams.get('auto_play'), 'false')

  const mixcloud = 'https://www.mixcloud.com/station/episode/'
  const mixcloudEmbed = new URL(mixWidgetUrl('mixcloud', mixcloud))
  assert.equal(mixcloudEmbed.origin, 'https://www.mixcloud.com')
  assert.equal(mixcloudEmbed.searchParams.get('feed'), mixcloud)
  assert.equal(mixcloudEmbed.searchParams.get('hide_cover'), '1')
})

test('play requests before readiness honor the latest intent', () => {
  const { playback, controls, commands, playing } = setup()
  playback.setPlaying(true)
  playback.setPlaying(false)
  playback.events.ready(controls)
  assert.deepEqual(commands, [])

  playback.setPlaying(true)
  playback.setPlaying(false)
  playback.events.playing(true)
  playback.events.playing(false)
  assert.deepEqual(commands, ['play', 'pause'])
  assert.deepEqual(playing, [false])
  playback.dispose()
})

test('unconfirmed autoplay returns the app to paused and permits manual playback', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { playback, controls, commands, playing, errors } = setup()
  playback.events.ready(controls)
  playback.setPlaying(true)
  t.mock.timers.tick(widgetCommandTimeout)
  assert.deepEqual(commands, ['play'])
  assert.deepEqual(playing, [false])
  assert.equal(errors(), 0)

  playback.events.playing(true)
  playback.setPlaying(true)
  assert.deepEqual(playing, [false, true])
  assert.deepEqual(commands, ['play'])
  playback.dispose()
})

test('an explicit autoplay block resolves only a pending play request', () => {
  const { playback, controls, commands, playing, errors } = setup()
  playback.events.ready(controls)
  playback.events.autoplayBlocked()
  playback.setPlaying(true)
  playback.events.autoplayBlocked()
  playback.events.autoplayBlocked()
  assert.deepEqual(commands, ['play'])
  assert.deepEqual(playing, [false])
  assert.equal(errors(), 0)

  playback.events.playing(true)
  playback.setPlaying(false)
  playback.events.autoplayBlocked()
  assert.deepEqual(playing, [false, true])
  playback.events.playing(false)
  assert.deepEqual(commands, ['play', 'pause'])
  assert.deepEqual(playing, [false, true, false])
  playback.dispose()
})

test('tries to resume once and uses the actual position after a refused seek', async () => {
  const seekPositions: number[] = []
  const { playback, controls, positions } = setup(120, {
    seek: (seconds) => {
      seekPositions.push(seconds)
      return Promise.resolve(false)
    },
  })
  playback.events.ready(controls)
  playback.events.position(0)
  playback.events.playing(true)
  playback.events.position(0.1)
  await Promise.resolve()
  playback.events.position(1.2)
  playback.events.playing(false)
  playback.events.playing(true)
  playback.events.position(2.3)

  assert.deepEqual(seekPositions, [120])
  assert.deepEqual(positions, [1.2, 2.3])
  playback.dispose()
})

test('finishes once and ignores events after the occurrence stops', () => {
  const { playback, controls, positions, playing, ended, errors } = setup()
  playback.events.ready(controls)
  playback.events.playing(true)
  playback.events.position(300)
  playback.events.ended()
  playback.events.ended()
  playback.events.position(301)
  playback.events.error()
  playback.events.playing(false)
  assert.deepEqual(positions, [300])
  assert.deepEqual(playing, [true])
  assert.equal(ended(), 1)
  assert.equal(errors(), 0)
})
