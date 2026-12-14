import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod'
import { TIDAL_SIMILAR_TRACK_LIMIT } from '@repo/schemas/tidal'

export const TidalSaveMessageSchema = z
  .object({
    type: z.literal('tidal-similar-save'),
    jobId: z.string().min(1).max(200),
    offset: z.number().int().min(0).max(TIDAL_SIMILAR_TRACK_LIMIT),
  })
  .strict()
export type TidalSaveMessage = z.infer<typeof TidalSaveMessageSchema>

export interface RuntimeQueue {
  send(
    message: { type: 'import'; importId: string } | TidalSaveMessage,
    options?: { delaySeconds: number },
  ): Promise<void>
}

const queues = new AsyncLocalStorage<RuntimeQueue>()

export function cloudQueue(): RuntimeQueue | undefined {
  return queues.getStore()
}

export function withCloudQueue<T>(queue: RuntimeQueue, execute: () => T): T {
  return queues.run(queue, execute)
}
