import { z } from 'zod'
import type { ProviderResponseBody } from '@repo/schemas/provider-response-body'
import { sanitizeProviderResponseBody, scrubText } from './response-archive.js'

export const DISCOGS_API_ORIGIN = 'https://api.discogs.com'
const discogsSite = 'https://www.discogs.com'
const listId = z.number().int().positive().safe()
const listText = z.string().trim().min(1).max(1000)
const albumType = z.enum(['master', 'release'])
const listItemType = z.enum(['master', 'release', 'artist', 'label'])

export const DiscogsListIdentitySchema = z.object({
  id: listId,
  public: z.boolean(),
})
export const DiscogsListSchema = z.object({
  name: listText,
  uri: z.unknown().optional(),
  items: z.array(
    z.union([
      z.object({ type: albumType, id: listId, display_title: listText }),
      z.object({ type: z.enum(['artist', 'label']) }),
    ]),
  ),
})

export function discogsListIdFromApiUrl(url: URL): string | undefined {
  if (
    url.origin !== DISCOGS_API_ORIGIN ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return undefined
  const id = /^\/lists\/([1-9]\d{0,15})$/.exec(url.pathname)?.[1]
  return id && Number.isSafeInteger(Number(id)) ? id : undefined
}

export function discogsListWebUrl(
  uri: unknown,
  id: string,
  secrets: readonly string[] = [],
) {
  if (typeof uri !== 'string' || uri.length > 2048) return undefined
  try {
    const url = new URL(uri)
    const path = /^\/lists\/([^/]+)\/([1-9]\d*)$/.exec(url.pathname)
    const slug = path?.[1] && decodeURIComponent(path[1])
    if (
      url.origin === discogsSite &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      path?.[2] === id &&
      slug &&
      !/[\/\\\p{Cc}\p{Cs}]/u.test(slug) &&
      scrubText(slug, secrets) === slug
    )
      return url.href
  } catch {
    return undefined
  }
  return undefined
}

const responseFields = z.object({
  id: listId.optional().catch(undefined),
  public: z.boolean().optional().catch(undefined),
  name: listText.optional().catch(undefined),
  uri: z.unknown().optional(),
  items: z.array(z.unknown()).optional().catch(undefined),
})
const itemFields = z.object({
  type: listItemType.optional().catch(undefined),
  id: listId.optional().catch(undefined),
  display_title: listText.optional().catch(undefined),
})

export function sanitizeDiscogsListBody(
  body: ProviderResponseBody,
  externalId: string,
  secrets: readonly string[],
): ProviderResponseBody {
  if (body.state !== 'captured') return body
  try {
    const parsed = responseFields.safeParse(JSON.parse(body.text))
    if (!parsed.success) return { state: 'unavailable', reason: 'policy' }
    const { id, public: isPublic, name, uri, items } = parsed.data
    // Preserve the public flag and ID on a rejected response without retaining
    // its list contents. Empty objects preserve the positions of malformed rows.
    const evidence =
      isPublic && String(id) === externalId
        ? {
            name,
            uri: discogsListWebUrl(uri, externalId, secrets),
            items: items?.map((item) => itemFields.safeParse(item).data ?? {}),
          }
        : undefined
    const text = JSON.stringify({ id, public: isPublic, ...evidence })
    return sanitizeProviderResponseBody(
      {
        state: 'captured',
        text,
        redacted: body.redacted || text !== body.text,
      },
      'application/json',
      secrets,
    )
  } catch {
    return { state: 'unavailable', reason: 'redact-failed' }
  }
}
