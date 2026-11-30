CREATE TEMP TABLE album_groups AS
SELECT g.id, g.gid, g.name, g.artist_credit, g.type, g.comment
FROM release_group g
WHERE NOT EXISTS (FROM sample_groups) OR g.gid IN (FROM sample_groups);

CREATE TEMP TABLE editions AS
SELECT r.id, r.gid, r.name, r.artist_credit, g.id AS group_id, g.gid AS group_gid,
       nullif(trim(r.barcode), '') AS barcode
FROM release r
JOIN album_groups g ON r.release_group = g.id;

CREATE TEMP TABLE album_credits AS
WITH artist_country AS (
    SELECT area, min(code) AS code FROM iso_3166_1 GROUP BY area
), album_credit_ids AS (
    SELECT artist_credit FROM album_groups UNION SELECT artist_credit FROM editions
), credited_artists AS (
    SELECT c.artist_credit, c.position, c.name, coalesce(c.join_phrase, '') AS join_phrase,
           a.gid, a.name AS artist_name, country.code AS country
    FROM artist_credit_name c
    JOIN album_credit_ids wanted ON wanted.artist_credit = c.artist_credit
    JOIN artist a ON c.artist = a.id
    LEFT JOIN artist_country country ON a.area = country.area
)
SELECT artist_credit,
       list(json_object('name', name, 'joinphrase', join_phrase, 'artist',
            json_object('id', gid, 'name', artist_name, 'country', country)) ORDER BY position) AS credits,
       list_distinct(list_concat(list(name), list(artist_name),
            [string_agg(name || join_phrase, '' ORDER BY position)])) AS search_names
FROM credited_artists
GROUP BY artist_credit;

CREATE TEMP TABLE album_group_dates AS
WITH dates AS (
    SELECT release, date_year, date_month, date_day FROM release_country
    UNION ALL
    SELECT release, date_year, date_month, date_day FROM release_unknown_country
), earliest AS (
    SELECT e.group_id, min(struct_pack(yy := date_year, mm := date_month, dd := date_day)) AS first
    FROM dates JOIN editions e ON e.id = dates.release
    WHERE date_year BETWEEN 1 AND 9999
    GROUP BY e.group_id
)
SELECT group_id,
    printf('%04d', first.yy) ||
    CASE WHEN first.mm BETWEEN 1 AND 12 THEN printf('-%02d', first.mm) ELSE '' END ||
    CASE WHEN first.mm BETWEEN 1 AND 12 AND first.dd BETWEEN 1 AND 31 THEN printf('-%02d', first.dd) ELSE '' END AS date
FROM earliest;

CREATE TEMP TABLE album_group_secondary_types AS
SELECT j.release_group, list(t.name ORDER BY t.child_order, t.id) AS types
FROM release_group_secondary_type_join j
JOIN release_group_secondary_type t ON t.id = j.secondary_type
JOIN album_groups g ON g.id = j.release_group
GROUP BY j.release_group;

CREATE TEMP TABLE album_group_url_links AS
SELECT g.id, rel.id AS order_id, lt.name, lt.gid AS type_gid, l.ended, u.gid AS url_gid, u.url
FROM l_release_group_url rel
JOIN album_groups g ON g.id = rel.entity0
JOIN link l ON l.id = rel.link
JOIN link_type lt ON lt.id = l.link_type
JOIN url u ON u.id = rel.entity1;

CREATE TEMP TABLE album_group_relations AS
WITH url_relations AS (
    SELECT id, order_id,
           json_object('type', name, 'type-id', type_gid, 'direction', 'forward',
                       'target-type', 'url', 'ended', ended,
                       'url', json_object('id', url_gid, 'resource', url)) AS relation
    FROM album_group_url_links
    WHERE valid_web_url(url)
), series_relations AS (
    SELECT g.id, rel.id AS order_id,
           json_object('type', lt.name, 'type-id', lt.gid, 'direction', 'forward',
                       'target-type', 'series', 'ended', l.ended,
                       'series', json_object('id', s.gid, 'name', s.name, 'type', st.name),
                       'attribute-values', CASE WHEN number.text_value IS NOT NULL
                           THEN json_object('number', number.text_value) ELSE '{}'::JSON END) AS relation
    FROM l_release_group_series rel
    JOIN album_groups g ON g.id = rel.entity0
    JOIN series s ON s.id = rel.entity1
    JOIN series_type st ON st.id = s.type
    JOIN link l ON l.id = rel.link
    JOIN link_type lt ON lt.id = l.link_type
    LEFT JOIN (
        SELECT v.link, min(v.text_value) AS text_value
        FROM link_attribute_text_value v
        JOIN link_attribute_type a ON a.id = v.attribute_type
        WHERE a.name = 'number'
        GROUP BY v.link
    ) number ON number.link = l.id
    WHERE lt.gid = '01018437-91d8-36b9-bf89-3f885d53b5bd'
      AND st.name IN ('Release group series', 'Release group award', 'Podcast')
), relations AS (
    FROM url_relations UNION ALL FROM series_relations
)
SELECT id, list(relation ORDER BY order_id, relation) AS relations
FROM relations
GROUP BY id;

