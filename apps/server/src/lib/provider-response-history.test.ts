import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaPluginTestContext } from '@repo/media-plugin-sdk'
import {
  createProviderResponseRecorder,
  createProviderResponseReplay,
  pairedProviderResponseCapture,
  replayProviderResponses,
  responseFromRetryEvidence,
  type ProviderResponseCapture,
} from './provider-response-history'

const fixtureTime = '2026-01-01T00:00:00.000Z'
const fixtureUrl = 'https://archive.example.test/releases?page=1'
const retryEvidence: ProviderResponseCapture['response'] = {
  status: 200,
  receivedAt: fixtureTime,
  contentType: 'application/json',
  body: { state: 'captured', text: '{"data":[]}' },
}

function fixture() {
  const archive: ProviderResponseCapture[] = []
  const begin = createProviderResponseRecorder(
    async (response) => {
      archive.push(response)
    },
    ['fixture-api-secret'],
  )
  const record = begin('media')
  return {
    archive,
    async capture(
      body: ProviderResponseCapture['response']['body'],
      request: Parameters<MediaPluginTestContext['request']> = [fixtureUrl],
      native = false,
      status = 200,
      contentType = 'application/json',
    ) {
      await record(...request)?.(
        { status, receivedAt: fixtureTime, contentType, body },
        native ? 'native' : 'adapter',
      )
    },
  }
}

