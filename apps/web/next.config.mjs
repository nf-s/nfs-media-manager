import { loadWorkspaceEnv } from './scripts/load-workspace-env.mjs'
import { assertPublicAssetsSafe } from './scripts/check-cloudflare-build.mjs'

if (process.env.WEB_RUNTIME !== 'cloudflare') {
  loadWorkspaceEnv(process.cwd())
}

if (process.env.WEB_RUNTIME === 'cloudflare') {
  await assertPublicAssetsSafe(process.cwd())
  if (process.env.NODE_ENV === 'development') {
    const { initOpenNextCloudflareForDev } =
      await import('@opennextjs/cloudflare')
    await initOpenNextCloudflareForDev()
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@repo/ui', '@repo/schemas', '@repo/library-source'],
  output: 'standalone',
  productionBrowserSourceMaps: false,
  // Keep visited page shells in the tab for as long as fully prefetched
  // links. The query client still controls freshness of the data inside.
  experimental: { staleTimes: { dynamic: 300 } },
}

export default nextConfig
