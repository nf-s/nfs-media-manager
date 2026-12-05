import {
  browseSourceQueueChunkSize,
  type BrowseSourcePreviewInput,
  type BrowseSourceQueue,
  type BrowseSourceQueueInput,
} from '@repo/schemas/browse-sources'

/** Submit only the reviewed IDs, preserving one Jobs batch and partial receipts. */
export async function submitBrowseSources(
  request: BrowseSourcePreviewInput,
  sources: BrowseSourceQueueInput['sources'],
  send: (input: BrowseSourceQueueInput) => Promise<BrowseSourceQueue>,
) {
  if (sources.reduce((sum, source) => sum + source.ids.length, 0) > 30_000)
    throw new Error(
      'Selection exceeds 30,000 provider jobs; use a smaller selection',
    )
  if (
    sources.every(
      (source) =>
        source.ids.length <= browseSourceQueueChunkSize(request, source.id),
    )
  )
    return send({ ...request, sources })

  const submission = crypto.randomUUID()
  const result: BrowseSourceQueue = { batchId: '', sources: [], warnings: [] }
  for (const source of sources) {
    const size = browseSourceQueueChunkSize(request, source.id)
    const confirmed: BrowseSourceQueue['sources'][number] = {
      id: source.id,
      ids: [],
      jobIds: [],
    }
    result.sources.push(confirmed)
    for (let start = 0; start < source.ids.length; start += size) {
      const ids = source.ids.slice(start, start + size)
      try {
        const receipt = await send({
          ...request,
          ids: request.action === 'members' ? request.ids : ids,
          submission,
          sources: [{ id: source.id, ids }],
        })
        result.batchId = receipt.batchId
        for (const accepted of receipt.sources) {
          confirmed.ids.push(...accepted.ids)
          confirmed.jobIds.push(...accepted.jobIds)
        }
        result.warnings.push(...receipt.warnings)
        if (receipt.warnings.length) break
      } catch (error) {
        if (!result.batchId) throw error
        result.warnings.push(
          'The next batch could not be confirmed. Check Jobs before retrying.',
        )
        return result
      }
    }
  }
  return result
}