DROP TABLE album_group_url_links;

CREATE TEMP TABLE album_service_urls AS
WITH eligible_links AS (
    SELECT l.id, lt.gid, lt.name
    FROM link l
    JOIN link_type lt ON lt.id = l.link_type
    WHERE lt.gid IN ('08445ccf-7b99-4438-9f9a-fb9ac18099ee', '320adf26-96fa-4183-9045-1f5f32f833cb')
      AND l.ended IS FALSE AND l.end_date_year IS NULL
      AND NOT EXISTS (
          SELECT 1 FROM link_attribute attr
          JOIN link_attribute_type a ON a.id = attr.attribute_type
          WHERE attr.link = l.id AND a.gid = '112054d5-e706-4dd8-99ea-09aabee36cd6'
      )
), streams AS MATERIALIZED (
    SELECT e.id, e.gid, e.group_gid, u.url, u.gid AS url_gid, l.gid AS type_gid, l.name,
           CASE l.gid
               WHEN '08445ccf-7b99-4438-9f9a-fb9ac18099ee' THEN spotify_album_key(u.url)
               WHEN '320adf26-96fa-4183-9045-1f5f32f833cb' THEN tidal_album_key(u.url)
           END AS lookup_key
    FROM l_release_url rel
    JOIN editions e ON e.id = rel.entity0
    JOIN eligible_links l ON l.id = rel.link
    JOIN url u ON u.id = rel.entity1
    WHERE regexp_matches(u.url, '^https?://(open[.]spotify[.]com|(?:listen[.])?tidal[.]com)/', 'i')
)
SELECT DISTINCT id, gid, group_gid, lookup_key,
       json_object('type', name, 'type-id', type_gid, 'direction', 'forward',
                   'target-type', 'url', 'ended', false,
                   'url', json_object('id', url_gid, 'resource', url)) AS relation
FROM streams WHERE lookup_key IS NOT NULL;

CREATE TEMP TABLE album_track_counts AS
SELECT e.id, sum(m.track_count) AS tracks
FROM medium m
JOIN editions e ON e.id = m.release
GROUP BY e.id;

CREATE TEMP VIEW group_entries AS
SELECT lower(g.gid) AS id, g.id AS source_id,
       json_object('kind', 'group', 'group', json_object(
           'id', lower(g.gid), 'title', g.name, 'artist-credit', credit.credits,
           'primary-type', t.name, 'secondary-types', coalesce(secondary.types, []),
           'disambiguation', g.comment, 'first-release-date', coalesce(d.date, ''),
           'relations', coalesce(rel.relations, [])
       )) AS payload
FROM album_groups g
JOIN album_credits credit ON g.artist_credit = credit.artist_credit
LEFT JOIN album_group_dates d ON d.group_id = g.id
LEFT JOIN release_group_primary_type t ON t.id = g.type
LEFT JOIN album_group_secondary_types secondary ON secondary.release_group = g.id
LEFT JOIN album_group_relations rel ON rel.id = g.id;

CREATE TEMP VIEW edition_entries AS
WITH relations AS (
    SELECT id, list(relation ORDER BY relation) AS relations
    FROM album_service_urls
    GROUP BY id
)
SELECT lower(e.gid) AS id, e.id AS source_id,
       json_object('kind', 'edition', 'groupId', lower(e.group_gid), 'edition', json_object(
           'id', lower(e.gid), 'title', e.name, 'artist-credit', credit.credits,
           'barcode', e.barcode, 'track-count', track_counts.tracks,
           'relations', coalesce(rel.relations, [])
       )) AS payload
FROM editions e
JOIN album_credits credit ON e.artist_credit = credit.artist_credit
LEFT JOIN album_track_counts track_counts ON track_counts.id = e.id
LEFT JOIN relations rel ON rel.id = e.id;

CREATE TEMP VIEW album_candidates AS
WITH titles AS (
    SELECT g.gid, g.artist_credit, g.name FROM album_groups g
    UNION ALL
    SELECT g.gid, g.artist_credit, alias.name
    FROM release_group_alias alias
    JOIN album_groups g ON g.id = alias.release_group
    LEFT JOIN release_group_alias_type t ON t.id = alias.type
    WHERE coalesce(t.name, '') <> 'Search hint'
), title_keys AS MATERIALIZED (
    SELECT music_name_key(titles.name) AS title, music_name_key(names.artist) AS artist, lower(titles.gid) AS group_id
    FROM titles
    JOIN album_credits credit ON titles.artist_credit = credit.artist_credit
    CROSS JOIN unnest(credit.search_names) AS names(artist)
)
SELECT 'title:' || title || chr(9) || artist AS key, group_id, NULL::VARCHAR AS edition_id
FROM title_keys WHERE title <> '' AND artist <> ''
UNION ALL
SELECT 'barcode:' || lpad(barcode, 14, '0'), lower(group_gid), lower(gid)
FROM editions WHERE regexp_full_match(barcode, '[0-9]{8,14}')
UNION ALL
SELECT lookup_key, lower(group_gid), lower(gid) FROM album_service_urls;
