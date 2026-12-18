import { expect, test, type Page } from '@playwright/test'
import { z } from 'zod'
import { LibraryPlaylistCreatedSchema } from '@repo/schemas/library-playlists'
import { PlaylistFolderResultSchema } from '@repo/schemas/playlist-folders'
import { browseRow } from './browse-range-table'
import { apiOrigin, webOrigin } from './preview'

const path = '/api/v1/library-playlists'
const headers = { Origin: webOrigin }

async function holdFirstWrite(page: Page, endpoint: string) {
  let release = () => {}
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  let calls = 0
  await page.route(`**${endpoint}`, async (route) => {
    if (route.request().method() !== 'POST' || ++calls !== 1)
      return route.continue()
    await hold
    await route.fulfill({
      status: 409,
      json: { statusCode: 409, message: 'Fixture save failed' },
    })
  })
  return release
}

async function removeFolder(page: Page, id: string) {
  await page.request.post(`${apiOrigin}${path}/folders`, {
    headers,
    data: { library: 'albums', change: { action: 'remove', id } },
  })
}

test('a slow folder save releases the page and restores the failed draft after a newer dialog', async ({
  page,
  isMobile,
}, info) => {
  const name = `Folder draft ${info.project.name} ${Date.now()}`
  await page.goto('/playlists?mediaType=album&view=table')
  const trigger = page.getByRole('button', { name: 'New folder', exact: true })
  const dialog = page.getByRole('dialog', { name: 'New folder', exact: true })
  const input = dialog.getByRole('textbox', { name: 'Name' })
  const create = dialog.getByRole('button', { name: 'Create', exact: true })
  const release = await holdFirstWrite(page, path + '/folders')
  try {
    await trigger.click()
    await expect(
      isMobile ? dialog.getByRole('button', { name: 'Close' }) : input,
    ).toBeFocused()
    await input.fill(name)
    await create.click()
    await expect(dialog).toBeHidden()
    await expect(
      page.getByText('Saving folder…', { exact: true }),
    ).toBeVisible()
    await trigger.click()
    await input.fill('Another draft')
    release()
    await expect(page.getByText('Saving folder…', { exact: true })).toBeHidden()
    await expect(input).toHaveValue('Another draft')
    await page.keyboard.press('Escape')
    await expect(input).toHaveValue(name)
    if (isMobile) await expect(input).not.toBeFocused()
    await expect(dialog).toContainText('Fixture save failed')
    const saved = page.waitForResponse(
      (r) =>
        r.url().endsWith(path + '/folders') &&
        r.ok() &&
        r.request().method() === 'POST',
    )
    await create.click()
    const { tree } = z
      .object({ data: PlaylistFolderResultSchema })
      .parse(await (await saved).json()).data
    const folder = tree.folders.find((item) => item.name === name)
    if (!folder) throw new Error('Missing saved folder')
    try {
      await expect(dialog).toBeHidden()
      const heading = page.getByRole('button', {
        name: `Manage ${name}`,
        exact: true,
      })
      await expect(heading).toBeVisible()
      expect(
        await heading.evaluate((element) => element.closest('td')?.cellIndex),
      ).toBe(0)
    } finally {
      await removeFolder(page, folder.id)
    }
  } finally {
    release()
  }
})

test('Add to playlist creates a subfolder under the selected parent without losing the playlist or items', async ({
  page,
  isMobile,
}, info) => {
  const name = `Playlist draft ${info.project.name} ${Date.now()}`
  const parent = name + ' parent'
  const child = name + ' child'
  const response = await page.request.post(`${apiOrigin}${path}/folders`, {
    headers,
    data: {
      library: 'albums',
      change: { action: 'create', name: parent, parentId: null },
    },
  })
  const result = z.object({ data: PlaylistFolderResultSchema })
  const root = result
    .parse(await response.json())
    .data.tree.folders.find((f) => f.name === parent)
  if (!root) throw new Error('Missing parent')
  const folders = [root.id]
  let playlistId: string | undefined
  const release = await holdFirstWrite(page, path + '/folders')
  try {
    await page.goto('/albums?view=table')
    await browseRow(page, 1).click()
    await page
      .getByRole('button', { name: 'Add to playlist', exact: true })
      .click()
    await expect(
      page.getByRole('button', { name: 'New folder…', exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: `New folder in ${parent}` }),
    ).toBeVisible()
    await page
      .getByRole('button', { name: `New playlist in ${parent}` })
      .click()
    const list = page.getByRole('dialog', { name: 'New playlist', exact: true })
    const input = list.getByRole('textbox', { name: 'Name' })
    await input.fill(name)
    await list.getByRole('button', { name: 'New folder', exact: true }).click()
    const folder = page.getByRole('dialog', { name: 'New folder', exact: true })
    const submit = folder.getByRole('button', { name: 'Create', exact: true })
    const label = folder.getByRole('textbox', { name: 'Name' })
    await expect(folder.getByRole('radio', { name: parent })).toBeChecked()
    await label.fill(parent)
    await expect(submit).toBeDisabled()
    await label.fill(child)
    await submit.click()
    await expect(folder).toBeHidden()
    await expect(
      page.getByText('Creating folder…', { exact: true }),
    ).toBeVisible()
    release()
    await expect(folder).toContainText('Fixture save failed')
    await expect(label).toHaveValue(child)
    if (isMobile) await expect(label).not.toBeFocused()
    await expect(folder.getByRole('radio', { name: parent })).toBeChecked()
    const saved = page.waitForResponse(
      (r) =>
        r.url().endsWith(path + '/folders') &&
        r.ok() &&
        r.request().method() === 'POST',
    )
    await submit.click()
    const created = result
      .parse(await (await saved).json())
      .data.tree.folders.find((f) => f.name === child)
    if (!created) throw new Error('Missing child')
    folders.unshift(created.id)
    expect(created.parentId).toBe(root.id)
    await expect(input).toHaveValue(name)
    await expect(list.getByRole('radio', { name: child })).toBeChecked()
    const added = page.waitForResponse(
      (r) => r.url().endsWith(path) && r.request().method() === 'POST',
    )
    await list.getByRole('button', { name: /Create and add/ }).click()
    await expect(list).toBeHidden()
    const written = await added
    const data = z
      .object({ data: LibraryPlaylistCreatedSchema })
      .parse(await written.json()).data
    playlistId = data.playlist.id
    expect(written.request().postDataJSON()).toMatchObject({
      folderId: created.id,
      name,
    })
    expect(data.addition?.added).toBe(1)
  } finally {
    release()
    if (playlistId)
      await page.request.delete(`${apiOrigin}${path}/${playlistId}`, {
        headers,
      })
    for (const id of folders) await removeFolder(page, id)
  }
})
