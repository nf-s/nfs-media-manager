import type pg from 'pg'

/**
 * The album tag hierarchy at the size it reached once the MusicBrainz tag dump
 * was merged in: 7,000 visible placed tags (4,700 on no album), 9,000 hidden
 * tags (300 of them placed), about 8,300 parent links, 5,000 merged rows and
 * 300 visible tags outside the hierarchy, on 3,000 albums. Every name is
 * invented. Expects the 1,000 albums of the shared track fixture.
 */
export async function insertTagHierarchyFixture(pool: pg.Pool) {
  await pool.query(`
    insert into media_item (id, slug, media_type, title)
    select 'album-' || n, 'album-' || n, 'album', 'Fixture album ' || n
    from generate_series(1001, 3000) n;
    insert into album (media_item_id)
    select 'album-' || n from generate_series(1001, 3000) n;

    insert into tag (id, media_type, name, kind)
    select 'tag-node-' || n, 'album', 'Fixture Style ' || lpad(n::text, 4, '0'), 'genre'
    from generate_series(1, 7000) n;
    insert into tag (id, media_type, name, kind, hidden)
    select 'tag-hidden-' || n, 'album', 'Fixture Hidden ' || lpad(n::text, 4, '0'), 'genre', true
    from generate_series(1, 9000) n;
    insert into tag (id, media_type, name, kind, hidden)
    select 'tag-merged-' || n, 'album', 'Fixture Merged ' || lpad(n::text, 4, '0'), 'genre', true
    from generate_series(1, 5000) n;
    insert into tag_alias (source_tag_id, target_tag_id)
    select 'tag-merged-' || n, 'tag-node-' || (n % 7000 + 1)
    from generate_series(1, 5000) n;
    insert into tag (id, media_type, name, kind)
    select 'tag-loose-' || n, 'album', 'Fixture Loose ' || lpad(n::text, 4, '0'), 'genre'
    from generate_series(1, 300) n;

    -- A tree six wide, every seventh tag from 100 with a second parent, and
    -- 300 hidden tags placed under visible ones.
    insert into tag_parent (media_type, child_key, parent_key)
    select 'album', 'fixture style ' || lpad(n::text, 4, '0'),
      'fixture style ' || lpad(((n - 2) / 6 + 1)::text, 4, '0')
    from generate_series(2, 7000) n;
    insert into tag_parent (media_type, child_key, parent_key)
    select 'album', 'fixture style ' || lpad(n::text, 4, '0'),
      'fixture style ' || lpad((n / 7)::text, 4, '0')
    from generate_series(100, 7000) n where n % 7 = 0
    on conflict do nothing;
    insert into tag_parent (media_type, child_key, parent_key)
    select 'album', 'fixture hidden ' || lpad(n::text, 4, '0'),
      'fixture style ' || lpad((n * 20)::text, 4, '0')
    from generate_series(1, 300) n;

    -- Albums carry six of the first 2,300 styles, a loose tag, and the first
    -- thousand a hidden tag.
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || a, 'tag-node-' || ((a * k * 7) % 2300 + 1)
    from generate_series(1, 3000) a, generate_series(1, 6) k
    on conflict do nothing;
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || a, 'tag-loose-' || (a % 300 + 1)
    from generate_series(1, 3000) a;
    insert into media_item_tag (media_item_id, tag_id)
    select 'album-' || a, 'tag-hidden-' || a
    from generate_series(1, 1000) a;
  `)
}

export const tagHierarchyFixtureTables = [
  'media_item',
  'album',
  'tag',
  'tag_alias',
  'tag_parent',
  'tag_ancestor',
  'media_item_tag',
]
