import { z } from 'zod'
import { formatTrackLength } from '@repo/ui/lib/format'

export const CoreSectionPageSchema = z.object({
  index: z.object({ sections: z.record(z.string(), z.int().nonnegative()) }),
  section: z.string(),
  items: z.array(z.unknown()),
})

const sectionLabels: Record<string, string> = {
  identity: 'Release details',
  editions: 'Editions',
  types: 'Release types',
  credits: 'Credits',
  aliases: 'Aliases',
  annotations: 'Annotations',
  relationships: 'Relationships',
  dates: 'Release dates',
  labels: 'Labels',
  media: 'Formats',
  tracks: 'Tracks',
  tags: 'Tags and genres',
  metadata: 'Catalogue metadata',
  discs: 'Disc IDs and indexes',
  identifiers: 'Recording and track identifiers',
  redirects: 'Merged IDs',
}

export function coreSectionLabel(section: string) {
  return (
    sectionLabels[section] ?? section.charAt(0).toUpperCase() + section.slice(1)
  )
}

const named = z.object({ name: z.string().nullish() }).nullish()
const entrySchema = z.object({
  table: z.string().optional(),
  tag: named,
  genres: z.array(z.object({ genre: named })).optional(),
  cdtoc: z.object({ discid: z.string().nullish() }).nullish(),
  raw: z
    .object({
      name: z.string().nullish(),
      number: z.string().nullish(),
      length: z.number().nonnegative().nullish(),
      position: z.int().positive().nullish(),
      date_year: z.int().positive().nullish(),
      date_month: z.int().min(1).max(12).nullish(),
      date_day: z.int().min(1).max(31).nullish(),
      catalog_number: z.string().nullish(),
      gid: z.string().nullish(),
      isrc: z.string().nullish(),
      count: z.number().int().nullish(),
    })
    .optional(),
  text: z.string().nullish(),
  annotation: z.object({ text: z.string().nullish() }).nullish(),
  mediumPosition: z.int().positive().optional(),
  direction: z.enum(['forward', 'backward']).optional(),
  type: named,
  artist: named,
  area: named,
  label: named,
  format: named,
  entity0: named,
  entity1: named,
  country: z.string().nullish(),
})

function sectionFact(section: string, item: unknown) {
  const entry = entrySchema.safeParse(item).data
  if (!entry) return
  const { raw } = entry
  switch (section) {
    case 'tags': {
      const genre = entry.genres
        ?.flatMap((row) => (row.genre?.name ? [row.genre.name] : []))
        .join(', ')
      const name = entry.tag?.name
      if (!name) return
      return {
        label: genre ? 'Genre' : 'Tag',
        value: [
          name,
          genre && genre !== name ? genre : null,
          raw?.count == null ? null : `votes: ${raw.count}`,
        ]
          .filter(Boolean)
          .join(' · '),
      }
    }
    case 'discs':
      return {
        label: entry.cdtoc ? 'Disc ID' : 'Medium',
        value: entry.cdtoc?.discid || raw?.gid,
      }
    case 'redirects':
      return { label: 'Merged MBID', value: raw?.gid }
    case 'identifiers':
      return {
        label: raw?.isrc ? 'ISRC' : 'Merged track MBID',
        value: raw?.isrc || raw?.gid,
      }
    case 'tracks': {
      const number = raw?.number || raw?.position
      const medium = entry.mediumPosition
      const position = [medium, number].filter(Boolean).join('.')
      return {
        label: position ? `Track ${position}` : 'Track',
        value: [
          raw?.name,
          raw?.length == null ? null : formatTrackLength(raw.length),
        ]
          .filter(Boolean)
          .join(' · '),
      }
    }
    case 'credits':
      return { label: 'Artist', value: raw?.name || entry.artist?.name }
    case 'aliases':
      return { label: entry.type?.name || 'Alias', value: raw?.name }
    case 'types':
      return { label: 'Release type', value: entry.type?.name }
    case 'media':
      return {
        label: raw?.position ? `Medium ${raw.position}` : 'Medium',
        value: [entry.format?.name, raw?.name].filter(Boolean).join(' · '),
      }
    case 'labels':
      return {
        label: 'Label',
        value: [entry.label?.name, raw?.catalog_number]
          .filter(Boolean)
          .join(' · '),
      }
    case 'dates': {
      if (!raw?.date_year) return
      const date = [
        raw.date_year,
        raw.date_month,
        ...(raw.date_month ? [raw.date_day] : []),
      ]
        .flatMap((part, index) =>
          part == null ? [] : [String(part).padStart(index === 0 ? 4 : 2, '0')],
        )
        .join('-')
      return {
        label: entry.area?.name || entry.country || 'Release date',
        value: date,
      }
    }
    case 'relationships':
      return {
        label: entry.type?.name || 'Relationship',
        value: (entry.direction === 'backward' ? entry.entity0 : entry.entity1)
          ?.name,
      }
    case 'annotations':
      return {
        label: 'Annotation',
        value: entry.annotation?.text || entry.text,
      }
  }
}

export function CoreSectionFacts({
  section,
  items,
}: {
  section: string
  items: unknown[]
}) {
  const facts = items.flatMap((item) => {
    if (section === 'metadata') {
      const metadata = z
        .object({ raw: z.record(z.string(), z.unknown()) })
        .safeParse(item).data
      return Object.entries(metadata?.raw ?? {}).flatMap(([key, value]) =>
        key !== 'id' &&
        (typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean')
          ? [{ label: key.replaceAll('_', ' '), value: String(value) }]
          : [],
      )
    }
    const fact = sectionFact(section, item)
    return fact?.value ? [fact] : []
  })
  if (!facts.length) return null
  return (
    <ul className="data-picker" aria-label={coreSectionLabel(section)}>
      {facts.map(({ label, value }, index) => (
        <li key={index}>
          <span className="ds-muted">{label}</span>
          <span className="data-prose data-wrap">{value}</span>
        </li>
      ))}
    </ul>
  )
}
