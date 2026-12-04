import { AlbumHttpUrlSchema } from '@repo/schemas/provider-identification'
import type { MixStation, SubscriptionItem } from '@repo/schemas/subscriptions'
import { YoutubeVideoIdSchema, youtubeVideoUrl } from '@repo/schemas/youtube'

type MixItem = Extract<SubscriptionItem, { type: MixStation }>

export type MixRecording = {
  kind: 'mp3' | 'hls' | 'soundcloud' | 'mixcloud' | 'youtube'
  url: string
}

const soundcloudHosts = [
  'soundcloud.com',
  'www.soundcloud.com',
  'm.soundcloud.com',
]
const soundcloudApiHosts = ['api.soundcloud.com', 'api-v2.soundcloud.com']
const mixcloudHosts = ['mixcloud.com', 'www.mixcloud.com']
const youtubeDomains = [
  'youtu.be',
  'youtube.com',
  'youtube-nocookie.com',
  'googlevideo.com',
]
const youtubeHosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com']
const youtubeEmbedHosts = ['youtube-nocookie.com', 'www.youtube-nocookie.com']
const recordingPath = /^\/[^/]+\/[^/]+\/?$/
const soundcloudTrackPath = /^\/tracks\/(?:soundcloud:tracks:)?\d+\/?$/
const soundcloudProfilePath =
  /\/(?:albums|likes|popular-tracks|reposts|sets|tracks)\/?$/

function youtubeRecording(url: URL, hostname: string): MixRecording | null {
  if (url.port) return null
  const { pathname } = url
  let candidate: string | null | undefined
  if (hostname === 'youtu.be') {
    candidate = /^\/([^/]+)\/?$/.exec(pathname)?.[1]
  } else if (youtubeHosts.includes(hostname)) {
    candidate =
      pathname === '/watch'
        ? url.searchParams.get('v')
        : /^\/(?:live|embed)\/([^/]+)\/?$/.exec(pathname)?.[1]
  } else if (youtubeEmbedHosts.includes(hostname)) {
    candidate = /^\/embed\/([^/]+)\/?$/.exec(pathname)?.[1]
  }
  const video = YoutubeVideoIdSchema.safeParse(candidate)
  return video.success
    ? { kind: 'youtube', url: youtubeVideoUrl(video.data) }
    : null
}

export function mixRecording(
  item: Pick<MixItem, 'type' | 'audioUrl'>,
): MixRecording | null {
  const result = AlbumHttpUrlSchema.safeParse(item.audioUrl)
  if (!result.success) return null

  const url = new URL(result.data)
  const { pathname, href } = url
  const hostname = url.hostname.replace(/\.$/, '')

  if (
    youtubeDomains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    )
  ) {
    return item.type === 'rinse' ? youtubeRecording(url, hostname) : null
  }
  if (soundcloudHosts.includes(hostname)) {
    return !url.port &&
      recordingPath.test(pathname) &&
      !soundcloudProfilePath.test(pathname)
      ? { kind: 'soundcloud', url: href }
      : null
  }
  if (soundcloudApiHosts.includes(hostname)) {
    return !url.port && soundcloudTrackPath.test(pathname)
      ? { kind: 'soundcloud', url: href }
      : null
  }
  if (mixcloudHosts.includes(hostname)) {
    return !url.port && recordingPath.test(pathname)
      ? { kind: 'mixcloud', url: href }
      : null
  }
  if (/\.mp3$/i.test(pathname)) return { kind: 'mp3', url: href }
  if (/\.m3u8$/i.test(pathname)) return { kind: 'hls', url: href }
  return null
}
