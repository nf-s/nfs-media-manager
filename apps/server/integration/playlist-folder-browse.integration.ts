import { beforeAll, expect, it, vi } from 'vitest'
import {
  PLAYLIST_FOLDER_FILTER_FIELD,
  type BrowseFilter,
  type LibraryPlaylistLibrary,
  type LibraryPlaylistView,
} from '@repo/schemas/browse'
import { AlbumQuerySchema, FilmQuerySchema } from '@repo/schemas/media'
import { SubscriptionItemQuerySchema } from '@repo/schemas/subscriptions'
import {
  PlaylistBrowseQuerySchema,
  TrackQuerySchema,
} from '@repo/schemas/tracks'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { database, pool, sharedBlocksOf } = createTrackPerformanceFixture()
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))
vi.mock('@/plugins/registry', () => ({
  listLoadedScrapePlugins: async () => [],
}))

const channel = 'UCsynthetic0000000000000'
const show = 'nts.synthetic-folder'
const folder = (value: string, mode?: BrowseFilter['mode']): BrowseFilter => ({
  field: PLAYLIST_FOLDER_FILTER_FIELD,
  value,
  mode,
})
const title = (value: string, mode?: BrowseFilter['mode']): BrowseFilter => ({
  field: 'title',
  value,
  mode,
})
const filtersParam = (...filters: BrowseFilter[]) => JSON.stringify(filters)

async function addSmart(
  library: LibraryPlaylistLibrary,
  id: string,
  folderId: string,
  view: LibraryPlaylistView,
) {
  await pool.query(
    `insert into library_playlist (id, library, type, name, view)
      values ($1, $2, 'smart', $1, $3)`,
    [id, library, view],
  )
  await pool.query(
    `insert into playlist_folder_member (library, folder_id, playlist_id, origin)
      values ($1, $2, $3, 'library')`,
    [library, folderId, id],
  )
}

