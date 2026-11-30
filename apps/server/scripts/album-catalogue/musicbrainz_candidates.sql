WITH grouped AS (
    SELECT key, list(DISTINCT group_id ORDER BY group_id) AS groups,
           list(DISTINCT edition_id ORDER BY edition_id) FILTER (WHERE edition_id IS NOT NULL) AS releases
    FROM candidate_partition
    GROUP BY key
)
SELECT key, json_object('kind', 'candidates', 'groupIds', list_slice(groups, 1, 20),
                        'editionIds', coalesce(list_slice(releases, 1, 20), []),
                        'truncated', len(groups) > 20 OR coalesce(len(releases), 0) > 20) AS payload
FROM grouped;
