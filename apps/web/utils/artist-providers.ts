import {
  ArtistProfileProviderSchema,
  ArtistEnrichmentInputSchema,
  type ArtistProviderId,
} from '@repo/schemas/artist-profiles'
import type { MatchChoice } from '@repo/schemas/match-decisions'
import { JobSchema } from '@repo/schemas/job'
import { fetchApiData } from './api'
import type { ProviderSummary } from '@repo/schemas/provider'

const builtinLabels = {
  spotify: 'Spotify',
  musicbrainz: 'MusicBrainz',
  discogs: 'Discogs',
  lastfm: 'Last.fm',
}

export function queueArtistRefresh(
  apiBaseUrl: string,
  id: string,
  provider: ArtistProviderId,
  providerArtistId?: string,
  match?: MatchChoice,
) {
  return fetchApiData(
    apiBaseUrl,
    `/api/v1/artists/${encodeURIComponent(id)}/enrichment`,
    JobSchema,
    {
      method: 'POST',
      body: JSON.stringify(
        ArtistEnrichmentInputSchema.parse({
          provider,
          providerArtistId,
          match,
        }),
      ),
    },
  )
}

/** Older catalog responses omit the capability for the built-in providers. */
export function supportsArtistEnrichment(provider: ProviderSummary) {
  return (
    provider.supportsArtistEnrichment ??
    ArtistProfileProviderSchema.safeParse(provider.id).success
  )
}

export function artistProviderLabel(
  provider: string,
  catalog: readonly ProviderSummary[] | undefined,
) {
  const configured = catalog?.find(({ id }) => id === provider)
  if (configured) return configured.displayName
  const builtin = ArtistProfileProviderSchema.safeParse(provider)
  return builtin.success ? builtinLabels[builtin.data] : provider
}
