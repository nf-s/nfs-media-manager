import { describe, expect, it, vi } from 'vitest'
import type { TidalRequest } from '@/lib/tidal-api'
import { lookupTidalSimilar, replayTidalSimilar } from './tidal-similar-lookup'

const SEED = '900000'

/** A synthetic similarTracks page: `ids` in order, with a next cursor or not. */
function page(ids: readonly string[], next: string | null) {
  return {
    data: ids.map((id) => ({ id, type: 'tracks' })),
    included: [
      { id: '1', type: 'artists', attributes: { name: 'Example Artist' } },
      ...ids.map((id) => ({
        id,
        type: 'tracks',
        attributes: {
          title: `Track ${id}`,
          isrc: `XX0000${id}`,
          duration: 'PT3M',
        },
        relationships: { artists: { data: [{ id: '1', type: 'artists' }] } },
      })),
    ],
    links: {
      self: `/tracks/${SEED}/relationships/similarTracks`,
      ...(next ? { meta: { nextCursor: next } } : {}),
    },
  }
}

const ids = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => String(from + index))

/** Answers each request with the next of `answers`; records each cursor sent. */
function requests(answers: readonly (object | number)[]) {
  const cursors: (string | null)[] = []
  let call = 0
  const request = vi.fn<TidalRequest>(async (input) => {
    const url = new URL(String(input))
    cursors.push(url.searchParams.get('page[cursor]'))
    const answer = answers[call++]
    if (answer === undefined) throw new Error('Unexpected TIDAL request')
    return typeof answer === 'number'
      ? new Response('{}', { status: answer })
      : Response.json(answer)
  })
  return { request, cursors }
}

const lookup = (pages: number) => ({
  countryCode: 'AU',
  kind: 'track' as const,
  tidalId: SEED,
  pages,
})

describe('lookupTidalSimilar', () => {
  it('follows the next cursor to the last page, numbering across pages', async () => {
    const { request, cursors } = requests([
      page(ids(1000, 20), 'c2'),
      page(ids(1020, 20), 'c3'),
      page(ids(1040, 7), null),
    ])
    const read = await lookupTidalSimilar(request, 'token', lookup(5))
    expect(cursors).toEqual([null, 'c2', 'c3'])
    expect(read.pagesRead).toBe(3)
    expect(read.laterPageError).toBeNull()
    expect(read.suggestions).toHaveLength(47)
    expect(read.suggestions.map((item) => item.catalogPosition)).toEqual(
      Array.from({ length: 47 }, (_, index) => index + 1),
    )
    expect(read.suggestions[46]).toMatchObject({
      tidalId: '1046',
      code: 'XX00001046',
    })
    expect(read.pages.slice(18, 22)).toEqual([1, 1, 2, 2])
    expect(read.pages.at(-1)).toBe(3)
  })

  it('stops at the page cap', async () => {
    const { request } = requests(
      Array.from({ length: 7 }, (_, index) =>
        page(ids(2000 + index * 20, 20), `c${index + 2}`),
      ),
    )
    const read = await lookupTidalSimilar(request, 'token', lookup(5))
    expect(request).toHaveBeenCalledTimes(5)
    expect(read.suggestions).toHaveLength(100)
    expect(read.suggestions.at(-1)?.catalogPosition).toBe(100)
  })

  it('keeps the pages before a failed later page', async () => {
    const { request } = requests([
      page(ids(3000, 20), 'c2'),
      page(ids(3020, 20), 'c3'),
      429,
    ])
    const read = await lookupTidalSimilar(request, 'token', lookup(5))
    expect(request).toHaveBeenCalledTimes(3)
    expect(read.pagesRead).toBe(2)
    expect(read.suggestions).toHaveLength(40)
    expect(read.laterPageError).toBeInstanceOf(Error)
  })

  it('fails when the first page fails', async () => {
    const { request } = requests([500])
    await expect(
      lookupTidalSimilar(request, 'token', lookup(5)),
    ).rejects.toThrow('HTTP 500')
  })

  it('skips the seed and an ID already listed on an earlier page', async () => {
    const { request } = requests([
      page(['4001', SEED, '4002'], 'c2'),
      page(['4002', '4003'], null),
    ])
    const read = await lookupTidalSimilar(request, 'token', lookup(5))
    expect(read.suggestions.map((item) => item.tidalId)).toEqual([
      '4001',
      '4002',
      '4003',
    ])
    expect(read.suggestions.map((item) => item.catalogPosition)).toEqual([
      1, 3, 5,
    ])
  })

  it('stops on a repeated cursor or an empty page', async () => {
    const repeated = requests([
      page(ids(5000, 20), 'same'),
      page(ids(5020, 20), 'same'),
    ])
    const loop = await lookupTidalSimilar(repeated.request, 'token', lookup(5))
    expect(repeated.request).toHaveBeenCalledTimes(2)
    expect(loop.suggestions).toHaveLength(40)

    const empty = requests([page(ids(6000, 20), 'c2'), page([], 'c3')])
    const ended = await lookupTidalSimilar(empty.request, 'token', lookup(5))
    expect(empty.request).toHaveBeenCalledTimes(2)
    expect(ended.pagesRead).toBe(1)
    expect(ended.laterPageError).toBeNull()
  })

  it('reads one page for albums and for reads recorded before paging', async () => {
    const album = requests([
      { data: [], included: [], links: { meta: { nextCursor: 'c2' } } },
    ])
    await lookupTidalSimilar(album.request, 'token', {
      countryCode: 'AU',
      kind: 'album',
      tidalId: SEED,
      pages: 5,
    })
    expect(album.request).toHaveBeenCalledTimes(1)

    const recorded = requests([page(ids(7000, 20), 'c2')])
    const [suggestions] = await replayTidalSimilar(
      [
        {
          operation: 'similar',
          args: { countryCode: 'AU', kind: 'track', tidalId: SEED },
        },
      ],
      recorded.request,
    )
    expect(recorded.request).toHaveBeenCalledTimes(1)
    expect(suggestions).toHaveLength(20)
  })
})
