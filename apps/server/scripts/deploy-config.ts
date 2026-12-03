import { copyFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { experimental_patchConfig } from 'wrangler'
import { musicBrainzLookupServiceId } from './cloud-helpers'

/**
 * The configuration to deploy: `wrangler.jsonc`, or an ignored copy beside it
 * with the MusicBrainz lookup binding when its service ID is supplied. Returns
 * the Wrangler arguments that select it.
 */
export async function deployConfig(
  environment: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const serviceId = musicBrainzLookupServiceId(environment)
  if (!serviceId) return []
  const source = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url))
  const target = fileURLToPath(
    new URL('../wrangler.deploy.jsonc', import.meta.url),
  )
  await copyFile(source, target)
  experimental_patchConfig(
    target,
    {
      vpc_services: [
        { binding: 'MUSICBRAINZ_LOOKUP', service_id: serviceId, remote: true },
      ],
    },
    true,
  )
  return ['--config', target]
}