describe('provider response archive', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each<Parameters<MediaPluginTestContext['request']>>([
    ['https://accounts.example.test/api/token', { method: 'POST' }],
    ['https://archive.example.test/auth'],
    ['https://archive.example.test/api?method=track.scrobble'],
    [fixtureUrl, { method: 'POST' }],
    [fixtureUrl, { headers: { range: 'bytes=0-99' } }],
    [fixtureUrl, { headers: { 'if-none-match': '"fixture"' } }],
  ])(
    'leaves %s and its special request headers to the live gate',
    (...args) => {
      const begin = createProviderResponseRecorder(async () => {}, [])('media')
      expect(begin.prepareRetry(...args)).toBeUndefined()
    },
  )

  it.each<Partial<ProviderResponseCapture['response']>>([
    { status: 206 },
    { status: 226 },
    { receivedAt: null },
    { body: { state: 'local', reference: 'fixture', retainedBytes: 1 } },
    { body: { state: 'unavailable', reason: 'byte-limit' } },
    { body: { state: 'captured', text: '{}', redacted: true } },
    {
      body: {
        state: 'captured',
        text: '{}',
        retainedRepresentation: 'station-discovery',
      },
    },
    { body: { state: 'captured', text: '{' } },
    { body: { state: 'captured', text: '{"error":29}' } },
    { status: 204 },
  ])('rejects unusable saved retry evidence %#', (changes) => {
    expect(
      responseFromRetryEvidence('lastfm', { ...retryEvidence, ...changes }),
    ).toBeUndefined()
  })

  it('restores an empty saved response with its original status', async () => {
    const response = responseFromRetryEvidence('fixture', {
      ...retryEvidence,
      status: 204,
      body: { state: 'unavailable', reason: 'empty' },
    })
    expect(response?.status).toBe(204)
    expect(response?.body).toBeNull()
  })

  it('preserves trusted JSON bytes and keeps anchors distinct from generic archives', async () => {
    const archive: ProviderResponseCapture[] = []
    const hook = vi.fn(({ text }: { text: string }) => text)
    const begin = createProviderResponseRecorder(
      async (entry) => {
        archive.push(entry)
      },
      ['fixture-config-secret'],
      undefined,
      hook,
    )('media')
    const text =
      '{ "notes": "[url]https://example.test/page#credits[/url]", "nested": [{ "id": 900719925474099312345, "userId": 101 }, { "id": 2, "uploaderId": 42 }]}'
    const response = {
      status: 200,
      receivedAt: fixtureTime,
      contentType: 'application/json',
      body: { state: 'captured', text },
    } satisfies ProviderResponseCapture['response']
    await begin(fixtureUrl)?.(response, 'native')
    await begin(fixtureUrl)?.(response, 'legacy-native')
    await begin(fixtureUrl)?.(response, 'adapter')
    expect(hook).toHaveBeenCalledExactlyOnceWith({
      text,
      sensitiveValues: ['fixture-config-secret'],
    })
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      text,
      redacted: false,
    })
    for (const entry of archive.slice(1)) {
      expect(entry.response.body).toEqual({
        state: 'captured',
        text: '{"notes":"[url]https://example.test/page[/url]","nested":[{"id":900719925474099312345},{"id":2}]}',
        redacted: true,
      })
    }
    expect(archive[0]?.request.key).toBe(archive[1]?.request.key)
    expect(archive[0]?.request.key).not.toBe(archive[2]?.request.key)
  })

  it.each([
    ['{"nested":[{"x":1,"\\u0078":2}]}', '{"x":1}'],
    ['{"safe":1}', '{"nested":[{"accessToken":"opaque-fixture"}]}'],
    ['{"safe":1}', '{"nested":[{"uploaderUsername":"opaque-fixture"}]}'],
    ['{"safe":1}', '{"note":"Bearer abc"}'],
    ['{"safe":1}', '{"nested":[{"description":"fixture-config-secret"}]}'],
    ['{"safe":1}', '{"x":1,"x":2}'],
    ['{"safe":1}', '{"link":"https://example.test/page#token=opaque-fixture"}'],
    ['{"safe":1}', '{"truncated":'],
  ])(
    'fails closed for invalid or unsafe native JSON %#',
    async (text, approved) => {
      const archive: ProviderResponseCapture[] = []
      const begin = createProviderResponseRecorder(
        async (entry) => {
          archive.push(entry)
        },
        ['fixture-config-secret'],
        undefined,
        () => approved,
      )('media')
      await begin(fixtureUrl)?.(
        {
          status: 200,
          receivedAt: fixtureTime,
          contentType: 'application/json',
          body: { state: 'captured', text },
        },
        'native',
      )
      expect(archive[0]?.response.body).toEqual({
        state: 'unavailable',
        reason: 'policy',
      })
    },
  )

  it('requires an explicit native representation to select the registered policy', () => {
    const capture = {
      contentType: 'application/json',
      body: { state: 'captured', text: '{}' },
    }
    expect(
      pairedProviderResponseCapture({ providerResponseCapture: capture })
        ?.representation,
    ).toBe('legacy-native')
    expect(
      pairedProviderResponseCapture({
        providerResponseCapture: { ...capture, representation: 'native' },
      })?.representation,
    ).toBe('native')
    expect(
      pairedProviderResponseCapture({
        providerResponseCapture: { ...capture, representation: 'unexpected' },
      }),
    ).toBeUndefined()
  })

  it('keeps validated native boolean token capabilities byte-for-byte', async () => {
    const { capture, archive } = fixture()
    const text =
      '{ "canRefreshToken": true, "metadata": [{ "canRefreshToken": false }, { "canRefreshToken": true }] }'
    await capture(
      { state: 'captured', text, redacted: true },
      [fixtureUrl],
      true,
    )
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      text,
      redacted: true,
    })
  })

  it('does not treat non-boolean token fields or duplicate credential values as capabilities', async () => {
    const { capture, archive } = fixture()
    const text =
      '{"canRefreshToken":"opaque-fixture","canRefreshToken":true,"metadata":[{"canRefreshToken":{"value":1}},{"canRefreshToken":"true"},{"canRefreshToken":1},{"accessToken":true},{"accessToken":"secret-value"},{"canRefreshToken":false}]}'
    await capture({ state: 'captured', text }, [fixtureUrl], true)
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      text: '{"canRefreshToken":true,"metadata":[{},{},{},{},{},{"canRefreshToken":false}]}',
      redacted: true,
    })
  })

  it('retains conservative redaction for unstructured token fields', async () => {
    const { capture, archive } = fixture()
    await capture(
      { state: 'captured', text: 'canRefreshToken=true' },
      [fixtureUrl],
      true,
      200,
      'text/plain',
    )
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      text: 'canRefreshToken=[REDACTED]',
      redacted: true,
    })
  })

  it('records full paginated evidence and maps previously ignored fields offline', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('Network disabled')
    })
    vi.stubGlobal('fetch', fetch)
    const { capture, archive } = fixture()
    const longNote = 'x'.repeat(70_000)
    const rawPage = JSON.stringify(
      { items: [{ name: 'Fixture', newMetric: 47, longNote }] },
      null,
      2,
    )
    await capture({ state: 'captured', text: rawPage }, [
      fixtureUrl + '&apikey=fixture-api-secret',
    ])
    const nextPage = 'https://archive.example.test/releases?page=2'
    await capture(
      { state: 'captured', text: '{"items":[{"name":"Later","newMetric":9}]}' },
      [nextPage],
    )
    expect(archive[0]?.request.url).toBe(
      'https://archive.example.test/releases',
    )
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      redacted: false,
      text: rawPage,
    })
    const newMapping = await replayProviderResponses(
      archive,
      async (request) => {
        const pages = await Promise.all([
          request(fixtureUrl + '&apikey=offline-placeholder').then((reply) =>
            reply.json(),
          ),
          request(nextPage).then((reply) => reply.json()),
        ])
        return pages.flatMap((page) =>
          page.items.map((row: { newMetric: number }) => row.newMetric),
        )
      },
    )
    expect(newMapping).toEqual([47, 9])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('omits auth/account traffic and removes uploaders, adders, private collage names, paths and credentials', async () => {
    const { capture, archive } = fixture()
    await capture(
      { state: 'captured', text: '{"access_token":"never-store"}' },
      ['https://accounts.spotify.com/api/token', { method: 'POST' }],
    )
    await capture({ state: 'captured', text: '{"account":true}' }, [
      'https://api.example.test/users/current',
    ])
    await capture({
      state: 'captured',
      text: JSON.stringify({
        uploader: { name: 'fixture-uploader' },
        added_by: { id: 'fixture-adder' },
        filepath: '/home/example/library/album',
        note: '/Volumes/example/library',
        collages: [
          {
            name: 'fixture-personal-collage',
            private: true,
            url: 'https://provider.example.test/media/2',
          },
        ],
        authEcho: 'fixture-api-secret',
        api_key: 'fixture-api-secret',
        unknown: { safe: 'kept' },
      }),
    })
    expect(archive).toHaveLength(1)
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      redacted: true,
      text: JSON.stringify({
        note: '[REDACTED]',
        collages: [
          { private: true, url: 'https://provider.example.test/media/2' },
        ],
        authEcho: '[REDACTED]',
        unknown: { safe: 'kept' },
      }),
    })
  })

  it('preserves public collection labels and only removes explicitly private labels', async () => {
    const { capture, archive } = fixture()
    await capture(
      {
        state: 'captured',
        text: JSON.stringify({
          collages: [
            {
              id: 1,
              name: 'Public catalogue collection',
              collageName: 'Community name',
            },
            {
              id: 2,
              name: 'fixture-personal-name',
              visibility: 'private',
              unknown: 7,
            },
          ],
          personalCollections: [
            { id: 3, title: 'fixture-personal-title', score: 42 },
          ],
        }),
      },
      [fixtureUrl],
      true,
    )
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      text: JSON.stringify({
        collages: [
          {
            id: 1,
            name: 'Public catalogue collection',
            collageName: 'Community name',
          },
          { id: 2, visibility: 'private', unknown: 7 },
        ],
        personalCollections: [{ id: 3, score: 42 }],
      }),
      redacted: true,
    })
  })

  it('preserves integer and decimal lexemes next to a removed credential', async () => {
    const { capture, archive } = fixture()
    await capture({
      state: 'captured',
      text: '{"access_token":"fixture-hidden","future":{"identifier":900719925474099312345,"precision":1.111100000000000111}}',
    })
    expect(archive[0]?.response.body).toEqual({
      state: 'captured',
      text: '{"future":{"identifier":900719925474099312345,"precision":1.111100000000000111}}',
      redacted: true,
    })
  })

  it('archives markup only after an explicit parser-aware filter succeeds', async () => {
    const raw =
      '<form><input name="token" value="fixture-token"></form><p>Fixture</p>'
    const archive: ProviderResponseCapture[] = []
    const output = '<p>Fixture</p>'
    const filter = vi.fn(() => ({ contentType: 'text/html', text: output }))
    const recorder = createProviderResponseRecorder(
      async (entry) => {
        archive.push(entry)
      },
      ['fixture-token'],
      filter,
    )
    await recorder('media')(fixtureUrl)?.({
      status: 200,
      contentType: 'text/html',
      receivedAt: fixtureTime,
      body: { state: 'captured', text: raw },
    })
    expect(filter).toHaveBeenCalledWith({
      contentType: 'text/html',
      text: raw,
      sensitiveValues: ['fixture-token'],
    })
    const response = await replayProviderResponses(archive, (request) =>
      request(fixtureUrl),
    )
    await expect(response.text()).resolves.toBe(output)
    const { capture, archive: unknownOrigin } = fixture()
    await capture(
      { state: 'captured', text: raw },
      [fixtureUrl],
      false,
      200,
      'text/html',
    )
    expect(unknownOrigin[0]?.response.body).toEqual({
      state: 'unavailable',
      reason: 'unsupported-format',
    })
  })

  it('rejects changed request identity and unused or discontinuous evidence', async () => {
    const { capture, archive } = fixture()
    await capture({ state: 'captured', text: '{}' })
    const replay = createProviderResponseReplay(archive)
    await expect(replay.request(fixtureUrl.replace('1', '2'))).rejects.toThrow(
      'differs',
    )
    expect(() => replay.assertComplete()).toThrow('differs')
    await expect(
      replayProviderResponses(archive, async () => 'ignored'),
    ).rejects.toThrow('complete')
    const [entry] = archive
    if (!entry) throw new Error('Missing fixture')
    expect(() =>
      createProviderResponseReplay([{ ...entry, ordinal: 2 }]),
    ).toThrow('incomplete')
  })

  it('requires an explicit offline projector for paired native evidence', async () => {
    const { capture, archive } = fixture()
    await capture(
      { state: 'captured', text: '{"worker":{"native":true}}' },
      [fixtureUrl],
      true,
    )
    await expect(
      createProviderResponseReplay(archive).request(fixtureUrl),
    ).rejects.toThrow('offline projector')
    const response = await replayProviderResponses(
      archive,
      (request) => request(fixtureUrl),
      {
        async projectNativeResponse(entry) {
          expect(entry.response.body).toMatchObject({
            state: 'captured',
            text: '{"worker":{"native":true}}',
          })
          return Response.json({ projected: true })
        },
      },
    )
    await expect(response.json()).resolves.toEqual({ projected: true })
  })
})

