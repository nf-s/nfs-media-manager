import type { AppearanceSubject } from '@repo/schemas/appearances'

/** The cache key of an item's Appears in list. */
export function itemAppearancesKey(subject: AppearanceSubject, id: string) {
  return ['item-appearances', subject, id]
}