beforeAll(async () => {
  await pool.query(`
    insert into media_item (id, slug, media_type, title)
      values ('film-1', 'film-1', 'film', 'Fixture film 1'),
        ('film-2', 'film-2', 'film', 'Fixture film 2'),
        ('film-3', 'film-3', 'film', 'Fixture film 3');
    insert into film (media_item_id) select id from media_item where media_type = 'film';
    insert into subscription_source (id, type, title)
      values ('${channel}', 'youtube', 'Fixture channel'), ('${show}', 'nts', 'Fixture show');
    insert into subscription_item (id, source_id, type, title, published_at, search)
      select item.id, item.source_id, item.type, item.title, '2026-01-01', to_tsvector('simple', item.title)
      from (values
        ('synthfold01', '${channel}', 'youtube', 'Fixture video 1'),
        ('synthfold02', '${channel}', 'youtube', 'Fixture video 2'),
        ('synthfold03', '${channel}', 'youtube', 'Fixture video 3'),
        ('${show}-1', '${show}', 'nts', 'Fixture mix 1'),
        ('${show}-2', '${show}', 'nts', 'Fixture mix 2'),
        ('${show}-3', '${show}', 'nts', 'Fixture mix 3')
      ) item(id, source_id, type, title);
    insert into playlist_folder (id, library, name, parent_id) values
      ('tracks-root', 'tracks', 'Root', null),
      ('tracks-child', 'tracks', 'Child', 'tracks-root'),
      ('tracks-nested', 'tracks', 'Nested', null),
      ('tracks-large', 'tracks', 'Large', null),
      ('tracks-grouped', 'tracks', 'Grouped', null),
      ('tracks-grouped-all', 'tracks', 'All grouped', null),
      ('tracks-cycle', 'tracks', 'Cycle', null),
      ('albums-root', 'albums', 'Root', null),
      ('films-root', 'films', 'Root', null),
      ('films-rated', 'films', 'Rated', null),
      ('subscriptions-root', 'subscriptions', 'Root', null),
      ('mixes-root', 'mixes', 'Root', null);
    insert into library_playlist (id, library, type, name, deleted_at) values
      ('tracks-normal', 'tracks', 'playlist', 'Stored tracks', null),
      ('tracks-deleted', 'tracks', 'playlist', 'Deleted', now()),
      ('tracks-empty', 'tracks', 'playlist', 'Empty', null),
      ('tracks-grouped-normal', 'tracks', 'playlist', 'Grouped overlap', null),
      ('albums-normal', 'albums', 'playlist', 'Stored albums', null),
      ('films-normal', 'films', 'playlist', 'Stored films', null),
      ('subscriptions-normal', 'subscriptions', 'playlist', 'Stored videos', null),
      ('mixes-normal', 'mixes', 'playlist', 'Stored mixes', null);
    insert into library_playlist_entry
      (id, playlist_id, position, media_item_id, subscription_item_id, removed_batch_id, removed_at, batch_id)
    values
      ('tracks-entry1', 'tracks-normal', 1, 'track-3', null, null, null, 'fixture'),
      ('tracks-entry2', 'tracks-normal', 2, 'track-3', null, null, null, 'fixture'),
      ('tracks-entry3', 'tracks-normal', 3, 'track-5', null, null, null, 'fixture'),
      ('tracks-entry4', 'tracks-normal', 4, 'track-8', null, 'removed', now(), 'fixture'),
      ('tracks-entry5', 'tracks-deleted', 1, 'track-9', null, null, null, 'fixture'),
      ('tracks-entry6', 'tracks-grouped-normal', 1, 'track-7', null, null, null, 'fixture'),
      ('albums-entry', 'albums-normal', 1, 'album-1', null, null, null, 'fixture'),
      ('films-entry', 'films-normal', 1, 'film-1', null, null, null, 'fixture'),
      ('subs-entry', 'subscriptions-normal', 1, null, 'synthfold01', null, null, 'fixture'),
      ('mixes-entry', 'mixes-normal', 1, null, '${show}-1', null, null, 'fixture');
    insert into playlist (id, name, kind, source, catalog_provider, added_to_library) values
      ('stored-import', 'Stored import', 'playlist', 'spotify', null, true),
      ('saved-public', 'Saved public snapshot', 'playlist', null, 'soundcharts', true),
      ('outside-public', 'Outside public snapshot', 'playlist', null, 'soundcharts', false);
    insert into playlist_item (playlist_id, media_item_id, position) values
      ('stored-import', 'track-5', 1), ('stored-import', 'track-7', 2);
    insert into catalog_observation (id, target_kind, target_id, provider, operation,
      subject_kind, subject_id, relationship_role, position, details) values
      ('public-snapshot', 'playlist', 'saved-public', 'soundcharts', 'playlist-contents',
        null, null, 'playlist_snapshot', null, '{"version":"fixture","complete":true,"total":1}'),
      ('public-entry', 'playlist-entry', 'fixture-0', 'soundcharts', 'playlist-contents',
        'playlist', 'saved-public', 'playlist_entry', 1, '{"version":"fixture","trackId":"track-6"}');
    insert into playlist_folder_member (library, folder_id, playlist_id, origin) values
      ('tracks', 'tracks-root', 'tracks-normal', 'library'),
      ('tracks', 'tracks-root', 'tracks-deleted', 'library'),
      ('tracks', 'tracks-child', 'tracks-empty', 'library'),
      ('tracks', 'tracks-child', 'stored-import', 'imported'),
      ('tracks', 'tracks-child', 'saved-public', 'imported'),
      ('tracks', 'tracks-root', 'outside-public', 'imported'),
      ('tracks', 'tracks-grouped', 'tracks-grouped-normal', 'library'),
      ('albums', 'albums-root', 'albums-normal', 'library'),
      ('albums', 'albums-root', 'stored-import', 'imported'),
      ('films', 'films-root', 'films-normal', 'library'),
      ('subscriptions', 'subscriptions-root', 'subscriptions-normal', 'library'),
      ('mixes', 'mixes-root', 'mixes-normal', 'library')
  `)
  await addSmart('tracks', 'tracks-smart', 'tracks-child', {
    filters: filtersParam(title('Fixture track 00005')),
    sortBy: 'dateAdded',
    limitResults: '1',
  })
  await addSmart('tracks', 'tracks-smart-nested', 'tracks-nested', {
    filters: filtersParam(folder('tracks-root')),
    sortBy: 'dateAdded',
    limitResults: '2',
  })
  await addSmart('tracks', 'tracks-smart-grouped', 'tracks-grouped', {
    filters: filtersParam(folder('tracks-root')),
    groupRecordings: 'true',
    sortBy: 'title',
    direction: 'desc',
    limitResults: '2',
  })
  await addSmart('tracks', 'tracks-smart-grouped-all', 'tracks-grouped-all', {
    filters: filtersParam(folder('tracks-root')),
    groupRecordings: 'true',
  })
  await addSmart('tracks', 'tracks-smart-cycle', 'tracks-cycle', {
    filters: filtersParam(folder('tracks-cycle', 'required')),
  })
  await addSmart('tracks', 'tracks-smart-large', 'tracks-large', {})
  await addSmart('albums', 'albums-smart', 'albums-root', {
    filters: filtersParam(title('Fixture album 3')),
  })
  await addSmart('films', 'films-smart', 'films-root', {
    filters: filtersParam(title('Fixture film 2')),
  })
  await addSmart('films', 'films-smart-rated', 'films-rated', {
    filters: filtersParam(folder('films-root')),
    ratings: JSON.stringify({ scoredOnly: false }),
    sortBy: 'title',
    direction: 'desc',
    limitResults: '1',
  })
  await addSmart('subscriptions', 'subscriptions-smart', 'subscriptions-root', {
    filters: filtersParam(title('Fixture video 2')),
  })
  await addSmart('mixes', 'mixes-smart', 'mixes-root', {
    filters: filtersParam(title('Fixture mix 2')),
  })
})

