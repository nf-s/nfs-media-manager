import { Buffer } from 'node:buffer'
import { is, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AI_AUDIO_MAX_BYTES,
  AiSearchPlanSchema,
  type AiMixInterpretedPlan,
  type AiSearchPlan,
  type AiSubscriptionInterpretedPlan,
} from '@repo/schemas/ai-search'

const mocks = vi.hoisted(() => ({
  text: vi.fn(),
  transcribe: vi.fn(),
  available: vi.fn(),
  sync: vi.fn(),
  plugins: vi.fn(),
  database: vi.fn(),
}))
vi.mock('@/lib/workers-ai', () => ({
  runAiText: mocks.text,
  runAiTranscription: mocks.transcribe,
  aiAvailable: mocks.available,
}))
vi.mock('@/services/lastfm-scrobbles', () => ({
  getLastfmSyncStatus: mocks.sync,
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: mocks.plugins,
}))
vi.mock('@/lib/db', () => ({ db: { execute: mocks.database } }))

import {
  aiSearchPrompt,
  aiSearchStatus,
  aiMixSearchPrompt,
  aiSubscriptionSearchPrompt,
  interpretAiSearch,
  parseAiInterpretation,
  parseAiMixInterpretation,
  parseAiSubscriptionInterpretation,
  transcribeAiAudio,
  validateAiMixPlan,
  validateAiPlan,
  validateAiSubscriptionPlan,
} from '../ai-search'
import { matchSourceName } from '../subscription-source-names'

const now = new Date('2026-11-13T08:00:00Z')
function plan(overrides: Partial<AiSearchPlan> = {}): AiSearchPlan {
  return {
    q: '',
    filters: [],
    ranges: [],
    sortBy: 'dateAdded',
    direction: 'desc',
    limitResults: null,
    listening: null,
    listeningSort: null,
    tagLevels: null,
    ...overrides,
  }
}
function interpretation(search: AiSearchPlan | null = plan()) {
  return {
    plan: search,
    explanation: 'Search the selected library.',
    assumptions: [],
  }
}
function completion(value: unknown, finishReason = 'stop') {
  return {
    choices: [
      {
        message: { content: JSON.stringify(value) },
        finish_reason: finishReason,
      },
    ],
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.available.mockReturnValue(true)
  mocks.sync.mockResolvedValue({
    state: 'complete',
    lastCompletedAt: '2026-11-13T00:00:00Z',
  })
})

