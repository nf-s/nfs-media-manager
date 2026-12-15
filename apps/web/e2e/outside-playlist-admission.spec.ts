import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { BrowsePageSliceSchema } from '@repo/schemas/browse'
import {
  LibraryPlaylistCreatedSchema,
  LibraryPlaylistEntriesPageSchema,
} from '@repo/schemas/library-playlists'
import { z } from 'zod'
import { selectRows, webOrigin } from './preview'

const cases = [
  { library: 'albums', endpoint: 'albums', kind: 'media', noun: 'albums' },
  { library: 'films', endpoint: 'films', kind: 'media', noun: 'films' },
  {
    library: 'subscriptions',
    endpoint: 'subscriptions',
    kind: 'subscription-item',
    noun: 'items',
  },
  {
    library: 'mixes',
    endpoint: 'subscriptions',
    kind: 'subscription-item',
    noun: 'mixes',
  },
]
const pageSchema = BrowsePageSliceSchema(
  z.looseObject({ id: z.string(), title: z.string() }),
)

for (const { library, endpoint, kind, noun } of cases) {
  test(`${library} Browse confirms admission before creating a library playlist`, async ({
    page,
  }) => {
    // Use preview fixtures for the library row shapes and stored names. Only
    // their Browse membership and the catalog admission are mocked here.
    const params = new URLSearchParams({ libraryScope: 'library', size: '2' })
    if (endpoint === 'subscriptions') params.set('library', library)
    const response = await page.request.get(
      `${webOrigin}/api/v1/${endpoint}/browse-page?${params}`,
    )
    expect(response.ok()).toBe(true)
    const { items } = pageSchema.parse((await response.json()).data)
    expect(items).toHaveLength(2)
    const ids = items.map(({ id }) => id)
    const name = `Catalog fixture ${library} ${randomBytes(5).toString('hex')}`
    const result = (data: unknown) => ({
      json: { statusCode: 200, message: 'OK', data },
    })
    await page.route(`**/api/v1/${endpoint}/browse-page?*`, (route) =>
      route.fulfill(
        result({
          items: items.map((item) => ({ ...item, inLibrary: false })),
          page: 1,
          size: 2,
          hasMore: false,
        }),
      ),
    )
    await page.route(`**/api/v1/${endpoint}/browse-count?*`, (route) =>
      route.fulfill(result({ totalCount: 2, unfilteredCount: 2 })),
    )
    await page.route('**/api/v1/browse-selection/resolve', (route) =>
      route.fulfill(result({ ids })),
    )
    await page.route('**/api/v1/library-playlists/eligible', (route) => {
      expect(route.request().postDataJSON()).toEqual({
        library,
        ids,
        includeOutside: true,
      })
      return route.fulfill(
        result({ ids: [], selectedIds: ids, outsideIds: ids }),
      )
    })
    const admissions: string[] = []
    await page.route('**/api/v1/catalog/*/*/add', (route) => {
      const parts = new URL(route.request().url()).pathname.split('/')
      const id = parts.at(-2)
      if (!id) throw new Error('Missing catalog record')
      expect(parts.at(-3)).toBe(kind)
      admissions.push(id)
      return route.fulfill(result({ mediaItemId: id, created: true }))
    })
    let creations = 0
    page.on('request', (request) => {
      if (
        new URL(request.url()).pathname === '/api/v1/library-playlists' &&
        request.method() === 'POST'
      )
        creations += 1
    })
    await page.goto(`/${library}?view=table&libraryScope=outside`)
    await selectRows(page, 2)
    await page
      .getByRole('button', { name: 'Add to playlist', exact: true })
      .click()
    await page.getByRole('button', { name: 'New playlist…' }).click()
    const create = page.getByRole('dialog', {
      name: 'New playlist',
      exact: true,
    })
    await create.getByRole('textbox', { name: 'Name' }).fill(name)
    await create
      .getByRole('button', { name: 'Create and add 2', exact: true })
      .click()
    const confirmation = page.getByRole('dialog', {
      name: `Add 2 ${noun} to the library?`,
    })
    await expect(
      confirmation.getByText(`Create “${name}”.`, { exact: true }),
    ).toBeVisible()
    for (const { title } of items)
      await expect(
        confirmation.getByRole('cell', { name: title, exact: true }).first(),
      ).toBeVisible({ timeout: 60_000 })
    await confirmation
      .getByRole('button', { name: 'Cancel', exact: true })
      .click()
    expect(admissions).toEqual([])
    expect(creations).toBe(0)
    await expect(
      page.getByRole('button', { name: '2 selected', exact: true }),
    ).toBeVisible()
    await create
      .getByRole('button', { name: 'Create and add 2', exact: true })
      .click()
    const completed = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === '/api/v1/library-playlists' &&
        res.request().method() === 'POST',
    )
    await confirmation
      .getByRole('button', { name: 'Add to library and create playlist' })
      .click()
    const saved = await completed
    expect(saved.ok()).toBe(true)
    const { playlist } = LibraryPlaylistCreatedSchema.parse(
      (await saved.json()).data,
    )
    await expect(
      page.getByText(`Created “${name}” with 2 ${noun}.`, { exact: true }),
    ).toBeVisible()
    expect(admissions).toEqual(ids)
    expect(creations).toBe(1)
    const entries = await page.request.get(
      `${webOrigin}/api/v1/library-playlists/${playlist.id}/entries`,
    )
    expect(entries.ok()).toBe(true)
    expect(
      LibraryPlaylistEntriesPageSchema.parse(
        (await entries.json()).data,
      ).items.map(({ item }) => item.id),
    ).toEqual(ids)
    await page.unrouteAll({ behavior: 'wait' })
  })
}