async function browse(
  library: LibraryPlaylistLibrary,
  filters: BrowseFilter[],
  options: Record<string, unknown> = {},
) {
  const input = {
    sortBy: 'title',
    direction: 'asc',
    size: 10,
    ...options,
    filters: filtersParam(...filters),
  }
  if (library === 'subscriptions' || library === 'mixes') {
    const { countSubscriptionBrowseItems, listSubscriptionBrowsePage } =
      await import('@/services/subscription-library')
    const query = SubscriptionItemQuerySchema.parse({ ...input, library })
    const page = await listSubscriptionBrowsePage(query)
    const { totalCount } = await countSubscriptionBrowseItems(query)
    return { ids: page.items.map((item) => item.id), count: totalCount }
  }
  const { queryBrowseCount, queryBrowsePageIds } =
    await import('@/services/browse')
  const type =
    library === 'tracks' ? 'track' : library === 'albums' ? 'album' : 'film'
  const schema =
    type === 'track'
      ? TrackQuerySchema
      : type === 'album'
        ? AlbumQuerySchema
        : FilmQuerySchema
  const query = schema.parse(input)
  const page = await queryBrowsePageIds(type, query)
  const { totalCount } = await queryBrowseCount(type, query)
  return { ids: page.ids, count: totalCount }
}

const cases = [
  {
    library: 'tracks',
    expected: ['track-3', 'track-18005', 'track-5', 'track-6', 'track-7'],
    extraTitle: 'Fixture track 10000',
    extraId: 'track-10000',
  },
  {
    library: 'albums',
    expected: ['album-1', 'album-3', 'album-6', 'album-8'],
    extraTitle: 'Fixture album 9',
    extraId: 'album-9',
  },
  {
    library: 'films',
    expected: ['film-1', 'film-2'],
    extraTitle: 'Fixture film 3',
    extraId: 'film-3',
  },
  {
    library: 'subscriptions',
    expected: ['synthfold01', 'synthfold02'],
    extraTitle: 'Fixture video 3',
    extraId: 'synthfold03',
  },
  {
    library: 'mixes',
    expected: [`${show}-1`, `${show}-2`],
    extraTitle: 'Fixture mix 3',
    extraId: `${show}-3`,
  },
] satisfies {
  library: LibraryPlaylistLibrary
  expected: string[]
  extraTitle: string
  extraId: string
}[]

