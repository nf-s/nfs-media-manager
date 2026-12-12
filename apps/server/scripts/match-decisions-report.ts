import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

async function main() {
  const [{ db }, { completeMatchDecisionReport }] = await Promise.all([
    import('@/lib/db'),
    import('@/services/match-decisions'),
  ])
  try {
    process.stdout.write(
      JSON.stringify(await completeMatchDecisionReport(), null, 2) + '\n',
    )
  } finally {
    await db.$client.end()
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void main().catch(() => {
    process.stderr.write('Unable to read match decisions.\n')
    process.exitCode = 1
  })
}
