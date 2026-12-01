"""Emit independent, ordered sections of raw MusicBrainz album detail."""

from urllib.parse import parse_qsl, urlsplit

from musicbrainz_detail_source import ENTITY_TYPES, relation_tables

PRIVATE_URL_FIELDS = {
    "access_token",
    "apikey",
    "api_key",
    "auth_token",
    "client_secret",
    "password",
    "token",
}


def public_url_value(value: str) -> str | None:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if parsed.username is not None or parsed.scheme.lower() == "mailto":
        return None
    parameters = parse_qsl(parsed.query) + parse_qsl(parsed.fragment)
    if any(key.lower() in PRIVATE_URL_FIELDS for key, _ in parameters):
        return None
    return value


def prepare_projection(connection, source_tables: set[str]) -> None:
    connection.create_function(
        "public_url_value",
        public_url_value,
        ["VARCHAR"],
        "VARCHAR",
        null_handling="special",
    )
    connection.execute("""
        CREATE OR REPLACE VIEW detail_credit_names AS
        SELECT n.artist_credit, n.position,
               json_object('table', 'artist_credit_name', 'raw', to_json(n),
                           'artist', json_object('gid', a.gid, 'name', a.name)) AS item
        FROM artist_credit_name n JOIN artist_detail_endpoint a ON a.id = n.artist;

        CREATE OR REPLACE TABLE detail_track_credits AS
        SELECT artist_credit, to_json(list(item ORDER BY position)) AS credits
        FROM detail_credit_names
        WHERE artist_credit IN (SELECT artist_credit FROM track)
        GROUP BY artist_credit;

        CREATE OR REPLACE TABLE detail_link_attributes AS
        SELECT ids.link, to_json(list(
            json_object('raw', to_json(a), 'type', to_json(t),
                        'text', to_json(v), 'credit', to_json(c))
            ORDER BY ids.attribute_type
        )) AS attributes
        FROM (
            SELECT link, attribute_type FROM link_attribute
            UNION SELECT link, attribute_type FROM link_attribute_text_value
            UNION SELECT link, attribute_type FROM link_attribute_credit
        ) ids
        LEFT JOIN link_attribute a USING (link, attribute_type)
        LEFT JOIN link_attribute_text_value v USING (link, attribute_type)
        LEFT JOIN link_attribute_credit c USING (link, attribute_type)
        JOIN link_attribute_type t ON t.id = ids.attribute_type
        GROUP BY ids.link;
    """)
    endpoint_kinds = {
        kind
        for _, left, right in relation_tables(source_tables)
        for kind in (left, right)
    }
    for kind in endpoint_kinds:
        name = "r.url" if kind == "url" else "r.name"
        raw = (
            "to_json(struct_update(r, url := public_url_value(r.url)))"
            if kind == "url"
            else "to_json(r)"
        )
        lookup = ENTITY_TYPES.get(kind)
        if lookup:
            field = "status" if kind == "release" else "type"
            join = f"LEFT JOIN {lookup} t ON r.{field} = t.id"
            type_value = "to_json(t)"
        else:
            join = ""
            type_value = "NULL"
        if kind == "url":
            name = "public_url_value(r.url)"
        connection.execute(f"""
            CREATE OR REPLACE TABLE detail_endpoint_{kind} AS
            SELECT r.id, json_object('kind', '{kind}', 'id', r.gid, 'name', {name},
                                     'raw', {raw}, 'type', {type_value}) AS item
            FROM {kind}_detail_endpoint r {join}
        """)


def section_queries(source_tables: set[str], kind: str):
    table = "release_group" if kind == "group" else "release"
    if kind == "group":
        yield (
            "identity",
            """
            SELECT t.id, json_object('table', 'release_group', 'raw', to_json(t),
                                     'primaryType', to_json(p), 'artistCredit', to_json(c))
            FROM release_group t
            LEFT JOIN release_group_primary_type p ON p.id = t.type
            LEFT JOIN artist_credit c ON c.id = t.artist_credit
            ORDER BY t.id
        """,
        )
        yield (
            "editions",
            """
            SELECT release_group, json_object('table', 'release', 'raw', to_json(r),
                                              'id', r.gid, 'title', r.name)
            FROM release r ORDER BY release_group, r.id
        """,
        )
        yield (
            "types",
            """
            SELECT j.release_group,
                   json_object('table', 'release_group_secondary_type_join', 'raw', to_json(j),
                               'type', to_json(t))
            FROM release_group_secondary_type_join j
            JOIN release_group_secondary_type t ON t.id = j.secondary_type
            ORDER BY j.release_group, j.secondary_type
        """,
        )
    else:
        yield from edition_queries()
    yield (
        "credits",
        f"""
        SELECT t.id, c.item FROM {table} t
        JOIN detail_credit_names c ON t.artist_credit = c.artist_credit
        ORDER BY t.id, c.position
    """,
    )
    yield (
        "aliases",
        f"""
        SELECT a.{table},
               json_object('table', '{table}_alias', 'raw', to_json(a), 'type', to_json(t))
        FROM {table}_alias a LEFT JOIN {table}_alias_type t ON a.type = t.id
        ORDER BY a.{table}, a.id
    """,
    )
    if {"annotation", f"{table}_annotation"}.issubset(source_tables):
        yield (
            "annotations",
            f"""
            SELECT j.{table},
                   json_object('table', '{table}_annotation', 'raw', to_json(j),
                               'annotation', to_json(a))
            FROM {table}_annotation j JOIN annotation a ON a.id = j.annotation
            ORDER BY j.{table}, a.created, a.id
        """,
        )
    yield "relationships", relationship_query(source_tables, table)
    yield from additional_section_queries(kind)


