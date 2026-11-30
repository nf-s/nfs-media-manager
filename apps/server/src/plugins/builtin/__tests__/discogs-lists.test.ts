import { describe, expect, it, vi } from 'vitest'
import {
  AlbumCollectionProviderPageSchema,
  MediaPluginManifestSchema,
  type MediaPluginTestContext,
} from '@repo/media-plugin-sdk'
import {
  createProviderResponseRecorder,
  type ProviderResponseCapture,
} from '@/lib/provider-response-history'
import { discogsListCapturePolicy, discogsPlugin } from '../discogs'

const externalId = '742'
const listApiUrl = `https://api.discogs.com/lists/${externalId}`
const listUrl = `https://www.discogs.com/lists/Example-Records/${externalId}`
const list = {
  id: 742,
  name: 'Example Records',
  public: true,
  uri: listUrl,
  description: 'Example private notes',
  user: { id: 555, username: 'Example Account' },
  items: [
    { type: 'master', id: 10, display_title: 'Example Artist - First Record' },
    { type: 'label', id: 7, display_title: 'Example Label' },
    {
      type: 'release',
      id: 10,
      display_title: 'Other Artist - Other Record - Edition',
      comment: 'Example entry notes',
      stats: { user: { in_collection: 2 } },
    },
    { type: 'master', id: 10, display_title: 'Ignored duplicate' },
    { type: 'artist', id: 22, display_title: 'Example Artist' },
    { type: 'release', id: 47, display_title: 'Single Title' },
  ],
}

function fetchList(
  payload: unknown,
  id = externalId,
  page = 1,
  secrets: MediaPluginTestContext['secrets'] = {},
) {
  const request = vi.fn<MediaPluginTestContext['request']>(async () =>
    Response.json(payload),
  )
  const fetchPage = discogsPlugin.fetchAlbumCollectionPage
  if (!fetchPage) throw new Error('Discogs list adapter missing')
  return {
    request,
    result: fetchPage({ externalId: id, page, request, secrets }).then(
      (result) => AlbumCollectionProviderPageSchema.parse(result),
    ),
  }
}

async function recordList(payload: unknown, requestUrl = listApiUrl) {
  const saved: ProviderResponseCapture[] = []
  const begin = createProviderResponseRecorder(
    async (row) => {
      saved.push(row)
    },
    ['example-secret'],
    undefined,
    undefined,
    discogsListCapturePolicy,
  )('task')
  await begin(requestUrl)?.({
    status: 200,
    receivedAt: '2026-11-30T00:00:00.000Z',
    contentType: 'application/json',
    body: { state: 'captured', text: JSON.stringify(payload) },
  })
  return saved[0]
}

