import { env } from '@/env'
import type { MusicBrainzLocalLookupCarrier } from '@/services/musicbrainz-local/remote'

/**
 * The service binding's URL. Workers VPC sends a request to the service the
 * binding names, whatever the host; the host is only its `Host` header.
 */
const bindingOrigin = 'http://musicbrainz-lookup.internal'

/**
 * How this Worker reaches the MusicBrainz lookup service: through the
 * `MUSICBRAINZ_LOOKUP` Workers VPC binding, else through
 * `MUSICBRAINZ_LOOKUP_URL` behind an Access application. Null, and lookups
 * answer `not-configured`, without the token or either carrier.
 */
export function musicBrainzLookupCarrier(
  bindings: Pick<CloudflareBindings, 'MUSICBRAINZ_LOOKUP'>,
): MusicBrainzLocalLookupCarrier | null {
  const token = env.MUSICBRAINZ_LOOKUP_TOKEN
  if (!token) return null
  const binding = bindings.MUSICBRAINZ_LOOKUP
  if (binding) {
    return (path, init) =>
      binding.fetch(`${bindingOrigin}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
      })
  }
  const url = env.MUSICBRAINZ_LOOKUP_URL
  if (!url) return null
  const clientId = env.MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_ID
  const clientSecret = env.MUSICBRAINZ_LOOKUP_ACCESS_CLIENT_SECRET
  const access: Record<string, string> =
    clientId && clientSecret
      ? {
          'CF-Access-Client-Id': clientId,
          'CF-Access-Client-Secret': clientSecret,
        }
      : {}
  return (path, init) =>
    fetch(new URL(path, url), {
      ...init,
      headers: { ...access, Authorization: `Bearer ${token}` },
      redirect: 'manual',
    })
}
