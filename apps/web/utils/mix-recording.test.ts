import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mixRecording } from './mix-recording'

test('direct recordings are identified by the media URL path', () => {
  const mp3 = 'https://audio.example.test/archive/Mix.MP3?version=1'
  const hls = 'https://media.example.test/session/index.m3u8?version=2'
  assert.deepEqual(mixRecording({ type: 'rinse', audioUrl: mp3 }), {
    kind: 'mp3',
    url: mp3,
  })
  assert.deepEqual(mixRecording({ type: 'lotradio', audioUrl: hls }), {
    kind: 'hls',
    url: hls,
  })
})

test('NTS recordings can use provider track pages or a SoundCloud API track', () => {
  const soundcloud = 'https://soundcloud.com/example-station/example-mix'
  const soundcloudApi = 'https://api.soundcloud.com/tracks/12345'
  const mixcloud = 'https://www.mixcloud.com/example-station/example-mix/'
  assert.deepEqual(mixRecording({ type: 'nts', audioUrl: soundcloud }), {
    kind: 'soundcloud',
    url: soundcloud,
  })
  assert.deepEqual(mixRecording({ type: 'nts', audioUrl: soundcloudApi }), {
    kind: 'soundcloud',
    url: soundcloudApi,
  })
  assert.deepEqual(mixRecording({ type: 'nts', audioUrl: mixcloud }), {
    kind: 'mixcloud',
    url: mixcloud,
  })
})

test('Rinse YouTube recordings use the canonical watch URL', () => {
  const videoId = 'Abc_123-xyz'
  for (const audioUrl of [
    `https://www.youtube.com/watch?v=${videoId}&t=30`,
    `https://youtu.be/${videoId}?feature=shared`,
    `https://m.youtube.com/live/${videoId}/`,
    `https://youtube.com/embed/${videoId}`,
    `https://www.youtube-nocookie.com/embed/${videoId}`,
  ]) {
    assert.deepEqual(mixRecording({ type: 'rinse', audioUrl }), {
      kind: 'youtube',
      url: `https://www.youtube.com/watch?v=${videoId}`,
    })
    assert.equal(mixRecording({ type: 'nts', audioUrl }), null)
    assert.equal(mixRecording({ type: 'lotradio', audioUrl }), null)
  }
})

test('Rinse YouTube URLs must identify a video on an official host', () => {
  for (const audioUrl of [
    'https://youtube.com.example.test/watch?v=Abc_123-xyz',
    'https://www.youtube.com:444/watch?v=Abc_123-xyz',
    'https://www.youtube.com@media.example.test/watch?v=Abc_123-xyz',
    'https://www.youtube.com/watch?v=invalid',
    'https://www.youtube.com/live/Abc_123-xyz/extra',
    'https://www.youtube.com/playlist?list=Abc_123-xyz',
    'https://www.youtube.com/shorts/Abc_123-xyz',
    'https://www.youtube-nocookie.com/watch?v=Abc_123-xyz',
    'https://example.googlevideo.com/archive.m3u8',
  ]) {
    assert.equal(mixRecording({ type: 'rinse', audioUrl }), null, audioUrl)
  }
})

test('external-only or unsafe recording links are left to the existing links', () => {
  for (const audioUrl of [
    null,
    '/archive/mix.mp3',
    'javascript:alert(1)',
    'file:///archive/mix.mp3',
    'https://user@media.example.test/mix.mp3',
    'https://www.youtube.com/watch?v=abcdefghijk',
    'https://youtu.be/abcdefghijk',
    'https://example.googlevideo.com/archive.m3u8',
    'https://soundcloud.com.example.test/example/mix',
    'https://fake-mixcloud.com/example/mix',
    'https://api.soundcloud.com/users/12345',
    'https://soundcloud.com/example',
    'https://soundcloud.com/example/sets',
    'https://soundcloud.com/example/sets/example-set',
    'https://soundcloud.com:444/example/mix',
    'https://media.example.test/archive?name=mix.mp3',
  ]) {
    assert.equal(
      mixRecording({ type: 'nts', audioUrl }),
      null,
      audioUrl ?? undefined,
    )
  }
})