describe('Discogs public lists', () => {
  it('makes one list request and keeps the first position for each distinct typed ID', async () => {
    const manifest = MediaPluginManifestSchema.parse(discogsPlugin.manifest)
    expect(manifest.sourceNavigation?.collectionUrlTemplate).toBe(
      'https://www.discogs.com/lists/{name}/{id}',
    )
    expect(manifest.localWorker?.paths).toContain('/lists/{id}')
    expect(manifest.localWorker?.discogsListRedaction).toBe(true)
    const { request, result } = fetchList(list)
    await expect(result).resolves.toEqual({
      externalId,
      referenceType: 'discogs-list-item',
      name: 'Example Records',
      sourceUrl: listUrl,
      page: 1,
      pages: 1,
      groupIds: ['master:10', 'release:10', 'release:47'],
      totalGroups: 3,
      groups: [
        {
          externalId: 'master:10',
          title: 'First Record',
          artists: ['Example Artist'],
          position: 1,
          torrents: [],
        },
        {
          externalId: 'release:10',
          title: 'Other Record - Edition',
          artists: ['Other Artist'],
          position: 3,
          torrents: [],
        },
        {
          externalId: 'release:47',
          title: 'Single Title',
          artists: [],
          position: 6,
          torrents: [],
        },
      ],
    })
    expect(request).toHaveBeenCalledExactlyOnceWith(
      new URL(listApiUrl),
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: 'application/json' }),
      }),
      { requireLocalTransport: true },
    )
  })

  it.each([
    [externalId, 2],
    ['0', 1],
    ['742?bad', 1],
    ['9007199254740992', 1],
  ])(
    'rejects invalid request %s page %i before transport',
    async (id, page) => {
      const { request, result } = fetchList(list, id, page)
      await expect(result).rejects.toThrow()
      expect(request).not.toHaveBeenCalled()
    },
  )

  it('rejects a private list and a response for another list', async () => {
    await expect(fetchList({ ...list, public: false }).result).rejects.toThrow(
      'This Discogs list is private.',
    )
    await expect(fetchList({ ...list, id: 99 }).result).rejects.toThrow(
      'Discogs returned a different list identifier.',
    )
  })

  it('reports invalid JSON without copying upstream text to the job error', async () => {
    const fetchPage = discogsPlugin.fetchAlbumCollectionPage
    if (!fetchPage) throw new Error('Discogs list adapter missing')
    await expect(
      fetchPage({
        externalId,
        page: 1,
        secrets: {},
        request: async () => new Response('Example account and notes'),
      }),
    ).rejects.toThrow(/^Discogs returned invalid list JSON\.$/)
  })

  it.each([
    { type: 'master', id: '77', display_title: 'A record' },
    { type: 'release', id: 77, display_title: ' ' },
    { type: 'unknown', id: 77, display_title: 'Unknown type' },
  ])(
    'rejects a malformed row before reporting a complete list',
    async (item) => {
      const payload = { ...list, items: [...list.items, item] }
      await expect(fetchList(payload).result).rejects.toThrow()
      const capture = (await recordList(payload))?.response.body
      if (capture?.state !== 'captured') throw new Error('List capture missing')
      await expect(fetchList(JSON.parse(capture.text)).result).rejects.toThrow()
    },
  )

  it('accepts an empty list and excludes an unrelated source URL', async () => {
    await expect(
      fetchList({
        ...list,
        items: [],
        uri: 'https://example.test/lists/fake/742',
      }).result,
    ).resolves.toMatchObject({
      sourceUrl: undefined,
      groupIds: [],
      groups: [],
      totalGroups: 0,
    })
  })

  it('filters secrets and addresses from stored titles on direct requests', async () => {
    const payload = {
      ...list,
      name: 'Example Collection example-secret',
      uri: 'https://www.discogs.com/lists/example%40example.test/742',
      items: [
        { type: 'master', id: 10, display_title: 'First example@example.test' },
      ],
    }
    const { result, request } = fetchList(payload, externalId, 1, {
      token: 'example-secret',
    })
    await expect(result).resolves.toMatchObject({
      sourceUrl: undefined,
      name: 'Example Collection [REDACTED]',
      groups: [{ title: 'First [REDACTED]' }],
    })
    expect(request.mock.calls[0]?.[2]).toBeUndefined()
    const capture = (await recordList(payload))?.response.body
    if (capture?.state !== 'captured') throw new Error('List capture missing')
    await expect(fetchList(JSON.parse(capture.text)).result).resolves.toEqual(
      await result,
    )
  })

  it('stores safe ordered list evidence with the task HTTP response', async () => {
    const saved = await recordList(list)
    expect(saved?.request.url).toBe(listApiUrl)
    expect(saved?.response.status).toBe(200)
    expect(saved?.phase).toBe('task')
    const body = saved?.response.body
    if (body?.state !== 'captured') throw new Error('List capture missing')
    expect(body.redacted).toBe(true)
    expect(JSON.parse(body.text)).toEqual({
      id: list.id,
      public: true,
      name: list.name,
      uri: listUrl,
      items: list.items.map(({ type, id, display_title }) => ({
        type,
        id,
        display_title,
      })),
    })
    await expect(fetchList(JSON.parse(body.text)).result).resolves.toEqual(
      await fetchList(list).result,
    )
    expect(await recordList(list, 'https://api.discogs.com/releases/10')).toBe(
      undefined,
    )
  })

  it.each([
    [
      { ...list, public: false },
      { id: 742, public: false },
    ],
    [
      { ...list, id: 99 },
      { id: 99, public: true },
    ],
    [{ message: 'Example account and notes' }, {}],
  ])(
    'retains only safe evidence when the response cannot be imported',
    async (payload, evidence) => {
      const body = (await recordList(payload))?.response.body
      if (body?.state !== 'captured') throw new Error('List capture missing')
      expect(JSON.parse(body.text)).toEqual(evidence)
    },
  )
})
