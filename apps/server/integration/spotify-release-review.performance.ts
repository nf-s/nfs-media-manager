import { beforeAll, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { readCatalogMembership } from '@/services/manual-add'
import {
  listSpotifyReleaseReviews,
  readSpotifyReleaseReview,
} from '@/services/spotify-release-review'
import { createTrackPerformanceFixture } from './fixtures/track-performance'

const { pool, database, checkBudget } = createTrackPerformanceFixture()
vi.mock('@/lib/db', () => ({
  get db() {
    return database
  },
}))

const release = (i: number) => 'R' + String(i).padStart(21, '0')
const plan = z.object({
  'Node Type': z.string(),
  'Relation Name': z.string().optional(),
  'Actual Loops': z.number(),
  'Actual Rows': z.number(),
  Alias: z.string().optional(),
  Filter: z.string().optional(),
  Plans: z.array(z.unknown()).default([]),
})
function checkIndexedClaims(node: unknown) {
  const step = plan.parse(node)
  if (
    step['Actual Loops'] &&
    ['album', 'provider_reference'].includes(step['Relation Name'] ?? '')
  ) {
    expect
      .soft(step['Node Type'], JSON.stringify({ ...step, Plans: undefined }))
      .not.toBe('Seq Scan')
  }
  for (const child of step.Plans) checkIndexedClaims(child)
}

beforeAll(async () => {
  // 100 pairs of claims. Each release has two tracks in a much larger library.
  await pool.query(`
    insert into media_item(id,slug,media_type,title,in_library)
      select 'claim-'||n,'claim-'||n,'album','Example '||n,false from generate_series(1,10000) n;
    insert into album(media_item_id,spotify_url)
      select 'claim-'||n,'https://open.spotify.com/album/R'||lpad((case when n<=200 then (n+1)/2 else n end)::text,21,'0') from generate_series(1,10000) n;
    insert into provider_reference(id,media_item_id,provider,reference_type,external_id)
      select media_item_id,media_item_id,'spotify','album',right(spotify_url,22)
      from album where spotify_url is not null;
    update library_track set spotify_album_id='R'||lpad(((n+1)/2)::text,21,'0')
      from generate_series(1,200) n where media_item_id='track-'||n;
    analyze media_item; analyze album; analyze provider_reference; analyze library_track;
  `)
})

it('bounds review and exact membership with and without stored decisions', async () => {
  for (const choices of [0, 75]) {
    if (choices) {
      await pool.query(`
        insert into library_change(id,kind,action,actor)
          select 'review-'||n,'album','spotify-release','owner' from generate_series(1,75) n;
        insert into spotify_release_decision(spotify_album_id,target_id,other_ids,change_id)
          select 'R'||lpad(n::text,21,'0'),'claim-'||(2*n-1),array['claim-'||(2*n)],'review-'||n from generate_series(1,75) n;
        analyze spotify_release_decision; analyze library_change;
      `)
    }
    const item = await checkBudget(
      'Spotify membership with ' + choices,
      1000,
      1,
      () =>
        readCatalogMembership({
          items: [{ mediaType: 'album', externalId: release(1) }],
        }),
      undefined,
      checkIndexedClaims,
    )
    expect(item.items[0]?.ambiguous).toBe(choices === 0)
    const review = await checkBudget(
      'Spotify comparison with ' + choices,
      3000,
      4,
      () => readSpotifyReleaseReview(release(100)),
      undefined,
      checkIndexedClaims,
    )
    expect(review.libraryTracks).toBe(2)
    const page = await checkBudget(
      'Spotify conflicts with ' + choices,
      15000,
      1,
      () => listSpotifyReleaseReviews({ page: 1, size: 25 }),
    )
    expect(page.totalCount).toBe(100 - choices)
    expect(page.items).toHaveLength(25)
  }
})
