import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MixIdSchema } from '@repo/schemas/subscriptions'

async function main(args: string[]) {
  const id = MixIdSchema.safeParse(args[0])
  if (
    args.length !== 1 ||
    !id.success ||
    !/^(rinse|lotradio)\./.test(id.data)
  ) {
    process.stderr.write(
      'Usage: refresh-mix-metadata.ts <saved Rinse FM or The Lot Radio mix ID>\n',
    )
    process.exitCode = 1
    return
  }
  const [{ db }, { refreshMixMetadata }] = await Promise.all([
    import('@/lib/db'),
    import('@/services/refresh-mix-metadata'),
  ])
  try {
    const result = await refreshMixMetadata(id.data)
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } finally {
    await db.$client.end()
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main(process.argv.slice(2)).catch(() => {
    process.stderr.write(
      'Mix metadata refresh failed. Check the station job for saved responses.\n',
    )
    process.exitCode = 1
  })
}
