export class PinnedSeriesWriteConflict extends Error {
  override name = 'PinnedSeriesWriteConflict'
}

export function isPinnedSeriesWriteConflict(
  message: string | null | undefined,
) {
  return message?.startsWith('PinnedSeriesWriteConflict:') ?? false
}
