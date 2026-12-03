// The Workers VPC binding to the MusicBrainz lookup service. The deploy script
// adds it to the configuration only when its service ID is supplied, so
// `wrangler types` does not see it and it is optional here.
interface CloudflareBindings {
  MUSICBRAINZ_LOOKUP?: Fetcher
}