it.each(cases)(
  'applies folder chip modes, paging and count in $library',
  async ({ library, expected, extraTitle, extraId }) => {
    const folderId = `${library}-root`
    const { readPlaylistFolderEvidence } =
      await import('@/services/playlist-folder-members')
    const evidence = await readPlaylistFolderEvidence(library, folderId)
    expect(evidence.itemCount).toBe(expected.length)
    expect(evidence.entryCount).toBe(library === 'tracks' ? 7 : expected.length)
    expect(await browse(library, [folder(folderId, 'required')])).toEqual({
      ids: expected,
      count: expected.length,
    })
    expect(
      await browse(library, [folder(folderId), title(extraTitle)]),
    ).toEqual({ ids: [...expected, extraId], count: expected.length + 1 })
    expect(
      await browse(library, [folder(folderId, 'exclude'), title(extraTitle)]),
    ).toEqual({ ids: [extraId], count: 1 })
    expect(
      await browse(library, [folder(folderId, 'required'), title(extraTitle)]),
    ).toEqual({ ids: [], count: 0 })
    expect(
      await browse(library, [folder(folderId)], { page: 2, size: 1 }),
    ).toEqual({ ids: expected.slice(1, 2), count: expected.length })
  },
)

it('combines descendant membership, follows a saved folder reference, and respects an ordered result cap', async () => {
  expect(
    await browse('tracks', [folder('tracks-child')], {
      sortBy: 'dateAdded',
      direction: 'desc',
    }),
  ).toEqual({ ids: ['track-18005', 'track-7', 'track-6', 'track-5'], count: 4 })
  expect(
    await browse('tracks', [folder('tracks-nested')], {
      sortBy: 'dateAdded',
      direction: 'desc',
      limitResults: 1,
    }),
  ).toEqual({ ids: ['track-18005'], count: 1 })
  expect(await browse('films', [folder('films-rated')])).toEqual({
    ids: ['film-2'],
    count: 1,
  })
  expect(await browse('albums', [folder('tracks-root', 'required')])).toEqual({
    ids: [],
    count: 0,
  })
  expect(await browse('tracks', [folder('tracks-cycle', 'required')])).toEqual({
    ids: [],
    count: 0,
  })
})

it('counts playlist occurrences separately from distinct folder items', async () => {
  const { readPlaylistFolderEvidence } =
    await import('@/services/playlist-folder-members')
  expect(await readPlaylistFolderEvidence('albums', 'tracks-root')).toEqual({
    itemCount: 0,
    entryCount: 0,
    playlists: [],
  })
  expect(
    await readPlaylistFolderEvidence('tracks', 'tracks-cycle'),
  ).toMatchObject({
    itemCount: 0,
    entryCount: 0,
    playlists: [{ playlistId: 'tracks-smart-cycle', itemCount: 0 }],
  })
  const evidence = await readPlaylistFolderEvidence('tracks', 'tracks-root')
  expect(evidence.itemCount).toBe(5)
  expect(evidence.entryCount).toBe(7)
  expect(
    evidence.playlists.map(({ playlistId, itemCount }) => [
      playlistId,
      itemCount,
    ]),
  ).toEqual([
    ['tracks-empty', 0],
    ['saved-public', 1],
    ['stored-import', 2],
    ['tracks-normal', 2],
    ['tracks-smart', 1],
  ])
  const grouped = await readPlaylistFolderEvidence('tracks', 'tracks-grouped')
  expect(grouped.itemCount).toBe(2)
  expect(grouped.entryCount).toBe(3)
  expect(grouped.playlists.map(({ itemCount }) => itemCount)).toEqual([1, 2])
  const groupedAll = await readPlaylistFolderEvidence(
    'tracks',
    'tracks-grouped-all',
  )
  expect(groupedAll.itemCount).toBe(4)
  expect(
    (
      await browse('tracks', [folder('tracks-root')], {
        groupRecordings: 'true',
      })
    ).count,
  ).toBe(4)
})

