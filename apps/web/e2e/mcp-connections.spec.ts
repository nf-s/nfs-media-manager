import { expect, test } from '@playwright/test'
import type { McpConsentDecision } from '@repo/schemas/mcp-oauth'

const request = 'a'.repeat(43)
const consentPath = `/mcp/authorize?request=${request}`
const callback = 'https://connector.example.test/callback'

test('User copies the MCP URL and revokes an individual connection', async ({
  page,
  baseURL,
}) => {
  const read = {
    id: 'a'.repeat(21),
    clientName: 'Reader fixture',
    scope: 'library:read',
    createdAt: '2026-01-01T14:00:00.000Z',
    lastUsedAt: null,
  }
  const write = {
    ...read,
    id: 'b'.repeat(21),
    clientName: 'Writer fixture',
    scope: 'library:write',
  }
  let grants = [read, write]
  await page.route('**/api/mcp/oauth/grants', (route) =>
    route.fulfill({ json: { grants } }),
  )
  await page.route(`**/api/mcp/oauth/grants/${read.id}`, (route) => {
    expect(route.request().method()).toBe('DELETE')
    grants = [write]
    return route.fulfill({ status: 204 })
  })
  await page.goto('/tracks')
  await page.getByRole('link', { name: 'User', exact: true }).click()
  const panel = page.getByRole('complementary', { name: 'User panel' })
  await expect(panel).toBeVisible()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await expect(
    panel.getByRole('textbox', { name: 'MCP server URL' }),
  ).toHaveValue(`${baseURL}/api/mcp`)
  await panel.getByRole('button', { name: 'Copy URL' }).click()
  await expect(panel.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `${baseURL}/api/mcp`,
  )

  const list = panel.getByRole('list', { name: 'Active MCP connections' })
  await expect(list.getByText('Read only', { exact: false })).toBeVisible()
  await expect(list.getByText('Read/write', { exact: false })).toBeVisible()
  const scopeWidths = await list
    .locator('.ds-row-by')
    .evaluateAll((rows) =>
      rows.map((row) => row.scrollWidth <= row.clientWidth),
    )
  expect(scopeWidths).toEqual([true, true])
  await list
    .getByRole('button', { name: 'Revoke Reader fixture connection' })
    .click()
  await page
    .getByRole('dialog', { name: 'Revoke Reader fixture connection?' })
    .getByRole('button', { name: 'Revoke', exact: true })
    .click()
  await expect(
    page.getByText('Connection revoked.', { exact: true }),
  ).toBeVisible()
  await expect(list.getByText('Reader fixture')).toHaveCount(0)
  await expect(list.getByText('Writer fixture')).toBeVisible()
})

test('sign-in preserves a pending OAuth request and the read-only prompt', async ({
  page,
}) => {
  const context = page.context()
  const signedInCookies = await context.cookies()
  await context.clearCookies()
  await page.route('**/api/auth/sign-in/email', async (route) => {
    await context.addCookies(signedInCookies)
    await route.fulfill({ json: {} })
  })
  await page.route('**/api/mcp/oauth/consent?**', (route) => {
    expect(new URL(route.request().url()).searchParams.get('request')).toBe(
      request,
    )
    return route.fulfill({
      json: { clientName: 'Reader fixture', canWrite: false },
    })
  })
  await page.goto(consentPath)
  await expect(page).toHaveURL(`/login?mcpRequest=${request}`)
  await page.getByRole('textbox', { name: 'Email' }).fill('reader@example.test')
  await page.getByLabel('Password').fill('fixture-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page).toHaveURL(consentPath)
  await expect(page.getByText('Reader fixture')).toBeVisible()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
})

const choices: McpConsentDecision['decision'][] = ['read', 'write', 'deny']
for (const choice of choices) {
  test(`OAuth returns the ${choice} decision to the client`, async ({
    page,
  }) => {
    await page.route('**/api/mcp/oauth/consent?**', (route) =>
      route.fulfill({ json: { clientName: 'Client fixture', canWrite: true } }),
    )
    await page.route('**/api/mcp/oauth/consent', (route) => {
      expect(route.request().method()).toBe('POST')
      expect(route.request().postDataJSON()).toEqual({
        request,
        decision: choice,
      })
      return route.fulfill({ json: { redirectTo: callback } })
    })
    await page.route(callback, (route) => route.fulfill({ body: 'Callback' }))
    await page.goto(consentPath)
    const write = page.getByRole('checkbox', {
      name: 'Allow changes to the library',
    })
    await expect(write).toBeVisible()
    await expect(write).not.toBeChecked()
    if (choice === 'write') await write.check()
    await page
      .getByRole('button', {
        name: choice === 'deny' ? 'Decline' : 'Allow access',
      })
      .click()
    await expect(page).toHaveURL(callback)
  })
}