describe('AI search interpretation', () => {
  it('validates playlist types and ranges without sending directory data', async () => {
    const input = {
      mediaType: 'playlist',
      text: 'series with at least ten members',
    } satisfies Parameters<typeof interpretAiSearch>[0]
    const plan = {
      q: '',
      filters: [{ field: 'type', value: 'series', mode: 'required' }],
      columnRanges: { count: { min: 10 } },
      sortBy: 'count',
      direction: 'desc',
    }
    const response = {
      plan,
      explanation: 'Series with at least ten members',
      assumptions: [],
    }
    mocks.text.mockResolvedValueOnce(completion(response))
    expect(await interpretAiSearch(input, now)).toEqual({
      ...response,
      warnings: [],
    })
    expect(mocks.database).not.toHaveBeenCalled()
    expect(mocks.plugins).not.toHaveBeenCalled()
    mocks.text.mockResolvedValueOnce(
      completion({
        ...response,
        plan: { ...plan, filters: [{ field: 'type', value: 'other' }] },
      }),
    )
    await expect(interpretAiSearch(input, now)).rejects.toThrow()
  })
  it('interprets provider absence only in the track comparison workspace', async () => {
    const expected = plan({
      filters: [{ field: 'matchProvider', value: 'Spotify', mode: 'exclude' }],
      sortBy: 'title',
      direction: 'asc',
      limitResults: 20,
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      {
        mediaType: 'track',
        context: 'matches',
        text: 'First twenty track entries without their own Spotify match',
      },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(aiSearchPrompt('track', now, 'matches')).toContain(
      'No recording matches',
    )
    expect(aiSearchPrompt('track', now)).not.toContain('matchProvider')
    expect(() => validateAiPlan(expected, 'track')).toThrow()
    expect(mocks.database).not.toHaveBeenCalled()
  })

  it('names the exact values of the fixed-value filter fields', () => {
    expect(aiSearchPrompt('album', now)).toContain(
      'edition ["Edition of another album","Not an edition"]',
    )
    expect(aiSearchPrompt('track', now)).toContain('hasTrackTags ["Yes","No"]')
    expect(aiSearchPrompt('track', now, 'matches')).toContain(
      'hasTrackTags ["Yes","No"]',
    )
    // TAGP-16: the tag presence fields of each library.
    const track = aiSearchPrompt('track', now)
    for (const key of ['hasTags', 'hasAlbumTags', 'hasArtistTags'])
      expect(track).toContain(`${key} ["Yes","No"]`)
    const album = aiSearchPrompt('album', now)
    for (const key of ['hasTags', 'hasAlbumTags', 'hasArtistTags'])
      expect(album).toContain(`${key} ["Yes","No"]`)
    expect(album).not.toContain('hasTrackTags')
    const film = aiSearchPrompt('film', now)
    expect(film).toContain(
      'These filter fields take only these exact values: hasTags ["Yes","No"].',
    )
    expect(film).not.toContain('hasAlbumTags')
  })

  it('applies Spotify playability alongside provider evidence in Tracks Matches only', async () => {
    const expected: AiSearchPlan = {
      ...plan({
        filters: [
          { field: 'matchProvider', value: 'Last.fm', mode: 'required' },
        ],
        sortBy: 'title',
        direction: 'asc',
      }),
      playability: 'unavailable',
    }
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const text = 'Tracks with Last.fm evidence and no playable Spotify version'
    const result = await interpretAiSearch(
      { mediaType: 'track', context: 'matches', text },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(aiSearchPrompt('track', now, 'matches')).toContain('"playability"')
    expect(aiSearchPrompt('track', now)).not.toContain('"playability"')
    await expect(
      interpretAiSearch({ mediaType: 'track', text }, now),
    ).rejects.toThrow('unsupported search')
    mocks.text.mockResolvedValue(
      completion({
        ...interpretation(),
        plan: { ...expected, playability: 'unknown' },
      }),
    )
    await expect(
      interpretAiSearch({ mediaType: 'track', context: 'matches', text }, now),
    ).rejects.toThrow('unsupported search')
    expect(mocks.database).not.toHaveBeenCalled()
  })

  it('keeps recent and earlier listening as separate ANDed periods', async () => {
    const expected = plan({
      listening: {
        match: 'all',
        rules: [
          {
            period: { kind: 'dates', from: '2021-11-13', to: '2026-11-13' },
            max: 10,
          },
          { period: { kind: 'dates', to: '2021-11-12' }, min: 100 },
        ],
      },
    })
    mocks.text.mockResolvedValue(
      completion({
        ...interpretation(expected),
        assumptions: [
          'Not much means at most 10 track scrobbles; a lot means at least 100.',
        ],
      }),
    )
    const response = await interpretAiSearch(
      {
        mediaType: 'album',
        text: 'Albums I used to play a lot but barely played in the last five years',
      },
      now,
    )
    expect(response.plan).toEqual(expected)
    expect(response.assumptions).toHaveLength(1)
    expect(response.warnings).toContainEqual(
      expect.stringContaining('track scrobbles'),
    )
    expect(mocks.sync).toHaveBeenCalledOnce()
  })

  it('combines required rock tags, RYM threshold and little all-time listening', async () => {
    const expected = plan({
      filters: [{ field: 'genre', value: 'Rock', mode: 'required' }],
      ranges: [{ field: 'ratingRymValue', min: 3.5, includeMissing: false }],
      listening: {
        match: 'all',
        rules: [{ period: { kind: 'all' }, min: 1, max: 10 }],
      },
      sortBy: 'ratingRymValue',
    })
    mocks.text.mockResolvedValue({ response: interpretation(expected) })
    const result = await interpretAiSearch(
      {
        mediaType: 'album',
        text: 'Rock albums I have only listened to a little with a high Rate Your Music score',
      },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(result.warnings).toContainEqual(
      expect.stringContaining('stored metadata'),
    )
  })

  it('sends only static field definitions and the submitted text to the model', async () => {
    mocks.plugins.mockResolvedValue([
      { manifest: { name: 'synthetic-unshared-plugin' } },
    ])
    mocks.database.mockResolvedValue([{ title: 'Synthetic Unshared Album' }])
    mocks.text.mockResolvedValue(completion(interpretation()))
    await interpretAiSearch(
      { mediaType: 'album', text: '  Show albums  ' },
      now,
    )
    expect(mocks.text).toHaveBeenCalledExactlyOnceWith([
      {
        role: 'system',
        content: expect.stringContaining('Today is 2026-11-13'),
      },
      { role: 'user', content: 'Show albums' },
    ])
    const sent = JSON.stringify(mocks.text.mock.calls)
    expect(sent).not.toContain('synthetic-unshared-plugin')
    expect(sent).not.toContain('Synthetic Unshared Album')
    expect(mocks.plugins).not.toHaveBeenCalled()
    expect(mocks.database).not.toHaveBeenCalled()
    expect(mocks.sync).not.toHaveBeenCalled()
  })

  it('returns clarification without querying history when no plan is supported', async () => {
    mocks.text.mockResolvedValue({
      response: JSON.stringify({
        plan: null,
        explanation: 'Choose a supported rating source.',
        assumptions: [],
      }),
    })
    expect(
      await interpretAiSearch(
        { mediaType: 'album', text: 'Find albums using an unavailable score' },
        now,
      ),
    ).toEqual({
      plan: null,
      explanation: 'Choose a supported rating source.',
      assumptions: [],
      warnings: [],
    })
    expect(mocks.sync).not.toHaveBeenCalled()
  })

  it('does not apply a listening plan without a completed history sync', async () => {
    mocks.sync.mockResolvedValue({ state: 'running', lastCompletedAt: null })
    mocks.text.mockResolvedValue(
      completion(
        interpretation(
          plan({
            listening: {
              match: 'all',
              rules: [{ period: { kind: 'all' }, max: 0 }],
            },
          }),
        ),
      ),
    )
    const result = await interpretAiSearch(
      { mediaType: 'album', text: 'Unplayed albums' },
      now,
    )
    expect(result.plan).toBeNull()
    expect(result.explanation).toContain('Complete the Last.fm history sync')
    expect(result.warnings).toContainEqual(
      expect.stringContaining('missing data'),
    )
  })

  it('warns when a previous completed history is stale', async () => {
    mocks.sync.mockResolvedValue({
      state: 'failed',
      lastCompletedAt: '2026-10-01T00:00:00Z',
    })
    const expected = plan({
      sortBy: 'listeningScrobbles',
      listeningSort: { kind: 'rolling', amount: 2, unit: 'years' },
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      { mediaType: 'album', text: 'Most played over two years' },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(result.warnings).toContainEqual(
      expect.stringContaining('out of date'),
    )
  })

  it('requires completed history when sorting only by the last listen', async () => {
    mocks.sync.mockResolvedValue({ state: 'running', lastCompletedAt: null })
    mocks.text.mockResolvedValue(
      completion(interpretation(plan({ sortBy: 'lastListenedAt' }))),
    )
    const result = await interpretAiSearch(
      { mediaType: 'album', text: 'Most recently played albums' },
      now,
    )
    expect(result.plan).toBeNull()
    expect(mocks.sync).toHaveBeenCalledOnce()
    expect(result.warnings).toContainEqual(
      expect.stringContaining('missing data'),
    )
  })

  it('warns about stale history when sorting only by the last listen', async () => {
    mocks.sync.mockResolvedValue({
      state: 'complete',
      lastCompletedAt: '2026-10-01T00:00:00Z',
    })
    const expected = plan({ sortBy: 'lastListenedAt' })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      { mediaType: 'album', text: 'Most recently played albums' },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(result.warnings).toContainEqual(
      expect.stringContaining('out of date'),
    )
  })

  it('reports unavailable AI without invoking inference', () => {
    mocks.available.mockReturnValue(false)
    expect(aiSearchStatus()).toEqual({
      available: false,
      reason: 'Cloudflare AI is not configured.',
    })
    expect(mocks.text).not.toHaveBeenCalled()
  })

  it.each([
    { choices: [] },
    { response: '{unfinished' },
    { response: '```json\n{}\n```' },
    { response: { ...interpretation(), sql: 'select 1' } },
    completion(interpretation(), 'length'),
    completion(interpretation(), 'tool_calls'),
    { choices: [{ message: { content: null } }] },
    { response: { ...interpretation(), plan: { ...plan(), sql: 'select 1' } } },
    {
      response: {
        ...interpretation(),
        plan: {
          ...plan(),
          ranges: [{ field: 'ratingRymValue', min: 4, max: 3 }],
        },
      },
    },
  ])('rejects malformed, truncated and injected model responses', (output) => {
    expect(() => parseAiInterpretation(output)).toThrow('unsupported search')
  })

  it.each([
    plan({ sortBy: 'unknownMetric' }),
    plan({ sortBy: 'scrobbles' }),
    plan({ sortBy: 'scrobblesLast1y' }),
    plan({ sortBy: 'scrobblesLast5y' }),
    plan({ filters: [{ field: 'ratingRymValue', value: 'high' }] }),
    plan({
      filters: [
        { field: 'genre', value: 'Rock' },
        { field: 'genre', value: ' rock ', mode: 'exclude' },
      ],
    }),
    plan({
      ranges: [{ field: 'ratingRymValue', min: 6, includeMissing: false }],
    }),
    plan({
      ranges: [{ field: 'ratingRymVotes', min: -1, includeMissing: false }],
    }),
    plan({ ranges: [{ field: 'scrobbles', max: 10, includeMissing: false }] }),
    plan({
      ranges: [{ field: 'releaseDate', max: 1e20, includeMissing: false }],
    }),
    plan({
      ranges: [
        { field: 'ratingRymVotes', min: 1, includeMissing: false },
        { field: 'ratingRymVotes', max: 10, includeMissing: false },
      ],
    }),
    plan({ sortBy: 'listeningScrobbles' }),
    plan({ listeningSort: { kind: 'all' } }),
    plan({ listening: { match: 'all', rules: [] } }),
  ])(
    'rejects unsupported or inconsistent plans before reading data',
    (search) => {
      expect(() => validateAiPlan(search, 'album')).toThrow(
        'unsupported search',
      )
      expect(mocks.sync).not.toHaveBeenCalled()
    },
  )

  it('rejects album ratings and listening in film plans', () => {
    expect(() =>
      validateAiPlan(plan({ sortBy: 'ratingRymValue' }), 'film'),
    ).toThrow('unsupported search')
    expect(() =>
      validateAiPlan(
        plan({
          sortBy: 'releaseDate',
          listening: {
            match: 'all',
            rules: [{ period: { kind: 'all' }, max: 10 }],
          },
        }),
        'film',
      ),
    ).toThrow('unsupported search')
  })

  it('enforces the ten-point personal rating scale including its endpoint', () => {
    const personalRating = (maximum: number) =>
      plan({
        sortBy: 'ratingImdbPersonal',
        ranges: [
          {
            field: 'ratingImdbPersonal',
            min: 8,
            max: maximum,
            includeMissing: false,
          },
        ],
      })
    expect(() => validateAiPlan(personalRating(10), 'film')).not.toThrow()
    expect(() => validateAiPlan(personalRating(11), 'film')).toThrow(
      'unsupported search',
    )
  })

  it('rejects invalid listening ranges at the model boundary', () => {
    expect(
      AiSearchPlanSchema.safeParse(
        plan({
          listening: {
            match: 'all',
            rules: [
              {
                period: { kind: 'dates', from: '2026-11-13', to: '2021-11-13' },
                min: 20,
                max: 10,
              },
            ],
          },
        }),
      ).success,
    ).toBe(false)
  })
})

describe('AI track search', () => {
  it('states the track sort default, period listening rules and no caps in the prompt', () => {
    const prompt = aiSearchPrompt('track', now)
    expect(prompt).toContain('read-only track library search')
    expect(prompt).toContain('Use dateAdded desc by default')
    expect(prompt).toContain(
      'A scrobble count within a period MUST use listening rules',
    )
    expect(prompt).toContain('sortBy:"listeningScrobbles"')
    expect(prompt).toContain('Track results cannot be capped')
    expect(prompt).toContain('"key":"albumLink"')
    expect(prompt).not.toContain('ratingRymValue')
  })

  it('describes tag locations and accepts them only on Tracks and Albums', () => {
    expect(aiSearchPrompt('track', now)).toContain(
      `["track"] for tags on the track itself ('tagged house on the track itself')`,
    )
    expect(aiSearchPrompt('album', now)).toContain(
      `["artist"] for albums by artists tagged with it`,
    )
    expect(aiSearchPrompt('film', now)).toContain('tagLevels is always null')
    const located = plan({
      filters: [{ field: 'genre', value: 'house', mode: 'required' }],
      tagLevels: ['track'],
    })
    expect(() => validateAiPlan(located, 'track')).not.toThrow()
    expect(() =>
      validateAiPlan({ ...located, tagLevels: ['artist'] }, 'album'),
    ).not.toThrow()
    expect(() => validateAiPlan(located, 'film')).toThrow()
    expect(() => validateAiPlan(located, 'artist')).toThrow()
    expect(() => validateAiPlan(located, 'track', 'matches')).toThrow()
    // Only the location values of the URL parameter are accepted.
    expect(() =>
      parseAiInterpretation({
        response: {
          plan: { ...located, tagLevels: ['everywhere'] },
          explanation: 'Tracks tagged house on the track.',
          assumptions: [],
        },
      }),
    ).toThrow()
  })

  it('accepts track filters and sorts by linked track scrobbles after a completed sync', async () => {
    const expected = plan({
      filters: [{ field: 'playlist', value: 'Road trip', mode: 'required' }],
      ranges: [{ field: 'scrobbles', min: 1, max: 10, includeMissing: false }],
      sortBy: 'scrobbles',
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      {
        mediaType: 'track',
        text: 'Road trip tracks I have only played a little, most played first',
      },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(result.warnings).toContainEqual(
      expect.stringContaining('linked to library tracks'),
    )
    expect(mocks.sync).toHaveBeenCalledOnce()
    expect(mocks.text.mock.calls[0]?.[0]?.[0]?.content).toContain(
      'read-only track library search',
    )
  })

  it('does not read listening history for a track plan without listening fields', async () => {
    const expected = plan({
      filters: [{ field: 'albumLink', value: 'Not in library' }],
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      { mediaType: 'track', text: 'Tracks whose album is not in the library' },
      now,
    )
    expect(result).toMatchObject({ plan: expected, warnings: [] })
    expect(mocks.sync).not.toHaveBeenCalled()
  })

  it('applies track listening rules and a period sort after a completed sync', async () => {
    const expected = plan({
      listening: {
        match: 'all',
        rules: [
          { period: { kind: 'rolling', amount: 1, unit: 'years' }, max: 0 },
          { period: { kind: 'all' }, min: 100 },
        ],
      },
      sortBy: 'listeningScrobbles',
      listeningSort: { kind: 'rolling', amount: 5, unit: 'years' },
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      {
        mediaType: 'track',
        text: 'Tracks I played a lot but not in the last year, most played in the last five years first',
      },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(result.warnings).toEqual([
      expect.stringContaining('linked to library tracks'),
    ])
    expect(mocks.sync).toHaveBeenCalledOnce()
  })

  it('keeps listening rules and the period sort out of Tracks Matches', () => {
    const prompt = aiSearchPrompt('track', now, 'matches')
    expect(prompt).toContain(
      'Track plans MUST have listening:null and listeningSort:null',
    )
    for (const search of [
      plan({
        sortBy: 'title',
        listening: {
          match: 'all',
          rules: [{ period: { kind: 'all' }, max: 0 }],
        },
      }),
      plan({ sortBy: 'listeningScrobbles', listeningSort: { kind: 'all' } }),
    ])
      expect(() => validateAiPlan(search, 'track', 'matches')).toThrow(
        'unsupported search',
      )
  })

  it('does not apply a track scrobble plan without a completed history sync', async () => {
    mocks.sync.mockResolvedValue({ state: 'running', lastCompletedAt: null })
    mocks.text.mockResolvedValue(
      completion(
        interpretation(
          plan({
            ranges: [{ field: 'scrobbles', max: 0, includeMissing: false }],
          }),
        ),
      ),
    )
    const result = await interpretAiSearch(
      { mediaType: 'track', text: 'Tracks I have never played' },
      now,
    )
    expect(result.plan).toBeNull()
    expect(result.explanation).toContain('Complete the Last.fm history sync')
  })

  it.each([
    plan({ listening: { match: 'all', rules: [] } }),
    plan({ listeningSort: { kind: 'all' } }),
    plan({ sortBy: 'listeningScrobbles' }),
    plan({ limitResults: 10 }),
    plan({ sortBy: 'scrobblesLast1y' }),
    plan({ sortBy: 'ratingRymValue' }),
    plan({ filters: [{ field: 'country', value: 'Japan' }] }),
    plan({
      ranges: [{ field: 'scrobblesLast5y', min: 1, includeMissing: false }],
    }),
  ])(
    'rejects incomplete listening plans, caps and unsupported fields on tracks',
    (search) => {
      expect(() => validateAiPlan(search, 'track')).toThrow(
        'unsupported search',
      )
    },
  )
})

describe('AI artist search', () => {
  it('describes the artist fields and distinguishes library counts from listening', () => {
    const prompt = aiSearchPrompt('artist', now)
    expect(prompt).toContain('read-only artist library search')
    expect(prompt).toContain('Use name asc by default')
    expect(prompt).toContain('"key":"playlist"')
    expect(prompt).toContain('"key":"albumCount"')
    expect(prompt).toContain("never plays or an artist's complete discography")
    expect(prompt).toContain('scrape freshness are not artist search fields')
    expect(prompt).toContain(
      'personal listening MUST use listening rules, never the scrobbles range or sort',
    )
    expect(prompt).toContain('sortBy:"listeningScrobbles"')
    expect(prompt).not.toContain('ratingRymValue')
  })

  it('applies playlist, tag and library count constraints without loading library data', async () => {
    const expected = plan({
      filters: [
        { field: 'playlist', value: 'Example favorites', mode: 'required' },
        { field: 'genre', value: 'Rock', mode: 'required' },
        { field: 'type', value: 'Person', mode: 'exclude' },
      ],
      ranges: [{ field: 'albumCount', min: 2, includeMissing: false }],
      sortBy: 'trackCount',
      limitResults: 25,
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      {
        mediaType: 'artist',
        text: 'The 25 rock groups in Example favorites with at least two albums, most tracks first',
      },
      now,
    )
    expect(result).toMatchObject({ plan: expected, warnings: [] })
    expect(mocks.text).toHaveBeenCalledExactlyOnceWith([
      {
        role: 'system',
        content: expect.stringContaining('read-only artist library search'),
      },
      {
        role: 'user',
        content:
          'The 25 rock groups in Example favorites with at least two albums, most tracks first',
      },
    ])
    expect(mocks.sync).not.toHaveBeenCalled()
    expect(mocks.database).not.toHaveBeenCalled()
    expect(mocks.plugins).not.toHaveBeenCalled()
  })

  it('applies artist listening rules and a period sort after a completed sync', async () => {
    const expected = plan({
      listening: {
        match: 'any',
        rules: [
          { period: { kind: 'rolling', amount: 6, unit: 'months' }, min: 50 },
          {
            period: { kind: 'dates', from: '2020-01-01', to: '2020-12-31' },
            min: 200,
          },
        ],
      },
      sortBy: 'listeningScrobbles',
      direction: 'desc',
      listeningSort: { kind: 'rolling', amount: 6, unit: 'months' },
      limitResults: 20,
    })
    mocks.text.mockResolvedValue(completion(interpretation(expected)))
    const result = await interpretAiSearch(
      {
        mediaType: 'artist',
        text: 'The 20 artists I played most in the last six months',
      },
      now,
    )
    expect(result.plan).toEqual(expected)
    expect(result.warnings).toEqual([
      expect.stringContaining('credited to the artist'),
    ])
    expect(mocks.sync).toHaveBeenCalledOnce()
  })

  it('does not apply an artist listening plan without a completed history sync', async () => {
    mocks.sync.mockResolvedValue({ state: 'running', lastCompletedAt: null })
    mocks.text.mockResolvedValue(
      completion(
        interpretation(
          plan({
            sortBy: 'name',
            direction: 'asc',
            listening: {
              match: 'all',
              rules: [{ period: { kind: 'all' }, max: 0 }],
            },
          }),
        ),
      ),
    )
    const result = await interpretAiSearch(
      { mediaType: 'artist', text: 'Artists I have never played' },
      now,
    )
    expect(result.plan).toBeNull()
    expect(result.explanation).toContain('Complete the Last.fm history sync')
  })

  it.each([
    { listening: { match: 'all', rules: [] } },
    { listeningSort: { kind: 'all' } },
    { sortBy: 'listeningScrobbles' },
    { sortBy: 'scrobbles' },
    { ranges: [{ field: 'scrobbles', max: 0, includeMissing: false }] },
    { sortBy: 'ratingRymValue' },
    { filters: [{ field: 'album', value: 'Example album' }] },
    { ranges: [{ field: 'lastScrapedAt', max: 1000, includeMissing: false }] },
    { ranges: [{ field: 'trackCount', min: -1, includeMissing: false }] },
  ])(
    'rejects unsupported artist conditions without applying a partial plan',
    (overrides) => {
      const search = AiSearchPlanSchema.parse({
        ...plan({ sortBy: 'name', direction: 'asc' }),
        ...overrides,
      })
      expect(() => validateAiPlan(search, 'artist')).toThrow(
        'unsupported search',
      )
    },
  )
})

const channelId = (letter: string) => `UC${letter.repeat(22)}`
const channelRows = [
  {
    id: channelId('a'),
    type: 'youtube',
    title: 'Synthetic Science',
    handle: '@synthsci',
  },
  {
    id: channelId('b'),
    type: 'youtube',
    title: 'Synthetic Science Shorts',
    handle: null,
  },
  {
    id: channelId('c'),
    type: 'youtube',
    title: 'Example Cooking',
    handle: '@examplekitchen',
  },
  {
    id: channelId('d'),
    type: 'youtube',
    title: 'Woodwork Example',
    handle: '@woodwork',
  },
]

const showId = (letter: string) => `Show${letter.repeat(18)}`
const sourceRows = [
  ...channelRows,
  { id: showId('a'), type: 'spotify', title: 'Orbit Talk', handle: null },
  {
    id: showId('b'),
    type: 'spotify',
    title: 'Example Cooking Hour',
    handle: null,
  },
]
function subscriptionPlan(
  overrides: Partial<AiSubscriptionInterpretedPlan> = {},
): AiSubscriptionInterpretedPlan {
  return {
    q: '',
    fields: 'all',
    sourceNames: [],
    types: [],
    publishedFrom: null,
    publishedTo: null,
    durationMinSec: null,
    durationMaxSec: null,
    sortBy: 'publishedAt',
    direction: 'desc',
    ...overrides,
  }
}
function subscriptionInterpretation(search: AiSubscriptionInterpretedPlan) {
  return { ...interpretation(null), plan: search }
}

const dialect = new PgDialect()
/** The parameters of each source-name read, to see which library it asked for. */
function sourceReadParams() {
  return mocks.database.mock.calls.map(([query]) =>
    is(query, SQL) ? dialect.sqlToQuery(query).params : null,
  )
}

describe('AI Subscriptions search', () => {
  beforeEach(() => {
    mocks.database.mockResolvedValue({ rows: sourceRows })
  })

  it('resolves channel and podcast names on the server and returns their ids and types', async () => {
    mocks.text.mockResolvedValue(
      completion(
        subscriptionInterpretation(
          subscriptionPlan({
            q: 'docking',
            sourceNames: ['orbit talk', '@WOODWORK'],
            types: ['spotify', 'youtube'],
            durationMinSec: 1201,
            publishedFrom: '2026-10-01',
            sortBy: 'relevance',
          }),
        ),
      ),
    )
    const result = await interpretAiSearch(
      {
        mediaType: 'subscription',
        text: 'Long docking episodes from Orbit Talk and @woodwork since October',
      },
      now,
    )
    expect(result).toEqual({
      plan: {
        q: 'docking',
        fields: 'all',
        sources: [
          { id: showId('a'), type: 'spotify', title: 'Orbit Talk' },
          { id: channelId('d'), type: 'youtube', title: 'Woodwork Example' },
        ],
        types: ['spotify', 'youtube'],
        publishedFrom: '2026-10-01',
        publishedTo: null,
        durationMinSec: 1201,
        durationMaxSec: null,
        sortBy: 'relevance',
        direction: 'desc',
      },
      explanation: 'Search the selected library.',
      assumptions: [],
      warnings: [],
    })
    expect(mocks.database).toHaveBeenCalledOnce()
    // Only YouTube channels and podcasts are read, never station shows.
    expect(sourceReadParams()).toEqual([['youtube', 'spotify']])
  })

  it('never sends stored channel or podcast names to the model', async () => {
    mocks.text.mockResolvedValue(
      completion(
        subscriptionInterpretation(
          subscriptionPlan({ sourceNames: ['orbit talk'] }),
        ),
      ),
    )
    await interpretAiSearch(
      { mediaType: 'subscription', text: 'Episodes from orbit talk' },
      now,
    )
    const sent = JSON.stringify(mocks.text.mock.calls)
    expect(sent).toContain('episodes of saved Spotify podcasts')
    expect(sent).toContain('durationMaxSec:239')
    for (const source of sourceRows) {
      expect(sent).not.toContain(source.title)
      expect(sent).not.toContain(source.id)
    }
  })

  it('does not read sources when the request names none', async () => {
    mocks.text.mockResolvedValue(
      completion(
        subscriptionInterpretation(subscriptionPlan({ types: ['spotify'] })),
      ),
    )
    const result = await interpretAiSearch(
      { mediaType: 'subscription', text: 'Podcast episodes' },
      now,
    )
    expect(result.plan).toMatchObject({ sources: [], types: ['spotify'] })
    expect(mocks.database).not.toHaveBeenCalled()
  })

  it('returns ambiguous and missing names as warnings without a partial filter', async () => {
    mocks.text.mockResolvedValue(
      completion(
        subscriptionInterpretation(
          subscriptionPlan({ sourceNames: ['cooking', 'Unknown Show'] }),
        ),
      ),
    )
    const result = await interpretAiSearch(
      { mediaType: 'subscription', text: 'Cooking and Unknown Show' },
      now,
    )
    expect(result).toEqual({
      plan: null,
      explanation: expect.stringContaining('subscribed channel or podcast'),
      assumptions: [],
      warnings: [
        '"cooking" matches several subscribed channels and podcasts: Example Cooking, Example Cooking Hour.',
        'No subscribed channel or podcast matches "Unknown Show".',
      ],
    })
  })

  it.each([
    subscriptionPlan({ sortBy: 'relevance' }),
    subscriptionPlan({ q: 'bread', sortBy: 'relevance', direction: 'asc' }),
    subscriptionPlan({ fields: 'title' }),
    subscriptionPlan({
      publishedFrom: '2026-10-31',
      publishedTo: '2026-10-01',
    }),
    subscriptionPlan({ durationMinSec: 600, durationMaxSec: 300 }),
    subscriptionPlan({ types: ['spotify', 'spotify'] }),
  ])('rejects Subscriptions plans the page cannot apply', (search) => {
    expect(() => validateAiSubscriptionPlan(search)).toThrow(
      'unsupported search',
    )
  })

  it.each([
    { ...subscriptionPlan(), channelNames: [] },
    { ...subscriptionPlan(), duration: 'long' },
    { ...subscriptionPlan(), sortBy: 'scrobbles' },
    { ...subscriptionPlan(), types: ['film'] },
    { ...subscriptionPlan(), durationMaxSec: 1.5 },
    { ...subscriptionPlan(), filters: [] },
  ])(
    'rejects unsupported Subscriptions fields at the model boundary',
    (search) => {
      expect(() =>
        parseAiSubscriptionInterpretation(
          completion({ ...interpretation(), plan: search }),
        ),
      ).toThrow('unsupported search')
    },
  )

  it('accepts likes, comments, titles and channels as sorts', () => {
    for (const sortBy of [
      'likeCount',
      'commentCount',
      'title',
      'source',
    ] as const)
      expect(() =>
        validateAiSubscriptionPlan(subscriptionPlan({ sortBy })),
      ).not.toThrow()
  })

  it('matches exact titles and handles before unique substrings', () => {
    expect(matchSourceName('synthetic science', channelRows)).toEqual({
      status: 'matched',
      source: channelRows[0],
    })
    expect(matchSourceName('@SynthSci', channelRows)).toEqual({
      status: 'matched',
      source: channelRows[0],
    })
    expect(matchSourceName('kitchen', channelRows)).toEqual({
      status: 'matched',
      source: channelRows[2],
    })
    expect(matchSourceName('shorts', channelRows)).toEqual({
      status: 'matched',
      source: channelRows[1],
    })
    expect(matchSourceName('example', channelRows).status).toBe('ambiguous')
    expect(matchSourceName('@', channelRows).status).toBe('missing')
    expect(matchSourceName('missing', channelRows).status).toBe('missing')
  })
})

const mixShowRows = [
  {
    id: 'nts.warehouse-hours',
    type: 'nts',
    title: 'Warehouse Hours',
    handle: 'warehouse-hours',
  },
  {
    id: 'rinse.warehouse-weekly',
    type: 'rinse',
    title: 'Warehouse Weekly',
    handle: null,
  },
  {
    id: 'lotradio.dawn-chorus',
    type: 'lotradio',
    title: 'Dawn Chorus',
    handle: null,
  },
]
function mixPlan(
  overrides: Partial<AiMixInterpretedPlan> = {},
): AiMixInterpretedPlan {
  return {
    q: '',
    fields: 'all',
    sourceNames: [],
    stations: [],
    filters: [],
    publishedFrom: null,
    publishedTo: null,
    durationMinSec: null,
    durationMaxSec: null,
    sortBy: 'publishedAt',
    direction: 'desc',
    ...overrides,
  }
}
function mixInterpretation(search: AiMixInterpretedPlan) {
  return { ...interpretation(null), plan: search }
}

describe('AI Mixes search', () => {
  beforeEach(() => {
    mocks.database.mockResolvedValue({ rows: mixShowRows })
  })

  it('resolves show names against station shows only and keeps stations, artists and tags', async () => {
    mocks.text.mockResolvedValue(
      completion(
        mixInterpretation(
          mixPlan({
            q: 'dub',
            sourceNames: ['dawn chorus'],
            stations: ['lotradio', 'nts'],
            filters: [
              { field: 'artist', value: 'Synthetic DJ', mode: 'required' },
              { field: 'genre', value: 'house', mode: 'any' },
            ],
            durationMinSec: 3601,
            publishedFrom: '2026-10-01',
            sortBy: 'relevance',
          }),
        ),
      ),
    )
    const result = await interpretAiSearch(
      {
        mediaType: 'mix',
        text: 'Long dub sets by Synthetic DJ on Dawn Chorus since October',
      },
      now,
    )
    expect(result).toEqual({
      plan: {
        q: 'dub',
        fields: 'all',
        sources: [
          {
            id: 'lotradio.dawn-chorus',
            type: 'lotradio',
            title: 'Dawn Chorus',
          },
        ],
        stations: ['lotradio', 'nts'],
        filters: [
          { field: 'artist', value: 'Synthetic DJ', mode: 'required' },
          { field: 'genre', value: 'house', mode: 'any' },
        ],
        publishedFrom: '2026-10-01',
        publishedTo: null,
        durationMinSec: 3601,
        durationMaxSec: null,
        sortBy: 'relevance',
        direction: 'desc',
      },
      explanation: 'Search the selected library.',
      assumptions: [],
      warnings: [],
    })
    expect(sourceReadParams()).toEqual([['rinse', 'nts', 'lotradio']])
  })

  it('describes stations, artists and tags without stored show names', async () => {
    mocks.text.mockResolvedValue(
      completion(
        mixInterpretation(mixPlan({ sourceNames: ['warehouse hours'] })),
      ),
    )
    await interpretAiSearch(
      { mediaType: 'mix', text: 'mixes from warehouse hours' },
      now,
    )
    const sent = JSON.stringify(mocks.text.mock.calls)
    for (const text of [
      'radio mixes',
      'Rinse FM',
      'NTS',
      'The Lot Radio',
      '\\"lotradio\\"',
      'field \\"artist\\"',
      'field \\"genre\\"',
      'durationMinSec:3601',
    ])
      expect(sent).toContain(text)
    for (const show of mixShowRows) {
      expect(sent).not.toContain(show.title)
      expect(sent).not.toContain(show.id)
    }
    expect(aiMixSearchPrompt(now)).not.toContain('viewCount')
    expect(aiSubscriptionSearchPrompt(now)).not.toContain('Rinse FM')
  })

  it('does not read shows when the request names none', async () => {
    mocks.text.mockResolvedValue(
      completion(mixInterpretation(mixPlan({ stations: ['rinse'] }))),
    )
    const result = await interpretAiSearch(
      { mediaType: 'mix', text: 'Rinse FM mixes' },
      now,
    )
    expect(result.plan).toMatchObject({ sources: [], stations: ['rinse'] })
    expect(mocks.database).not.toHaveBeenCalled()
  })

  it('returns ambiguous and missing show names as warnings without a partial filter', async () => {
    mocks.text.mockResolvedValue(
      completion(
        mixInterpretation(
          mixPlan({ sourceNames: ['warehouse', 'Orbit Talk'] }),
        ),
      ),
    )
    expect(
      await interpretAiSearch(
        { mediaType: 'mix', text: 'Warehouse and Orbit Talk' },
        now,
      ),
    ).toEqual({
      plan: null,
      explanation: expect.stringContaining('station show'),
      assumptions: [],
      warnings: [
        '"warehouse" matches several station shows: Warehouse Hours, Warehouse Weekly.',
        'No station show matches "Orbit Talk".',
      ],
    })
  })

  it.each([
    mixPlan({ sortBy: 'relevance' }),
    mixPlan({ fields: 'title' }),
    mixPlan({ publishedFrom: '2026-10-31', publishedTo: '2026-10-01' }),
    mixPlan({ durationMinSec: 7200, durationMaxSec: 3600 }),
    mixPlan({ stations: ['nts', 'nts'] }),
    mixPlan({
      filters: [
        { field: 'genre', value: 'House', mode: 'any' },
        { field: 'genre', value: 'house ', mode: 'required' },
      ],
    }),
  ])('rejects Mixes plans the page cannot apply', (search) => {
    expect(() => validateAiMixPlan(search)).toThrow('unsupported search')
  })

  it.each([
    { ...mixPlan(), types: [] },
    { ...mixPlan(), stations: ['youtube'] },
    { ...mixPlan(), sortBy: 'viewCount' },
    { ...mixPlan(), filters: [{ field: 'source', value: 'x', mode: 'any' }] },
  ])('rejects unsupported Mixes fields at the model boundary', (search) => {
    expect(() =>
      parseAiMixInterpretation(
        completion({ ...interpretation(), plan: search }),
      ),
    ).toThrow('unsupported search')
  })

  it('accepts artists and tags in each mode and every Mixes sort', () => {
    for (const sortBy of [
      'title',
      'source',
      'durationSec',
      'watchedAt',
    ] as const)
      expect(() =>
        validateAiMixPlan(
          mixPlan({
            sortBy,
            filters: [
              { field: 'artist', value: 'A', mode: 'any' },
              { field: 'artist', value: 'B', mode: 'any' },
              { field: 'genre', value: 'jazz', mode: 'exclude' },
            ],
          }),
        ),
      ).not.toThrow()
  })
})

describe('AI transcription', () => {
  const recording = {
    audio: Buffer.from('synthetic-audio').toString('base64'),
    mimeType: 'audio/webm;codecs=opus',
  }

  it('returns editable trimmed text and does not execute a search', async () => {
    mocks.transcribe.mockResolvedValue({
      text: '  Show rock albums  ',
      segments: [],
    })
    expect(await transcribeAiAudio(recording)).toEqual({
      text: 'Show rock albums',
    })
    expect(mocks.transcribe).toHaveBeenCalledExactlyOnceWith(recording.audio)
    expect(mocks.text).not.toHaveBeenCalled()
    expect(mocks.sync).not.toHaveBeenCalled()
  })

  it.each([{ text: '' }, { text: '   ' }, { text: 'x'.repeat(2001) }, {}])(
    'rejects empty or unusable transcription',
    async (result) => {
      mocks.transcribe.mockResolvedValue(result)
      await expect(transcribeAiAudio(recording)).rejects.toThrow(
        'No usable speech',
      )
    },
  )

  it.each([
    { ...recording, audio: 'not base64' },
    { ...recording, audio: 'YQ=' },
    { ...recording, audio: 'YR==' },
    { ...recording, audio: '' },
    { ...recording, mimeType: 'text/plain' },
  ])('rejects invalid input before paying for transcription', async (input) => {
    await expect(transcribeAiAudio(input)).rejects.toThrow()
    expect(mocks.transcribe).not.toHaveBeenCalled()
  })

  it('rejects oversized decoded audio even when encoded length fits the cap', async () => {
    await expect(
      transcribeAiAudio({
        ...recording,
        audio: Buffer.alloc(AI_AUDIO_MAX_BYTES + 1).toString('base64'),
      }),
    ).rejects.toThrow('Invalid audio recording')
    expect(mocks.transcribe).not.toHaveBeenCalled()
  })

  it('accepts a recording at the size limit without recursive validation', async () => {
    mocks.transcribe.mockResolvedValue({ text: 'Show albums' })
    const audio = Buffer.alloc(AI_AUDIO_MAX_BYTES).toString('base64')
    await expect(transcribeAiAudio({ ...recording, audio })).resolves.toEqual({
      text: 'Show albums',
    })
    expect(mocks.transcribe).toHaveBeenCalledOnce()
  })
})
