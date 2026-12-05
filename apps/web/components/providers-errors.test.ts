import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toast } from '@repo/ui/components/ui/sonner'
import { queryClient } from './providers'

test('one ongoing library update shows a single retry for playback saves across songs', async () => {
  const locked = { statusCode: 503, data: { reason: 'catalog-write-busy' } }
  let busy = true
  const attempts: number[] = []
  for (const song of [1, 2]) {
    await assert.rejects(
      queryClient.fetchQuery({
        queryKey: ['playback-catalog', 'playback', song],
        retry: false,
        queryFn: () => {
          attempts.push(song)
          if (busy) throw locked
          return true
        },
      }),
    )
  }
  const notices = toast
    .getToasts()
    .filter(
      (item) =>
        'title' in item && item.title === 'Could not save playback details.',
    )
  assert.equal(notices.length, 1)
  const [notice] = notices
  assert.ok(notice && 'action' in notice)
  const action = notice.action
  assert.ok(action && typeof action === 'object' && 'onClick' in action)
  busy = false
  await Reflect.apply(action.onClick, action, [])
  assert.deepEqual(attempts, [1, 2, 1, 2])
  queryClient.clear()
})

test('an error without an inline alert produces a single fallback with its cause', async () => {
  const message = 'Fixture request failed.'
  await assert.rejects(
    queryClient.fetchQuery({
      queryKey: ['fixture-error'],
      retry: false,
      queryFn: () => {
        throw new Error(message, { cause: 'Fixture connection closed.' })
      },
    }),
  )
  const receipts = toast
    .getHistory()
    .filter((item) => 'title' in item && item.title === message)
  assert.equal(receipts.length, 1)
  assert.ok(receipts[0] && 'description' in receipts[0])
  assert.equal(receipts[0].description, 'Fixture connection closed.')
  queryClient.clear()
})