it('keeps origins separate and recounts saved occurrences after an alias edit', async () => {
  const { readPlaylistFolderEvidence } =
    await import('@/services/playlist-folder-members')
  await pool.query(`
    insert into playlist_folder (id, library, name) values ('aliases', 'tracks', 'Aliases');
    insert into library_playlist (id, library, type, name) values ('shared', 'tracks', 'playlist', 'Local');
    insert into playlist (id, name, kind, catalog_provider, added_to_library)
      values ('shared', 'Imported', 'playlist', 'soundcharts', true);
    insert into playlist_folder_member (library, folder_id, playlist_id, origin)
      values ('tracks', 'aliases', 'shared', 'library'), ('tracks', 'aliases', 'shared', 'imported');
    insert into catalog_media_alias (alias_id, media_item_id) values ('old-track', 'track-3');
    insert into catalog_observation (id, target_kind, target_id, provider, operation,
      subject_kind, subject_id, relationship_role, position, details) values
      ('shared-list', 'playlist', 'shared', 'soundcharts', 'playlist-contents',
        null, null, 'playlist_snapshot', null, '{"version":"shared","complete":true,"total":2}'),
      ('shared-first', 'playlist-entry', 'shared-1', 'soundcharts', 'playlist-contents',
        'playlist', 'shared', 'playlist_entry', 1, '{"version":"shared","trackId":"old-track"}'),
      ('shared-second', 'playlist-entry', 'shared-2', 'soundcharts', 'playlist-contents',
        'playlist', 'shared', 'playlist_entry', 2, '{"version":"shared","trackId":"track-3"}');
  `)
  for (const count of [1, 2]) {
    if (count === 2)
      await pool.query(
        `update catalog_media_alias set media_item_id = 'track-5' where alias_id = 'old-track'`,
      )
    expect(await readPlaylistFolderEvidence('tracks', 'aliases')).toMatchObject(
      {
        itemCount: count,
        entryCount: 2,
        playlists: [
          { origin: 'imported', itemCount: count },
          { origin: 'library', itemCount: 0 },
        ],
      },
    )
  }
})

it('returns rank selections from folder results across media and subscription Browse', async () => {
  const { queryBrowsePositions } = await import('@/services/browse')
  const { selectionPositions } = await import('@/lib/browse-selection')
  const { querySubscriptionBrowseSelectionRows } =
    await import('@/services/subscription-library')
  const tracks = TrackQuerySchema.parse({
    sortBy: 'dateAdded',
    direction: 'desc',
    filters: filtersParam(folder('tracks-root')),
  })
  expect(
    (await queryBrowsePositions('track', tracks, [0, 3])).map(({ id }) => id),
  ).toEqual(['track-18005', 'track-5'])
  const mixes = SubscriptionItemQuerySchema.parse({
    library: 'mixes',
    sortBy: 'title',
    direction: 'asc',
    filters: filtersParam(folder('mixes-root')),
  })
  expect(
    await querySubscriptionBrowseSelectionRows(
      mixes,
      selectionPositions([[1, 1]]),
    ),
  ).toEqual([{ id: `${show}-2`, position: 1 }])
})

it('lists and counts a smart folder past the selection limit', async () => {
  const { readPlaylistFolderEvidence } =
    await import('@/services/playlist-folder-members')
  const evidence = await readPlaylistFolderEvidence('tracks', 'tracks-large')
  expect(evidence.itemCount).toBe(20_000)
  expect(evidence.entryCount).toBe(20_000)
  const deepPage = { page: 1001, size: 10 }
  const expected = await browse('tracks', [], deepPage)
  expect(expected.ids).toHaveLength(10)
  expect(await browse('tracks', [folder('tracks-large')], deepPage)).toEqual(
    expected,
  )
})

it('includes saved public entries in the directory count, kind and count filter', async () => {
  const { listPlaylistBrowsePage } =
    await import('@/services/playlist-directory')
  const result = await listPlaylistBrowsePage(
    PlaylistBrowseQuerySchema.parse({
      library: 'tracks',
      q: 'Saved public snapshot',
      sortBy: 'count',
      columnRanges: JSON.stringify({ count: { min: 1 } }),
    }),
  )
  expect(result.items).toEqual([
    expect.objectContaining({
      id: 'saved-public',
      inLibrary: true,
      source: null,
      trackCount: 1,
      itemCount: 1,
    }),
  ])
})

