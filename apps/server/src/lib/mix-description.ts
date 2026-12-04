/** The station's searchable tracklist representation, including incomplete credits. */
export function lotRadioTracklistText(
  tracklist:
    | readonly ({ artist?: string | null; title?: string | null } | null)[]
    | null
    | undefined,
) {
  return (tracklist ?? [])
    .map((track) =>
      [track?.artist?.trim(), track?.title?.trim()].filter(Boolean).join(' - '),
    )
    .filter(Boolean)
    .join('\n')
}

/** Older index-only imports stored the tracklist in the description column. */
export function lotRadioAbout(
  stored: string,
  tracklist: string,
  sessionDescription?: string,
) {
  if (sessionDescription) return sessionDescription
  if (!tracklist) return stored
  const paragraphs = stored.split('\n\n')
  const last = paragraphs.pop() ?? ''
  const linked = new Map<string, number>()
  for (const line of tracklist.split('\n'))
    linked.set(line, (linked.get(line) ?? 0) + 1)
  const remaining = last.split('\n').filter((line) => {
    const count = linked.get(line) ?? 0
    if (!count) return true
    linked.set(line, count - 1)
    return false
  })
  return [...paragraphs, remaining.join('\n')].filter(Boolean).join('\n\n')
}

/** Replace only a known prose prefix and leave the tracklist suffix byte for byte. */
export function replaceMixDescription(
  next: string,
  stored: string,
  previous: string | null,
) {
  if (!next || stored === next || stored.startsWith(`${next}\n\n`))
    return stored
  if (stored === previous) return next
  const prefix = `${previous}\n\n`
  const tracklist =
    previous && stored.startsWith(prefix) ? stored.slice(prefix.length) : stored
  return tracklist ? `${next}\n\n${tracklist}` : next
}
