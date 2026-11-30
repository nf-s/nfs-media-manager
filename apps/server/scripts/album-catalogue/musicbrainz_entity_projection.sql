CREATE TEMP VIEW selected_artist AS
SELECT id, lower(gid) AS gid, name
FROM artist
WHERE id % (SELECT sample_every FROM projection_options) = 0;

CREATE TEMP VIEW selected_recording AS
SELECT id, lower(gid) AS gid, name, artist_credit,
       CASE WHEN length >= 0 THEN length END AS duration_ms
FROM recording
WHERE video IS FALSE AND id % (SELECT sample_every FROM projection_options) = 0;

CREATE TEMP TABLE entity_service_id AS
WITH types (gid, kind, provider) AS (
    VALUES
        ('7e41ef12-a124-4324-afdb-fdbae687a89c', 'recording', 'spotify'),
        ('b5f3058a-666c-406f-aafb-f9249fc7b122', 'recording', 'tidal'),
        ('769085a1-c2f7-4c24-a532-2375a77693bd', 'artist', 'spotify'),
        ('63cc5d1f-f096-4c94-a43f-ecb32ea94161', 'artist', 'tidal')
), eligible_links AS (
    SELECT l.id, t.kind, t.provider
    FROM link l
    JOIN link_type lt ON lt.id = l.link_type
    JOIN types t ON t.gid = lt.gid
    WHERE lt.entity_type0 = t.kind AND lt.entity_type1 = 'url'
      AND l.ended IS FALSE
      AND l.end_date_year IS NULL AND l.end_date_month IS NULL AND l.end_date_day IS NULL
      AND NOT EXISTS (
          SELECT 1 FROM link_attribute attr
          JOIN link_attribute_type a ON a.id = attr.attribute_type
          WHERE attr.link = l.id AND a.gid = '112054d5-e706-4dd8-99ea-09aabee36cd6'
      )
), links AS (
    SELECT a.id, a.gid, l.kind, l.provider, rel.entity1 AS url_id
    FROM l_artist_url rel
    JOIN selected_artist a ON a.id = rel.entity0
    JOIN eligible_links l ON l.id = rel.link AND l.kind = 'artist'
    UNION ALL
    SELECT r.id, r.gid, l.kind, l.provider, rel.entity1 AS url_id
    FROM l_recording_url rel
    JOIN selected_recording r ON r.id = rel.entity0
    JOIN eligible_links l ON l.id = rel.link AND l.kind = 'recording'
), services AS (
    SELECT l.*, native_service_id(l.kind || ':' || l.provider || ':' || u.url) AS service_id
    FROM links l
    JOIN url u ON u.id = l.url_id
    WHERE regexp_matches(u.url, '^https?://(open[.]spotify[.]com|(?:listen[.])?tidal[.]com)/', 'i')
)
SELECT DISTINCT id, gid, kind, provider, service_id
FROM services WHERE service_id IS NOT NULL;

CREATE TEMP TABLE entity_services AS
SELECT kind, id, list(struct_pack(provider := provider, id := service_id)
                       ORDER BY provider, service_id) AS services
FROM entity_service_id
GROUP BY kind, id;

CREATE TEMP TABLE recording_isrc AS
SELECT r.id, r.gid, list(DISTINCT code ORDER BY code) AS codes
FROM (
    SELECT recording, regexp_replace(upper(isrc), '[-[:space:]\p{Z}]', '', 'g') AS code
    FROM isrc
) i JOIN selected_recording r ON r.id = i.recording
WHERE regexp_full_match(code, '[A-Z]{2}[A-Z0-9]{3}[0-9]{7}')
GROUP BY r.id, r.gid;

CREATE TEMP TABLE recording_credits AS
SELECT c.artist_credit,
       list(c.name ORDER BY c.position) AS artists,
       music_name_key(min_by(c.name, c.position)) AS first_key
FROM artist_credit_name c
WHERE (SELECT sample_every FROM projection_options) = 1
   OR c.artist_credit IN (SELECT r.artist_credit FROM selected_recording r)
GROUP BY c.artist_credit;

CREATE TEMP TABLE artist_alias_names AS
SELECT a.id, list(DISTINCT x.name ORDER BY x.name) AS names
FROM selected_artist a JOIN artist_alias x ON x.artist = a.id
WHERE x.name <> a.name AND trim(x.name) <> ''
GROUP BY a.id;

CREATE TEMP TABLE recording_alias_names AS
SELECT r.id, list(DISTINCT x.name ORDER BY x.name) AS names
FROM selected_recording r JOIN recording_alias x ON x.recording = r.id
WHERE x.name <> r.name AND trim(x.name) <> ''
GROUP BY r.id;

CREATE TEMP VIEW artist_entries AS
SELECT a.gid AS id, a.id AS source_id,
       json_object('kind', 'artist', 'id', a.gid, 'name', a.name,
                   'aliases', coalesce(x.names, []), 'artists', [],
                   'durationMs', NULL, 'services', coalesce(s.services, []),
                   'isrcs', []) AS payload
FROM selected_artist a
LEFT JOIN artist_alias_names x ON x.id = a.id
LEFT JOIN entity_services s ON s.kind = 'artist' AND s.id = a.id;

CREATE TEMP VIEW recording_entries AS
SELECT r.gid AS id, r.id AS source_id,
       json_object('kind', 'recording', 'id', r.gid, 'name', r.name,
                   'aliases', coalesce(x.names, []), 'artists', coalesce(c.artists, []),
                   'durationMs', r.duration_ms, 'services', coalesce(s.services, []),
                   'isrcs', coalesce(i.codes, [])) AS payload
FROM selected_recording r
LEFT JOIN recording_credits c ON c.artist_credit = r.artist_credit
LEFT JOIN recording_alias_names x ON x.id = r.id
LEFT JOIN entity_services s ON s.kind = 'recording' AND s.id = r.id
LEFT JOIN recording_isrc i ON i.id = r.id;

CREATE TEMP VIEW entity_candidates AS
WITH artist_names AS (
    SELECT a.gid, a.name FROM selected_artist a
    UNION ALL
    SELECT a.gid, unnest(x.names)
    FROM selected_artist a JOIN artist_alias_names x ON x.id = a.id
), recording_names AS (
    SELECT r.gid, r.name, r.artist_credit FROM selected_recording r
    UNION ALL
    SELECT r.gid, unnest(x.names), r.artist_credit
    FROM selected_recording r JOIN recording_alias_names x ON x.id = r.id
), artist_keys AS (
    SELECT gid, music_name_key(name) AS name_key FROM artist_names
), recording_keys AS (
    SELECT r.gid, music_name_key(r.name) AS name_key, c.first_key
    FROM recording_names r JOIN recording_credits c ON c.artist_credit = r.artist_credit
    WHERE c.first_key <> ''
)
SELECT 'artist-name:' || name_key AS key, gid
FROM artist_keys WHERE name_key <> ''
UNION ALL
SELECT 'recording-title:' || name_key || chr(9) || first_key, gid
FROM recording_keys WHERE name_key <> ''
UNION ALL
SELECT 'isrc:' || unnest(codes), gid FROM recording_isrc
UNION ALL
SELECT provider || '-' || CASE kind WHEN 'recording' THEN 'track' ELSE kind END
       || ':' || service_id, gid
FROM entity_service_id;
