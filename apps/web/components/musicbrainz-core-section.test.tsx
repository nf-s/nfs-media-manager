import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CoreReferenceFacts,
  CoreSectionFacts,
} from './musicbrainz-core-section'

test('renders labelled fields from Core section rows, including zero and false', () => {
  const credits = renderToStaticMarkup(
    <CoreSectionFacts
      section="credits"
      items={[
        {
          table: 'artist_credit_name',
          raw: { position: 0, name: 'Credited Name', join_phrase: ' & ' },
          artist: { name: 'Canonical Name', gid: 'fixture-artist-id' },
        },
      ]}
    />,
  )
  assert.match(credits, /<dt>Source row · Position<\/dt><dd>.*?>0</)
  assert.match(credits, /<dt>Source row · Join phrase<\/dt><dd>.*?> &amp; </)
  assert.match(credits, /<dt>Artist · Name<\/dt><dd>.*?>Canonical Name</)
  assert.match(
    credits,
    /<dt>Artist · MusicBrainz ID<\/dt><dd>.*?>fixture-artist-id</,
  )
  const metadata = renderToStaticMarkup(
    <CoreSectionFacts
      section="metadata"
      items={[
        { table: 'release_meta', raw: { id: 0, cover_art_presence: false } },
      ]}
    />,
  )
  assert.match(metadata, /<dt>Source row · ID<\/dt><dd>.*?>0</)
  assert.match(metadata, /<dt>Source row · Cover art presence<\/dt><dd>.*?>No</)
})

test('shows nested label, genre alias, disc and redirect source fields', () => {
  const labels = renderToStaticMarkup(
    <CoreSectionFacts
      section="labels"
      items={[
        { raw: { catalog_number: '001' }, label: { name: 'First label' } },
        {
          raw: { catalog_number: '002' },
          label: { name: 'Second label', type: 3 },
        },
      ]}
    />,
  )
  assert.match(labels, /<dt>Source row · Catalog number<\/dt><dd>.*?>001</)
  assert.match(labels, /<dt>Source row · Catalog number<\/dt><dd>.*?>002</)
  assert.match(labels, /<dt>Label · Type<\/dt><dd>.*?>3</)
  const tags = renderToStaticMarkup(
    <CoreSectionFacts
      section="tags"
      items={[
        {
          tag: { name: 'Fixture tag' },
          raw: { count: -2 },
          genres: [
            {
              genre: { name: 'Fixture genre' },
              alias: { name: 'Old genre spelling' },
            },
          ],
        },
      ]}
    />,
  )
  assert.match(tags, /<dt>Source row · Count<\/dt><dd>.*?>-2</)
  assert.match(
    tags,
    /<dt>Genres · 1 · Genre · Name<\/dt><dd>.*?>Fixture genre</,
  )
  assert.match(
    tags,
    /<dt>Genres · 1 · Alias · Name<\/dt><dd>.*?>Old genre spelling</,
  )
  const discs = renderToStaticMarkup(
    <CoreSectionFacts
      section="discs"
      items={[
        {
          table: 'medium_cdtoc',
          mediumId: 'fixture-medium-id',
          cdtoc: { discid: 'fixture-disc-id', track_offset: [150, 1200] },
        },
        {
          table: 'medium_gid_redirect',
          raw: { gid: 'fixture-merged-id', new_id: 7 },
        },
      ]}
    />,
  )
  assert.match(discs, /<dt>Medium ID<\/dt><dd>.*?>fixture-medium-id</)
  assert.match(
    discs,
    /<dt>CD table of contents · Disc ID<\/dt><dd>.*?>fixture-disc-id</,
  )
  assert.match(
    discs,
    /<dt>CD table of contents · Track offset · 2<\/dt><dd>.*?>1200</,
  )
  assert.match(
    discs,
    /<dt>Source row · MusicBrainz ID<\/dt><dd>.*?>fixture-merged-id</,
  )
})

test('only renders allowed reference URLs as links', () => {
  const html = renderToStaticMarkup(
    <CoreReferenceFacts
      record={{
        relations: [
          { url: { resource: 'https://example.test/release?id=123' } },
          { url: { resource: 'javascript:void(0)' } },
          { url: { resource: '//example.test/no-scheme' } },
          {
            url: { resource: 'https://fixture-user@example.test/inline-user' },
          },
        ],
      }}
    />,
  )
  assert.match(
    html,
    /href="https:\/\/example\.test\/release\?id=123" target="_blank" rel="noopener noreferrer"/,
  )
  assert.equal(html.match(/href=/g)?.length, 1)
})