def additional_section_queries(kind: str):
    table = "release_group" if kind == "group" else "release"
    metadata = (
        "to_json(m)"
        if kind == "group"
        else """
        to_json(struct_update(m, info_url := public_url_value(m.info_url)))
    """
    )
    yield (
        "metadata",
        f"""
        SELECT m.id, json_object('table', '{table}_meta', 'raw', {metadata})
        FROM {table}_meta m ORDER BY m.id
    """,
    )
    yield (
        "tags",
        f"""
        WITH genre_matches AS (
            SELECT t.id, to_json(list(json_object('genre', to_json(g), 'alias',
                                      CASE WHEN a.id IS NOT NULL THEN to_json(a) END)
                                      ORDER BY g.id, a.id)) AS genres
            FROM tag t
            LEFT JOIN genre canonical ON canonical.name = t.name
            LEFT JOIN genre_alias a ON a.name = t.name AND canonical.id IS NULL
            JOIN genre g ON g.id = coalesce(canonical.id, a.genre)
            GROUP BY t.id
        )
        SELECT r.{table}, json_object('table', '{table}_tag', 'raw', to_json(r),
                                      'tag', to_json(t), 'genres', coalesce(g.genres, '[]'::JSON))
        FROM {table}_tag r JOIN tag t ON t.id = r.tag
        LEFT JOIN genre_matches g ON g.id = r.tag
        ORDER BY r.{table}, r.count DESC, t.name, t.id
    """,
    )
    yield (
        "redirects",
        f"""
        SELECT r.new_id, json_object('table', '{table}_gid_redirect', 'raw', to_json(r))
        FROM {table}_gid_redirect r
        JOIN {table} t ON t.id = r.new_id
        ORDER BY r.new_id, r.gid
    """,
    )
    if kind == "edition":
        yield from disc_and_identifier_queries()


def disc_and_identifier_queries():
    yield (
        "discs",
        """
        SELECT owner, item FROM (
            SELECT m.release AS owner, m.position, m.id AS medium_order, 0 AS kind_order,
                   l.id::VARCHAR AS row_order,
                   json_object('table', 'medium_cdtoc', 'raw', to_json(l),
                               'mediumId', m.gid, 'mediumPosition', m.position,
                               'cdtoc', to_json(c)) AS item
            FROM medium_cdtoc l JOIN medium m ON m.id = l.medium
            JOIN cdtoc c ON c.id = l.cdtoc
            UNION ALL
            SELECT m.release, m.position, m.id, 1, '',
                   json_object('table', 'medium_index', 'raw', to_json(i),
                               'mediumId', m.gid, 'mediumPosition', m.position)
            FROM medium_index i JOIN medium m ON m.id = i.medium
            UNION ALL
            SELECT m.release, m.position, m.id, 2, r.gid,
                   json_object('table', 'medium_gid_redirect', 'raw', to_json(r),
                               'mediumId', m.gid, 'mediumPosition', m.position)
            FROM medium_gid_redirect r JOIN medium m ON m.id = r.new_id
        ) ORDER BY owner, position, medium_order, kind_order, row_order
    """,
    )
    yield (
        "identifiers",
        """
        WITH recording_appearances AS (
            SELECT m.release, t.recording,
                   list(t.gid ORDER BY m.position, m.id, t.position, t.id) AS track_ids
            FROM track t JOIN medium m ON m.id = t.medium
            WHERE t.recording IN (SELECT recording FROM isrc)
            GROUP BY m.release, t.recording
        )
        SELECT owner, item FROM (
            SELECT a.release AS owner, 0 AS kind_order, r.gid AS entity_order, i.id::VARCHAR AS row_order,
                   json_object('table', 'isrc', 'raw', to_json(i),
                               'recordingId', r.gid, 'trackIds', to_json(a.track_ids)) AS item
            FROM recording_appearances a JOIN isrc i ON i.recording = a.recording
            JOIN recording_detail_endpoint r ON r.id = a.recording
            UNION ALL
            SELECT m.release, 1, t.gid, r.gid,
                   json_object('table', 'track_gid_redirect', 'raw', to_json(r),
                               'trackId', t.gid)
            FROM track_gid_redirect r JOIN track t ON t.id = r.new_id
            JOIN medium m ON m.id = t.medium
        ) ORDER BY owner, kind_order, entity_order, row_order
    """,
    )


