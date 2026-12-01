import type { ReactNode } from 'react'
import { z } from 'zod'
import { AlbumProviderDetailUrlSchema } from '@repo/schemas/album-provider-details'
import { JsonValueSchema, type JsonValue } from '@repo/schemas/common'
import { KeyValues } from '@repo/ui/components/ds/facts'
import { formatTrackLength } from '@repo/ui/lib/format'

export const CoreSectionPageSchema = z.object({
  index: z.object({ sections: z.record(z.string(), z.int().nonnegative()) }),
  section: z.string(),
  items: z.array(JsonValueSchema),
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
  const label = Object.hasOwn(sectionLabels, section)
    ? sectionLabels[section]
    : undefined
  return label ?? fieldLabel(section)
}

const fieldLabels: Record<string, string> = {
  asin: 'ASIN',
  cdtoc: 'CD table of contents',
  discid: 'Disc ID',
  entity0: 'First relationship entity',
  entity1: 'Second relationship entity',
  gid: 'MusicBrainz ID',
  id: 'ID',
  info_url: 'Information URL',
  isrc: 'ISRC',
  joinphrase: 'Join phrase',
  raw: 'Source row',
  resource: 'URL',
  table: 'Source table',
  url: 'URL',
}

function fieldLabel(key: string) {
  const label = Object.hasOwn(fieldLabels, key) ? fieldLabels[key] : undefined
  if (label) return label
  const words = key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\bid(s)?\b/gi, (_, plural) => (plural ? 'IDs' : 'ID'))
    .trim()
  return words
    ? words.charAt(0).toUpperCase() + words.slice(1)
    : 'Unnamed field'
}

function field(value: JsonValue | undefined, key: string) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value[key]
    : undefined
}

function text(value: JsonValue | undefined) {
  return typeof value === 'string' && value ? value : undefined
}

function named(item: JsonValue, key: string) {
  return text(field(field(item, key), 'name'))
}

function sourceTitle(section: string, item: JsonValue) {
  const raw = field(item, 'raw')
  const name = text(field(raw, 'name'))
  switch (section) {
    case 'identity':
    case 'aliases':
      return name
    case 'editions':
      return text(field(item, 'title')) ?? name
    case 'types':
      return named(item, 'type')
    case 'credits':
      return name ?? named(item, 'artist')
    case 'labels':
      return named(item, 'label')
    case 'media':
      return [named(item, 'format'), name].filter(Boolean).join(' · ')
    case 'tracks': {
      const length = field(raw, 'length')
      return [
        name,
        typeof length === 'number' ? formatTrackLength(length) : null,
      ]
        .filter(Boolean)
        .join(' · ')
    }
    case 'dates': {
      const date = ['date_year', 'date_month', 'date_day'].map((key) =>
        field(raw, key),
      )
      const [year, month, day] = date
      return typeof year === 'number'
        ? [year, month, ...(month == null ? [] : [day])]
            .flatMap((part, index) =>
              typeof part === 'number'
                ? [String(part).padStart(index === 0 ? 4 : 2, '0')]
                : [],
            )
            .join('-')
        : undefined
    }
    case 'relationships': {
      const endpoint =
        field(item, 'direction') === 'backward' ? 'entity0' : 'entity1'
      return [named(item, 'type'), named(item, endpoint)]
        .filter(Boolean)
        .join(' · ')
    }
    case 'tags':
      return named(item, 'tag')
  }
}

type SourceFact = { label: string; value: ReactNode }

function sourceFacts(
  value: JsonValue,
  path: string[] = [],
  key?: string,
): SourceFact[] {
  const label = path.join(' · ') || 'Value'
  if (value !== null && typeof value === 'object') {
    const facts = Array.isArray(value)
      ? value.flatMap((entry, index) =>
          sourceFacts(entry, [...path, String(index + 1)], key),
        )
      : Object.entries(value).flatMap(([child, entry]) =>
          sourceFacts(entry, [...path, fieldLabel(child)], child),
        )
    if (facts.length) return facts
    return [{ label, value: Array.isArray(value) ? 'None' : '–' }]
  }
  const url =
    key === 'url' || key === 'resource' || key === 'info_url'
      ? AlbumProviderDetailUrlSchema.safeParse(value).data
      : undefined
  const display =
    typeof value === 'boolean'
      ? value
        ? 'Yes'
        : 'No'
      : value === null || value === ''
        ? '–'
        : String(value)
  return [
    {
      label,
      value: url ? (
        <a
          className="data-wrap"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {url}
        </a>
      ) : (
        <span className="data-prose">{display}</span>
      ),
    },
  ]
}

function CoreSourceRecord({
  title,
  value,
}: {
  title?: string
  value: JsonValue
}) {
  const fragment = field(value, 'fragment')
  const row = field(fragment, 'item')
  const part = field(fragment, 'part')
  const parts = field(fragment, 'parts')
  const fragmentText = text(field(value, 'text'))
  if (
    typeof row === 'number' &&
    typeof part === 'number' &&
    typeof parts === 'number' &&
    fragmentText
  ) {
    return (
      <div className="data-stack">
        <strong>
          Source row {row} · Part {part} of {parts}
        </strong>
        <p className="data-prose">{fragmentText}</p>
      </div>
    )
  }
  return (
    <div className="data-stack">
      {title && <strong className="data-wrap">{title}</strong>}
      <div className="data-wrap">
        <KeyValues items={sourceFacts(value)} />
      </div>
    </div>
  )
}

export function CoreReferenceFacts({ record }: { record: JsonValue }) {
  return (
    <div className="data-stack" aria-label="Reference record" role="region">
      <CoreSourceRecord value={record} />
    </div>
  )
}

export function CoreSectionFacts({
  section,
  items,
}: {
  section: string
  items: JsonValue[]
}) {
  if (!items.length) return null
  return (
    <div
      className="data-stack"
      aria-label={coreSectionLabel(section)}
      role="region"
    >
      {items.map((item, index) => (
        <CoreSourceRecord
          key={index}
          title={sourceTitle(section, item)}
          value={item}
        />
      ))}
    </div>
  )
}
