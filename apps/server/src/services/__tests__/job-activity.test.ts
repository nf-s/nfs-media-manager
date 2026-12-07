import { expect, it, vi } from 'vitest'

const execute = vi.hoisted(() => vi.fn())
vi.mock('@/lib/db', () => ({ db: { execute } }))

it('reports a failed status read and returns fresh counts on the next request', async () => {
  const { getJobActivity } = await import('@/services/jobs')
  const idle = {
    queued: 0,
    running: 0,
    failed: 0,
    imports: 0,
    completed: 1,
    completedImports: 0,
    libraries: [],
  }
  const active = { ...idle, queued: 1 }
  const error = new Error('Database unavailable')
  execute
    .mockResolvedValueOnce({ rows: [idle] })
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce({ rows: [active] })

  expect(await getJobActivity()).toEqual(idle)
  await expect(getJobActivity()).rejects.toThrow(error)
  expect(await getJobActivity()).toEqual(active)
  expect(execute).toHaveBeenCalledTimes(3)
})