describe('account sync response archive', () => {
  function accountFixture(onCaptureLimit?: () => Promise<void>) {
    const archive: ProviderResponseCapture[] = []
    const record = createProviderResponseRecorder(
      async (response) => {
        archive.push(response)
      },
      ['fixture-api-secret'],
      undefined,
      undefined,
      undefined,
      { accountData: true, onCaptureLimit },
    )('task')
    return {
      archive,
      async capture(
        text: string,
        request: Parameters<MediaPluginTestContext['request']>,
      ) {
        await record(...request)?.({
          status: 200,
          receivedAt: fixtureTime,
          contentType: 'application/json',
          body: { state: 'captured', text },
        })
      },
    }
  }

  it('still leaves out token exchanges, sign-in paths and Last.fm sign-in and scrobble writes', async () => {
    const { capture, archive } = accountFixture()
    const tokenResponse = JSON.stringify({
      access_token: 'fixture-access-secret',
      refresh_token: 'fixture-refresh-secret',
    })
    for (const request of [
      ['https://accounts.spotify.com/api/token', { method: 'POST' }],
      ['https://oauth2.googleapis.com/token', { method: 'POST' }],
      ['https://www.googleapis.com/oauth2/v4/token', { method: 'POST' }],
      ['https://api.example.test/v1/authorize'],
      ['https://api.example.test/login'],
      ['https://api.example.test/sessions/current'],
      [
        'https://ws.audioscrobbler.com/2.0/?method=auth.getSession&token=fixture-token',
      ],
      [
        'https://ws.audioscrobbler.com/2.0/?method=track.scrobble',
        { method: 'POST' },
      ],
      [
        'https://ws.audioscrobbler.com/2.0/?method=track.updateNowPlaying',
        { method: 'POST' },
      ],
    ] satisfies Parameters<MediaPluginTestContext['request']>[])
      await capture(tokenResponse, request)
    expect(archive).toEqual([])
  })

  it("keeps the account's own data whole and removes credentials from it", async () => {
    const { capture, archive } = accountFixture()
    const page = {
      '@attr': { user: 'Fixture-Listener', page: '1' },
      username: 'Fixture-Listener',
      owner: { id: 'fixture-owner', display_name: 'Fixture Owner' },
      ownerId: 'fixture-owner',
      uploader: 'Fixture Channel',
      userId: 'fixture-user',
      added_by: { id: 'fixture-adder' },
      nextPageToken: 'CAUQAA',
      description: 'Echoes fixture-api-secret and fixture-bearer-secret.',
      access_token: 'fixture-access-secret',
      refresh_token: 'fixture-refresh-secret',
      session_key: 'fixture-session-secret',
      password: 'fixture-password',
      email: 'listener@example.test',
    }
    await capture(JSON.stringify(page), [
      'https://api.spotify.com/v1/me/shows?limit=50&offset=0',
      { headers: { authorization: 'Bearer fixture-bearer-secret' } },
    ])
    await capture(JSON.stringify(page), [
      'https://ws.audioscrobbler.com/2.0/?method=user.getRecentTracks&user=Fixture-Listener&api_key=fixture-api-secret&page=1',
      { headers: { authorization: 'Bearer fixture-bearer-secret' } },
    ])
    await capture(JSON.stringify(page), [
      'https://www.googleapis.com/youtube/v3/subscriptions?mine=true&part=snippet',
      { headers: { authorization: 'Bearer fixture-bearer-secret' } },
    ])
    expect(archive.map(({ request }) => request.url)).toEqual([
      'https://api.spotify.com/v1/me/shows',
      'https://ws.audioscrobbler.com/2.0/',
      'https://www.googleapis.com/youtube/v3/subscriptions',
    ])
    for (const { response } of archive) {
      expect(response.body.state).toBe('captured')
      const text = response.body.state === 'captured' ? response.body.text : ''
      expect(JSON.parse(text)).toEqual({
        '@attr': { user: 'Fixture-Listener', page: '1' },
        username: 'Fixture-Listener',
        owner: { id: 'fixture-owner', display_name: 'Fixture Owner' },
        ownerId: 'fixture-owner',
        uploader: 'Fixture Channel',
        userId: 'fixture-user',
        added_by: { id: 'fixture-adder' },
        nextPageToken: 'CAUQAA',
        description: 'Echoes [REDACTED] and [REDACTED].',
      })
      for (const secret of [
        'fixture-api-secret',
        'fixture-bearer-secret',
        'fixture-access-secret',
        'fixture-refresh-secret',
        'fixture-session-secret',
        'fixture-password',
        'listener@example.test',
      ])
        expect(text).not.toContain(secret)
    }
  })

  it('leaves account paths out unless the job opts in', async () => {
    const { capture, archive } = fixture()
    await capture({ state: 'captured', text: '{"items":[]}' }, [
      'https://api.spotify.com/v1/me/shows?limit=50',
    ])
    await capture({ state: 'captured', text: '{"recenttracks":{}}' }, [
      'https://ws.audioscrobbler.com/2.0/?method=user.getRecentTracks&user=Fixture-Listener',
    ])
    expect(archive).toEqual([])
  })

  it('reports once when the job passes its byte cap and lists later responses without content', async () => {
    const onCaptureLimit = vi.fn(async () => undefined)
    const { capture, archive } = accountFixture(onCaptureLimit)
    // Seven 9 MB pages fit within 64 MB; the eighth and ninth do not.
    const large = JSON.stringify({
      track: Array.from({ length: 9 * 1024 }, (_, index) => ({
        name: `Fixture track ${index}`,
        text: 'word '.repeat(200),
      })),
    })
    for (let page = 1; page <= 9; page += 1)
      await capture(large, [
        `https://ws.audioscrobbler.com/2.0/?method=user.getRecentTracks&page=${page}`,
      ])
    expect(archive.map(({ response }) => response.body.state)).toEqual([
      ...Array<string>(7).fill('captured'),
      'unavailable',
      'unavailable',
    ])
    expect(archive.at(-1)?.response.body).toEqual({
      state: 'unavailable',
      reason: 'capture-limit',
    })
    expect(onCaptureLimit).toHaveBeenCalledOnce()
  })
})
