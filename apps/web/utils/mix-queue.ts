import { z } from 'zod'
import { MixSubscriptionItemSchema } from '@repo/schemas/subscriptions'
import { mixRecording } from './mix-recording'

export type MixItem = z.infer<typeof MixSubscriptionItemSchema>

const QueueMix = MixSubscriptionItemSchema.pick({
  id: true,
  type: true,
  title: true,
  sourceTitle: true,
  audioUrl: true,
  url: true,
}).refine((mix) => mixRecording(mix) !== null && /^https?:\/\//i.test(mix.url))

const Entry = z.object({ key: z.string().min(1), mix: QueueMix })
export type MixEntry = z.infer<typeof Entry>
const Queue = z.object({
  current: Entry.nullable(),
  upcoming: z.array(Entry),
  position: z.number().finite().nonnegative(),
  visible: z.boolean(),
})
export type MixQueue = z.infer<typeof Queue>

export function emptyMixQueue(): MixQueue {
  return { current: null, upcoming: [], position: 0, visible: false }
}

export function makeMixEntry(item: MixItem): MixEntry | null {
  const parsed = QueueMix.safeParse(item)
  return parsed.success ? { key: mixEntryKey(), mix: parsed.data } : null
}

/** A queue occurrence is local to this tab, including on an HTTP LAN preview. */
export function mixEntryKey() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-')
}

export function nextMix(
  queue: MixQueue,
  key = queue.upcoming[0]?.key,
): MixQueue {
  const current = queue.upcoming.find((entry) => entry.key === key)
  if (!current) return emptyMixQueue()
  return {
    current,
    upcoming: queue.upcoming.filter((entry) => entry.key !== key),
    position: 0,
    visible: true,
  }
}

const storedQueue = z.object({ owner: z.string(), queue: Queue })
const storageKey = 'media-manager:mix-queue'

export function readMixQueue(owner: string) {
  try {
    const saved = storedQueue.safeParse(
      JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'),
    )
    if (saved.success && saved.data.owner === owner) return saved.data.queue
  } catch {
    // Playback also works with session storage disabled.
  }
  return emptyMixQueue()
}

export function saveMixQueue(owner: string, queue: MixQueue) {
  try {
    if (queue.current || queue.upcoming.length)
      sessionStorage.setItem(storageKey, JSON.stringify({ owner, queue }))
    else sessionStorage.removeItem(storageKey)
  } catch {
    // Keep the queue in this page when the browser cannot save it.
  }
}
