import type { z } from 'zod'
import { PersonSummarySchema } from '@repo/schemas/creators'
import { pageItems, type PlaceholderKind } from '../detail-placeholder'

/**
 * A person's People row without its counts and roles: the table counts only
 * the films its library scope reads, while the detail counts every known
 * film, so those depend on the request.
 */
const PersonPlaceholderSchema = PersonSummarySchema.pick({
  id: true,
  name: true,
  inLibrary: true,
})
export type PersonPlaceholder = z.infer<typeof PersonPlaceholderSchema>

/** Where a person's row is cached: the People table's pages. */
export const personPlaceholder: PlaceholderKind<PersonPlaceholder> = {
  resource: 'person',
  schema: PersonPlaceholderSchema,
  sources: [{ queryKey: ['people'], rows: pageItems }],
}
