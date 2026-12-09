import { describe, expect, it } from 'vitest'
import { MediaPluginManifestSchema } from '@repo/media-plugin-sdk'
import { ProviderIconUrlSchema } from '@repo/schemas/provider'

const icon = 'data:image/png;base64,iVBORw0KGgo='

describe('plugin provider icons', () => {
  it('accepts only embedded PNG or WebP images', () => {
    expect(ProviderIconUrlSchema.safeParse(icon).success).toBe(true)
    expect(
      ProviderIconUrlSchema.safeParse('data:image/webp;base64,UklGRg==')
        .success,
    ).toBe(true)
    for (const value of [
      'https://example.com/icon.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png,raw',
      'javascript:alert(1)',
    ])
      expect(ProviderIconUrlSchema.safeParse(value).success, value).toBe(false)
  })

  it('keeps a manifest icon and rejects an unsafe one', () => {
    const manifest = {
      id: 'fixture',
      displayName: 'Fixture',
      description: 'Fixture metadata',
      mediaTypes: ['album'],
      rateLimit: { maxConcurrent: 1, minTimeMs: 1000 },
      secrets: [],
    }
    const parsed = MediaPluginManifestSchema.safeParse({
      ...manifest,
      iconUrl: icon,
    })
    expect(parsed.success && parsed.data.iconUrl).toBe(icon)
    expect(
      MediaPluginManifestSchema.safeParse({
        ...manifest,
        iconUrl: 'https://example.com/icon.png',
      }).success,
    ).toBe(false)
  })
})