def edition_queries():
    yield (
        "identity",
        """
        SELECT r.id, json_object('table', 'release', 'raw', to_json(r),
                                 'status', to_json(s), 'packaging', to_json(p),
                                 'language', to_json(l), 'script', to_json(w),
                                 'artistCredit', to_json(c))
        FROM release r
        LEFT JOIN release_status s ON s.id = r.status
        LEFT JOIN release_packaging p ON p.id = r.packaging
        LEFT JOIN language l ON l.id = r.language
        LEFT JOIN script w ON w.id = r.script
        LEFT JOIN artist_credit c ON c.id = r.artist_credit
        ORDER BY r.id
    """,
    )
    yield (
        "dates",
        """
        SELECT release, item FROM (
            SELECT r.release, r.date_year, r.date_month, r.date_day, r.country,
                   json_object('table', 'release_country', 'raw', to_json(r),
                               'area', to_json(a), 'country', i.code, 'countryCodes', to_json(i.codes)) AS item
            FROM release_country r
            LEFT JOIN area_detail_endpoint a ON a.id = r.country
            LEFT JOIN (
                SELECT area, min(code) AS code, list(code ORDER BY code) AS codes
                FROM iso_3166_1 GROUP BY area
            ) i ON i.area = r.country
            UNION ALL
            SELECT r.release, r.date_year, r.date_month, r.date_day, NULL,
                   json_object('table', 'release_unknown_country', 'raw', to_json(r),
                               'area', NULL, 'country', NULL, 'countryCodes', NULL)
            FROM release_unknown_country r
        ) ORDER BY release, date_year, date_month, date_day, country
    """,
    )
    yield (
        "labels",
        """
        SELECT r.release, json_object('table', 'release_label', 'raw', to_json(r),
                                      'label', to_json(l))
        FROM release_label r LEFT JOIN label_detail_endpoint l ON l.id = r.label
        ORDER BY r.release, r.id
    """,
    )
    yield (
        "media",
        """
        SELECT m.release, json_object('table', 'medium', 'raw', to_json(m),
                                      'format', to_json(f))
        FROM medium m LEFT JOIN medium_format f ON f.id = m.format
        ORDER BY m.release, m.position, m.id
    """,
    )
    yield (
        "tracks",
        """
        SELECT m.release,
               json_object('table', 'track', 'raw', to_json(t), 'mediumPosition', m.position,
                           'mediumId', m.gid, 'recording', to_json(r),
                           'credits', coalesce(c.credits, '[]'::JSON))
        FROM track t JOIN medium m ON m.id = t.medium
        JOIN recording_detail_endpoint r ON r.id = t.recording
        LEFT JOIN detail_track_credits c ON c.artist_credit = t.artist_credit
        ORDER BY m.release, m.position, m.id, t.position, t.id
    """,
    )


def relationship_query(source_tables: set[str], table: str) -> str:
    queries = []
    for name, left, right in relation_tables(source_tables):
        for index, kind in enumerate((left, right)):
            if kind != table:
                continue
            direction = "backward" if index else "forward"
            omit_self = (
                "WHERE r.entity0 <> r.entity1" if left == right and index else ""
            )
            queries.append(f"""
                SELECT r.entity{index} AS owner, '{name}' AS source, r.link_order, r.id,
                       json_object('table', '{name}', 'raw', to_json(r), 'direction', '{direction}',
                                   'link', to_json(l), 'type', to_json(t),
                                   'entity0', e0.item, 'entity1', e1.item,
                                   'attributes', coalesce(a.attributes, '[]'::JSON)) AS item
                FROM {name} r
                JOIN {table} target ON target.id = r.entity{index}
                JOIN link l ON l.id = r.link
                JOIN link_type t ON t.id = l.link_type
                JOIN detail_endpoint_{left} e0 ON e0.id = r.entity0
                JOIN detail_endpoint_{right} e1 ON e1.id = r.entity1
                LEFT JOIN detail_link_attributes a ON a.link = l.id
                {omit_self}
            """)
    return f"SELECT owner, item FROM ({' UNION ALL '.join(queries)}) ORDER BY owner, source, link_order, id"
