import {
  musicBrainzEntityTable,
  musicBrainzLinkedEntityTypes,
  musicBrainzUrlRelationship,
} from './database'

type Index = {
  table: string
  columns: string
  unique?: boolean
  /** Index method when it is not a B-tree. */
  using?: 'hash'
  /** Columns carried in the index so a lookup need not read the table. */
  include?: string
  where?: string
}

const entityTables = musicBrainzLinkedEntityTypes.map(musicBrainzEntityTable)

const indexes: Index[] = [
  ...entityTables.flatMap((table) => [
    { table, columns: 'id', unique: true },
    { table, columns: 'gid', unique: true },
  ]),
  ...entityTables
    .filter((table) => table !== 'genre')
    .map((table) => ({ table: `${table}_gid_redirect`, columns: 'gid' })),
  ...musicBrainzLinkedEntityTypes.flatMap((type) => {
    const relationship = musicBrainzUrlRelationship(type)
    return [
      { table: relationship.table, columns: relationship.entity },
      { table: relationship.table, columns: relationship.url },
    ]
  }),
  ...[
    'artist',
    'label',
    'recording',
    'release',
    'release_group',
    'series',
    'work',
  ].map((table) => ({ table: `${table}_alias`, columns: table })),
  ...[
    'artist',
    'label',
    'recording',
    'release',
    'release_group',
    'series',
    'work',
  ].flatMap((table) => [
    { table: `${table}_tag`, columns: table },
    { table: `${table}_tag`, columns: 'tag' },
  ]),
  ...['artist', 'recording', 'release', 'release_group'].map((table) => ({
    table: `${table}_meta`,
    columns: 'id',
    unique: true,
  })),
  { table: 'url', columns: 'id', unique: true },
  { table: 'url', columns: 'url', using: 'hash' },
  { table: 'link', columns: 'id', unique: true },
  { table: 'link_attribute', columns: 'link' },
  { table: 'link_attribute_text_value', columns: 'link' },
  { table: 'tag', columns: 'id', unique: true },
  { table: 'tag', columns: 'name' },
  { table: 'artist_credit', columns: 'id', unique: true },
  { table: 'artist_credit_name', columns: 'artist_credit' },
  { table: 'artist_credit_name', columns: 'artist' },
  { table: 'release_group', columns: 'artist_credit' },
  { table: 'release_group_secondary_type_join', columns: 'release_group' },
  { table: 'release', columns: 'release_group' },
  { table: 'release', columns: 'artist_credit' },
  {
    table: 'release',
    columns: "(ltrim(barcode, '0'))",
    where: "barcode is not null and barcode <> ''",
  },
  { table: 'release_country', columns: 'release' },
  { table: 'release_unknown_country', columns: 'release' },
  { table: 'release_label', columns: 'release' },
  { table: 'release_label', columns: 'label' },
  { table: 'medium', columns: 'id', unique: true, include: 'release' },
  { table: 'medium', columns: 'release' },
  { table: 'track', columns: 'medium' },
  { table: 'track', columns: 'recording', include: 'medium' },
  // An MBID of unknown type may be a release track's: the track's own, or a
  // merged one, which leads to the track by its row ID.
  { table: 'track', columns: 'gid' },
  { table: 'track', columns: 'id', unique: true, include: 'recording' },
  { table: 'track_gid_redirect', columns: 'gid' },
  { table: 'recording', columns: 'artist_credit' },
  // Name matching reads the credit of every recording with the input's title;
  // this lets it do so without reading the table.
  { table: 'recording', columns: 'id, artist_credit', include: 'gid' },
  { table: 'isrc', columns: 'isrc' },
  { table: 'isrc', columns: 'recording' },
  { table: 'iswc', columns: 'work' },
  // Series parents and ancestors follow `subseries` edges from each child.
  { table: 'l_series_series', columns: 'entity0' },
  { table: 'l_series_series', columns: 'entity1' },
]

/**
 * The indexes the resolver and bulk joins use. The upstream index and
 * constraint files are not applied: this copy is read-only and never edited.
 */
export function musicBrainzLocalIndexes(tables: ReadonlySet<string>) {
  return indexes
    .filter((index) => tables.has(index.table))
    .map((index) => {
      const name = `mm_${index.table}_${index.columns.replace(/\W+/g, '_').replace(/^_|_$/g, '')}`
      return `create ${index.unique ? 'unique ' : ''}index if not exists ${name}
        on musicbrainz.${index.table}${index.using ? ` using ${index.using}` : ''} (${index.columns})${
          index.include ? ` include (${index.include})` : ''
        }${index.where ? ` where ${index.where}` : ''}`
    })
}
