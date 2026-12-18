import { expect, test } from '@playwright/test'
import { z } from 'zod'
import { LibraryPlaylistCreatedSchema } from '@repo/schemas/library-playlists'
import { PLAYLIST_FOLDER_FILTER_FIELD } from '@repo/schemas/browse'
import {
  PlaylistFolderResultSchema,
  type PlaylistFolderChange,
} from '@repo/schemas/playlist-folders'
import { apiOrigin, urlFilters, webOrigin } from './preview'

test('a parent folder opens distinct tracks from a playlist and a nested smart view', async ({
  page,
  isMobile,
}, info) => {
  const label = `A mix ${info.project.name} ${Date.now()}`
  const child = `${label} child`
  const normal = `${label} normal`
  const smart = `${label} smart`
  const base = `${apiOrigin}/api/v1/library-playlists`
  const headers = { Origin: webOrigin }
  const folders: string[] = []
  const playlists: string[] = []
  async function changeFolder(change: PlaylistFolderChange) {
    const response = await page.request.post(`${base}/folders`, {
      headers,
      data: { library: 'tracks', change },
    })
    expect(response.ok()).toBe(true)
    return z
      .object({ data: PlaylistFolderResultSchema })
      .parse(await response.json()).data.tree
  }
  async function createFolder(name: string, parentId: string | null) {
    const tree = await changeFolder({ action: 'create', name, parentId })
    const id = tree.folders.find((folder) => folder.name === name)?.id
    if (!id) throw new Error('Missing folder')
    folders.unshift(id)
    return id
  }
  try {
    const root = await createFolder(label, null)
    const nested = await createFolder(child, root)
    const tracks = await page.request.get(
      `${apiOrigin}/api/v1/tracks/browse-page?sortBy=title&direction=asc&size=10`,
    )
    const {
      data: { items },
    } = z
      .object({
        data: z.object({ items: z.array(z.object({ id: z.string() })).min(3) }),
      })
      .parse(await tracks.json())
    for (const playlist of [
      {
        name: normal,
        type: 'playlist',
        folderId: root,
        selection: { ids: items.slice(1, 3).map((item) => item.id) },
      },
      {
        name: smart,
        type: 'smart',
        folderId: nested,
        view: { sortBy: 'title', direction: 'asc', limitResults: '2' },
      },
    ]) {
      const response = await page.request.post(base, {
        headers,
        data: { library: 'tracks', ...playlist },
      })
      expect(response.ok()).toBe(true)
      playlists.push(
        z
          .object({ data: LibraryPlaylistCreatedSchema })
          .parse(await response.json()).data.playlist.id,
      )
    }
    await page.goto(`/playlists?mediaType=track&view=table&folder=${root}`)
    const browse = page.getByRole('link', {
      name: `Browse tracks in ${label}`,
      exact: true,
    })
    await expect(browse).toHaveText('3 tracks')
    for (const name of ['New folder', 'New playlist']) {
      await page.getByRole('button', { name, exact: true }).click()
      const form = page.getByRole('dialog', { name, exact: true })
      await form.getByRole('radio', { name: child, exact: true }).check()
      await form
        .getByRole('button', { name: `Collapse ${label}`, exact: true })
        .click()
      await expect(
        form.getByText(`${label} / ${child}`, { exact: true }),
      ).toBeVisible()
      await form.getByRole('button', { name: 'Cancel' }).click()
    }
    const trigger = page.getByRole('button', {
      name: 'New playlist',
      exact: true,
    })
    await trigger.press('Enter')
    const field = page
      .getByRole('dialog', { name: 'New playlist' })
      .getByRole('textbox', { name: 'Name' })
    await field.fill('Unsubmitted draft')
    await field.evaluate((input) => {
      const popup = input.closest('[popover]')
      if (!popup) throw new Error('Missing popover')
      const opener = document.querySelector(
        `[popovertarget="${CSS.escape(popup.id)}"]`,
      )
      if (!(opener instanceof HTMLButtonElement))
        throw new Error('Missing playlist button')
      input.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      )
      opener.click()
    })
    await expect(
      isMobile ? page.getByRole('dialog', { name: 'New playlist' }) : field,
    ).toBeFocused()
    await expect(field).toHaveValue('')
    await field.press('Escape')
    await browse.click()
    const show = page.getByRole('button', {
      name: `Show playlists in ${label}`,
      exact: true,
    })
    await expect(show).toBeVisible()
    expect(urlFilters(page)).toEqual([
      { field: PLAYLIST_FOLDER_FILTER_FIELD, value: root, mode: 'required' },
    ])
    const rows = page.getByRole('table', { name: 'Tracks' }).locator('tbody tr')
    await expect(rows).toHaveCount(3)
    await show.click()
    const dialog = page.getByRole('dialog', { name: label, exact: true })
    await expect(dialog.getByText(normal, { exact: true })).toBeVisible()
    await expect(dialog.getByText(smart, { exact: true })).toBeVisible()
    await expect(dialog).toContainText('1 repeated entry removed')
    await dialog.getByText(smart, { exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'Playlist details' })
    await expect(
      panel.getByRole('heading', { name: smart, exact: true }),
    ).toBeVisible()
    await expect(panel.locator('tbody tr')).toHaveCount(2)
    await panel.getByRole('button', { name: 'Close details' }).click()
    await expect(rows).toHaveCount(3)
    await page.reload()
    await expect(rows).toHaveCount(3)
    await page
      .getByRole('button', { name: `Remove ${label} filter`, exact: true })
      .click()
    await expect.poll(() => urlFilters(page)).toEqual([])
  } finally {
    for (const id of playlists)
      await page.request.delete(`${base}/${id}`, { headers })
    for (const id of folders) await changeFolder({ action: 'remove', id })
  }
})
