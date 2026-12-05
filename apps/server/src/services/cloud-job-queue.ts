import {
  CloudJobMessageSchema,
  type CloudJobCoordinators,
} from '@/services/cloud-job-contract'
import { processQueuedJobById } from '@/services/jobs'

export interface CloudQueueMessage {
  body: unknown
  ack(): void
  retry(options: { delaySeconds: number }): void
}

// Call inside the invocation's DB context. Infrastructure redelivery never
// reruns a running/terminal job; expired claims are recovered by the DO alarm.
export async function consumeCloudJobMessage(
  message: CloudQueueMessage,
  coordinators: CloudJobCoordinators,
): Promise<void> {
  const parsed = CloudJobMessageSchema.safeParse(message.body)
  if (!parsed.success) {
    message.ack()
    return
  }
  const body = parsed.data
  const coordinator = coordinators.getByName(body.provider)
  try {
    if (!(await coordinator.begin(body))) {
      message.ack()
      return
    }
    let interrupted = false
    try {
      await processQueuedJobById(body.jobId, body.provider, {
        canContinue: async () => (await coordinator.activeUntil(body)) !== null,
        activeUntil: () => coordinator.activeUntil(body),
        recordOutcome: (outcome) => coordinator.recordOutcome(body, outcome),
      })
    } catch {
      // processJob has already awaited all provider I/O before rejecting.
      // Only the coordinator can recover this exact slot after an error.
      interrupted = true
    }
    // Releasing the slot wakes dispatch, including for the same job if its
    // checkpoint and queued status committed before this invocation ended.
    await coordinator.finish(body, interrupted)
    message.ack()
  } catch {
    message.retry({ delaySeconds: 30 })
  }
}
