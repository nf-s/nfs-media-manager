import { expect, test } from '@playwright/test'
import { z } from 'zod'
import { LibraryPlaylistCreatedSchema } from '@repo/schemas/library-playlists'
import {
  PlaylistFolderResultSchema,
  type PlaylistFolderChange,
} from '@repo/schemas/playlist-folders'
import { apiOrigin, webOrigin } from './preview'

test('move picker opens source folders independently and preserves selection across search', async ({
  page,
}, info) => {
  const prefix = `Move picker ${info.project.name} ${Date.now()}`
  const destination = `${prefix} A destination`
  const source = `${prefix} B source`
  const nested = `${prefix} C nested destination`
  const direct = `${prefix} direct`
  const child = `${prefix} nested playlist`
  const alreadyHere = `${prefix} already here`
  const base = `${apiOrigin}/api/v1/library-playlists`
  const headers = { Origin: webOrigin }
  const folders: string[] = []
  const playlists: string[] = []
  async function changeFolder(change: PlaylistFolderChange) {
    const response = await page.request.post(`${base}/folders`, {
      headers,
      data: { library: 'albums', change },
    })
    expect(response.ok()).toBe(true)
    return z
      .object({ data: PlaylistFolderResultSchema })
      .parse(await response.json()).data.tree
  }
  async function createFolder(name: string, parentId: string | null) {
    const tree = await changeFolder({ action: 'create', name, parentId })
    const id = tree.folders.find((folder) => folder.name === name)?.id
    if (!id) throw new Error('Missing folder fixture')
    folders.unshift(id)
    return id
  }
  async function createPlaylist(name: string, folderId: string) {
    const response = await page.request.post(base, {
      headers,
      data: { name, type: 'playlist', library: 'albums', folderId },
    })
    expect(response.ok()).toBe(true)
    const id = z
      .object({ data: LibraryPlaylistCreatedSchema })
      .parse(await response.json()).data.playlist.id
    playlists.push(id)
    return id
  }
  try {
    const destinationId = await createFolder(destination, null)
    const sourceId = await createFolder(source, null)
    const childId = await createFolder(nested, destinationId)
    await createPlaylist(alreadyHere, destinationId)
    await createPlaylist(direct, sourceId)
    await createPlaylist(child, childId)
    await page.goto('/playlists?mediaType=album&view=table')
    await page
      .getByRole('button', { name: `Manage ${destination}`, exact: true })
      .click()
    await page
      .getByRole('menuitem', { name: 'Move playlists here', exact: true })
      .click()
    const dialog = page.getByRole('dialog', {
      name: `Move playlists to ${destination}`,
    })
    const directCheckbox = dialog.getByRole('checkbox', {
      name: `Select ${direct}`,
    })
    const childCheckbox = dialog.getByRole('checkbox', {
      name: `Select ${child}`,
    })
    await expect(directCheckbox).toHaveCount(0)
    await expect(childCheckbox).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: 'Next page' })).toHaveCount(
      0,
    )
    await expect(
      dialog.getByRole('button', { name: 'Previous page' }),
    ).toHaveCount(0)
    await dialog
      .getByRole('button', { name: `Expand ${destination}` })
      .press('Enter')
    await expect(
      dialog.getByRole('checkbox', { name: `Select ${alreadyHere}` }),
    ).toHaveCount(0)
    await dialog
      .getByRole('button', { name: `Expand ${nested}` })
      .press('Enter')
    await expect(childCheckbox).toBeVisible()
    await childCheckbox.check()
    let failSource = true
    await page.route('**/api/v1/playlists/browse-page?*', async (route) => {
      const params = new URL(route.request().url()).searchParams
      if (failSource && params.get('parentFolder') === sourceId) {
        failSource = false
        await route.abort()
      } else await route.continue()
    })
    await dialog
      .getByRole('button', { name: `Expand ${source}` })
      .press('Enter')
    await expect(dialog.getByRole('alert')).toContainText(
      'Could not load playlists.',
    )
    await dialog.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(directCheckbox).toBeVisible()
    await directCheckbox.check()
    const search = dialog.getByRole('searchbox', {
      name: 'Find a playlist or folder',
    })
    await search.fill(nested)
    await expect(childCheckbox).toBeChecked()
    await expect(directCheckbox).toHaveCount(0)
    await search.fill(alreadyHere)
    const existing = dialog.getByRole('checkbox', {
      name: `Select ${alreadyHere}`,
    })
    await expect(existing).toHaveCount(0)
    await expect(
      dialog.getByText('Already here', { exact: true }),
    ).toBeVisible()
    await search.clear()
    await expect(directCheckbox).toBeChecked()
    await expect(childCheckbox).toBeChecked()
    const move = dialog.getByRole('button', { name: 'Move', exact: true })
    await page.route(
      '**/api/v1/library-playlists/folders',
      (route) =>
        route.fulfill({
          status: 409,
          json: { statusCode: 409, message: 'Fixture move failed' },
        }),
      { times: 1 },
    )
    await move.click()
    await expect(dialog).toContainText('Fixture move failed')
    await expect(directCheckbox).toBeChecked()
    await expect(childCheckbox).toBeChecked()
    let release = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/api/v1/playlists/browse-page?*', async (route) => {
      await wait
      await route.continue()
    })
    try {
      await move.click()
      await expect(dialog).toBeHidden()
      await expect(
        page.getByText(`Moved 2 playlists to ${destination}.`),
      ).toBeVisible()
      await expect(page.getByText(/Already in this folder/)).toBeHidden()
      await page
        .getByRole('button', { name: 'New folder', exact: true })
        .click()
      await page
        .getByRole('dialog', { name: 'New folder' })
        .getByRole('button', { name: 'Close' })
        .click()
    } finally {
      release()
    }
  } finally {
    for (const id of playlists)
      await page.request.delete(`${base}/${id}`, { headers })
    for (const id of folders) await changeFolder({ action: 'remove', id })
  }
})