it('filters saved public playlist snapshots by name and suggests distinct members in each library scope', async () => {
  const { listBrowseFacets, browseFacetResult } =
    await import('@/services/browse')
  const playlist = (
    value: string,
    mode?: BrowseFilter['mode'],
  ): BrowseFilter => ({ field: 'playlist', value, mode })
  const saved = 'Saved public snapshot'
  await pool.query(`
    update media_item set in_library = false where id in ('track-12', 'album-13');
    insert into playlist (id, name, kind, source, added_to_library) values
      ('same-name-import', 'Saved public snapshot', 'playlist', 'spotify', true);
    insert into playlist_item (playlist_id, media_item_id, position) values
      ('same-name-import', 'track-6', 1);
  `)
  const oldQuery = { q: 'Sa' }
  // Warm the ordinary facet vocabulary before publishing a different snapshot.
  await listBrowseFacets('track', oldQuery)
  await listBrowseFacets('album', oldQuery)
  await pool.query(`
    insert into catalog_observation (id, target_kind, target_id, provider, operation,
      subject_kind, subject_id, relationship_role, position, details, observed_at) values
      ('public-choice', 'playlist-reader', 'saved-public', 'soundcharts', 'playlist-listing-choice',
        null, null, null, null, '{"explicit":true}', now()),
      ('public-preview', 'playlist', 'saved-public', 'soundcharts', 'playlist-contents',
        null, null, 'playlist_preview', null, '{"version":"preview","complete":false,"total":100}', now() + interval '1 second'),
      ('preview-entry-1', 'playlist-entry', 'preview-0', 'soundcharts', 'playlist-contents',
        'playlist', 'saved-public', 'playlist_entry', 1, '{"version":"preview","trackId":"track-6"}', now()),
      ('preview-entry-2', 'playlist-entry', 'preview-1', 'soundcharts', 'playlist-contents',
        'playlist', 'saved-public', 'playlist_entry', 2, '{"version":"preview","trackId":"track-6"}', now()),
      ('preview-entry-3', 'playlist-entry', 'preview-2', 'soundcharts', 'playlist-contents',
        'playlist', 'saved-public', 'playlist_entry', 3, '{"version":"preview","trackId":"track-12"}', now()),
      ('preview-entry-4', 'playlist-entry', 'preview-3', 'soundcharts', 'playlist-contents',
        'playlist', 'saved-public', 'playlist_entry', 4, '{"version":"preview","trackId":"track-8"}', now()),
      ('other-snapshot', 'playlist', 'saved-public', 'groundsocial', 'playlist-contents',
        null, null, 'playlist_snapshot', null, '{"version":"other","complete":true,"total":1}', now() + interval '2 seconds'),
      ('other-entry', 'playlist-entry', 'other-0', 'groundsocial', 'playlist-contents',
        'playlist', 'saved-public', 'playlist_entry', 1, '{"version":"other","trackId":"track-13"}', now()),
      ('outside-snapshot', 'playlist', 'outside-public', 'soundcharts', 'playlist-contents',
        null, null, 'playlist_snapshot', null, '{"version":"outside","complete":true,"total":1}', now()),
      ('outside-entry', 'playlist-entry', 'outside-0', 'soundcharts', 'playlist-contents',
        'playlist', 'outside-public', 'playlist_entry', 1, '{"version":"outside","trackId":"track-13"}', now());
  `)
  const { getPlaylistMembership, listPlaylistBrowsePage } =
    await import('@/services/playlist-directory')
  const overview = await getPlaylistMembership(
    'saved-public',
    undefined,
    'overview',
  )
  expect(overview.publicVersion).toBe('preview')
  expect(overview.summary.albumCount).toBe(2)
  const directory = await listPlaylistBrowsePage(
    PlaylistBrowseQuerySchema.parse({
      library: 'tracks',
      ids: ['saved-public'],
      sortBy: 'count',
    }),
  )
  expect(directory.items[0]).toMatchObject({
    savedPublic: true,
    trackCount: 4,
    itemCount: 4,
    albumCount: 2,
  })
  const { renderPlaylists } = await import('@/services/device-rows/playlists')
  const device = await renderPlaylists(['saved-public'])
  expect(device.get('saved-public')).toMatchObject({
    item: { savedPublic: true, trackCount: 4 },
    num: {
      tracks: 4,
      albums: 2,
      linkedTracks: overview.summary.linkedTrackCount,
    },
  })
  for (const { library, members, outside, extraTitle, extraId } of [
    {
      library: 'tracks',
      members: ['track-6', 'track-8'],
      outside: 'track-12',
      extraTitle: 'Fixture track 10000',
      extraId: 'track-10000',
    },
    {
      library: 'albums',
      members: ['album-7', 'album-9'],
      outside: 'album-13',
      extraTitle: 'Fixture album 99',
      extraId: 'album-99',
    },
  ] satisfies {
    library: 'tracks' | 'albums'
    members: string[]
    outside: string
    extraTitle: string
    extraId: string
  }[]) {
    expect(
      await browse(library, [playlist(saved.toUpperCase(), 'required')]),
    ).toEqual({ ids: members, count: 2 })
    expect(
      await browse(library, [playlist(saved)], { libraryScope: 'all' }),
    ).toEqual({
      ids: library === 'tracks' ? [...members, outside] : [outside, ...members],
      count: 3,
    })
    expect(
      await browse(library, [playlist(saved)], { libraryScope: 'outside' }),
    ).toEqual({ ids: [outside], count: 1 })
    expect(await browse(library, [playlist(saved), title(extraTitle)])).toEqual(
      { ids: [...members, extraId], count: 3 },
    )
    expect(
      await browse(library, [playlist(saved, 'exclude'), title(extraTitle)]),
    ).toEqual({ ids: [extraId], count: 1 })
    expect(
      await browse(library, [playlist('Outside public snapshot')], {
        libraryScope: 'all',
      }),
    ).toEqual({ ids: [], count: 0 })
    const mediaType = library === 'tracks' ? 'track' : 'album'
    for (const q of [
      'Saved public',
      `${library === 'tracks' ? 'Playlists' : 'Playlist'}: Saved public`,
    ]) {
      const facets = await listBrowseFacets(mediaType, { q })
      expect(facets).toContainEqual(
        expect.objectContaining({ field: 'playlist', value: saved, count: 2 }),
      )
      const allFacets = await listBrowseFacets(mediaType, {
        q,
        libraryScope: 'all',
      })
      expect(allFacets).toContainEqual(
        expect.objectContaining({ field: 'playlist', value: saved, count: 3 }),
      )
    }
  }
  expect(
    await browse('tracks', [playlist(saved)], { groupRecordings: 'true' }),
  ).toEqual({ ids: ['track-6', 'track-8'], count: 2 })
  const { queryBrowsePageIds } = await import('@/services/browse')
  const read = (name: string) =>
    queryBrowsePageIds(
      'track',
      TrackQuerySchema.parse({
        filters: filtersParam(playlist(name, 'required')),
        sortBy: 'title',
        size: 10,
      }),
    )
  const importedBlocks = await sharedBlocksOf(() => read('Stored import'))
  const publicBlocks = await sharedBlocksOf(() => read(saved))
  expect(publicBlocks).toBeLessThan(importedBlocks + 1000)

  // While a replacement vocabulary is pending, an imported overlap that
  // disappears must not be counted again on top of the published total.
  await pool.query(
    "delete from playlist_item where playlist_id = 'same-name-import'",
  )
  const dirty = await browseFacetResult(
    'track',
    { q: saved },
    { allowPublished: true },
  )
  expect(dirty.published).toBe(true)
  expect(dirty.options).toContainEqual(
    expect.objectContaining({ field: 'playlist', value: saved, count: 2 }),
  )
})
