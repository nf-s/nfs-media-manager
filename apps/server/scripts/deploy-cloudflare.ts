import { spawn } from 'node:child_process'
import { copyFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { experimental_patchConfig } from 'wrangler'
import { deployVariables, musicBrainzLookupServiceId } from './cloud-helpers'

/**
 * The configuration to deploy: `wrangler.jsonc`, or an ignored copy beside it
 * with the MusicBrainz lookup binding when its service ID is supplied.
 */
async function deployConfig() {
  const serviceId = musicBrainzLookupServiceId()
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

async function main() {
  const config = await deployConfig()
  // Wrangler reads CLOUDFLARE_ACCOUNT_ID itself; extra arguments pass through.
  const child = spawn(
    'wrangler',
    ['deploy', ...config, ...deployVariables(), ...process.argv.slice(2)],
    { stdio: 'inherit' },
  )
  child.once('error', () => {
    process.stderr.write('Wrangler could not be started.\n')
    process.exitCode = 1
  })
  child.once('exit', (code) => {
    process.exitCode = code ?? 1
  })
}

void main().catch(() => {
  process.stderr.write('The deployment configuration could not be prepared.\n')
  process.exitCode = 1
})
