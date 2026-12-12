import { expect, test } from '@playwright/test'
import { rowQueue } from './row-actions'

// One silent MPEG-1 Layer III frame at 48 kHz, repeated into a seekable mix.
const frame = Buffer.from(
  '//sUxAADwAABpAAAACAAADSAAAAETEFNRTMuMTAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'base64',
)
const audio = Buffer.concat(Array.from({ length: 1400 }, () => frame))

test('mixes play, queue, advance and resume in this browser', async ({
  page,
}) => {
  await page.route('https://audio.example.test/*.mp3', (route) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(
      route.request().headers().range ?? '',
    )
    const start = Number(range?.[1] || 0)
    const end = Math.min(
      Number(range?.[2] || audio.length - 1),
      audio.length - 1,
    )
    return route.fulfill({
      status: range ? 206 : 200,
      contentType: 'audio/mpeg',
      headers: {
        'Accept-Ranges': 'bytes',
        ...(range
          ? { 'Content-Range': `bytes ${start}-${end}/${audio.length}` }
          : {}),
      },
      body: audio.subarray(start, end + 1),
    })
  })
  await page.goto('/mixes?view=list')
  const first = 'Lantern Club warm-up'
  const second = 'Lantern Club late set'
  await page.getByRole('link', { name: first, exact: true }).focus()
  await page.getByRole('button', { name: `Play ${first}`, exact: true }).click()
  const dock = page.getByRole('region', { name: 'Mix player', exact: true })
  const media = dock.locator('audio')
  const isRunning = () =>
    media.evaluate(
      (node) =>
        node instanceof HTMLAudioElement &&
        !node.paused &&
        node.currentTime > 0,
    )
  await expect.poll(isRunning).toBe(true)
  await page.getByRole('link', { name: second, exact: true }).focus()
  const secondRow = page.locator('.ds-row').filter({
    has: page.getByRole('link', { name: second, exact: true }),
  })
  await (await rowQueue(secondRow, second)).click()
  await dock.getByRole('button', { name: 'Mix queue: 1 queued' }).click()
  const queue = page.getByRole('region', { name: 'Mix queue', exact: true })
  await expect(
    queue.getByRole('button', { name: `Play ${second}` }),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  await dock.getByRole('link', { name: first }).click()
  await expect(page).toHaveURL(/\/mixes\/rinse\.pv-lantern-club-1/)
  await expect.poll(isRunning).toBe(true)
  await media.evaluate((node) => {
    if (node instanceof HTMLAudioElement)
      node.currentTime = node.duration - 0.35
  })
  await expect(dock.getByRole('link', { name: second })).toBeVisible()
  await expect.poll(isRunning).toBe(true)
  await expect(
    dock.getByRole('button', { name: 'Mix queue: 0 queued' }),
  ).toBeVisible()
  await media.evaluate((node) => {
    if (node instanceof HTMLAudioElement) node.currentTime = 12
  })
  await expect
    .poll(() =>
      media.evaluate(
        (node) => node instanceof HTMLAudioElement && node.currentTime,
      ),
    )
    .toBeGreaterThan(12)
  await dock.getByRole('button', { name: 'Pause mix', exact: true }).click()
  await page.reload()
  await expect(dock.getByRole('link', { name: second })).toBeVisible()
  await expect
    .poll(() =>
      media.evaluate(
        (node) =>
          node instanceof HTMLAudioElement &&
          node.paused &&
          node.currentTime >= 11,
      ),
    )
    .toBe(true)
  await dock.getByRole('button', { name: 'Play mix', exact: true }).click()
  await expect.poll(isRunning).toBe(true)
  await dock.getByRole('button', { name: 'Stop and clear mix queue' }).click()
  await expect(dock).toHaveCount(0)
})
