import { expect, it } from 'vitest'
import { AlbumQuerySchema } from '@repo/schemas/media'
import { TrackQuerySchema } from '@repo/schemas/tracks'
import {
  albumBrowseFields,
  ArchivableBrowseFacetQuerySchema,
  BrowseFacetQuerySchema,
} from '@repo/schemas/browse'
import { openDeviceStore } from './device-store'
import { playlist } from './library-fixtures'
import { fieldsRow } from './media-fixtures'

it('uses the API for public snapshot memberships and matching autocomplete in both music libraries', async () => {
  const device = await openDeviceStore([
    fieldsRow('album', albumBrowseFields),
    {
      entity: 'meta',
      id: 'providers',
      payload: { kind: 'providers', names: [] },
    },
    playlist('public', 'Saved public list', {
      item: { source: null, savedPublic: true },
      extra: { source: 'library' },
    }),
    playlist('old-public', 'Earlier public list', {
      item: { source: null },
      extra: { source: 'library' },
    }),
    playlist('legacy', 'Legacy list', {
      item: { source: null, savedPublic: false },
      extra: { source: 'library' },
    }),
    playlist('imported', 'Imported list'),
  ])
  try {
    for (const value of ['SAVED PUBLIC LIST', 'Earlier public list']) {
      for (const mode of ['required', 'any', 'exclude']) {
        const filters = JSON.stringify([{ field: 'playlist', value, mode }])
        expect(
          await device.source.trackCount(TrackQuerySchema.parse({ filters })),
        ).toEqual({ served: false, reason: 'public-playlist' })
        expect(
          await device.source.albumPage(AlbumQuerySchema.parse({ filters })),
        ).toEqual({ served: false, reason: 'public-playlist' })
      }
    }
    for (const q of [
      'Saved public',
      'Playlists: Saved public',
      'Earlier public',
      '',
    ]) {
      expect(
        await device.source.trackFacets(BrowseFacetQuerySchema.parse({ q })),
      ).toEqual({ served: false, reason: 'public-playlist' })
      expect(
        await device.source.albumFacets(
          ArchivableBrowseFacetQuerySchema.parse({
            q: q.replace('Playlists:', 'Playlist:'),
          }),
        ),
      ).toEqual({ served: false, reason: 'public-playlist' })
    }
    const filters = JSON.stringify([
      { field: 'playlist', value: 'Imported list' },
      { field: 'playlist', value: 'Legacy list' },
    ])
    expect(
      (await device.source.trackCount(TrackQuerySchema.parse({ filters })))
        .served,
    ).toBe(true)
    expect(
      (await device.source.albumPage(AlbumQuerySchema.parse({ filters })))
        .served,
    ).toBe(true)
    expect(
      (
        await device.source.trackFacets(
          BrowseFacetQuerySchema.parse({ q: 'Legacy list' }),
        )
      ).served,
    ).toBe(true)
    expect(
      (
        await device.source.albumFacets(
          ArchivableBrowseFacetQuerySchema.parse({ q: 'Imported list' }),
        )
      ).served,
    ).toBe(true)
  } finally {
    await device.close()
  }
})
