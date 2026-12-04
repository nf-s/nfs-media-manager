SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP INDEX IF EXISTS "artist_album_series_credit_key_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "media_credit_album_series_credit_key_idx";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "artist_name_key_idx" ON "artist" USING btree (regexp_replace(coalesce(nullif(trim(regexp_replace(replace(regexp_replace(lower(translate(
    replace(replace(replace(replace(replace(replace(replace(replace(
      regexp_replace(normalize("name", NFKD), '[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f\u3099-\u309a]+', '', 'g'),
    'æ', 'ae'), 'Æ', 'ae'), 'œ', 'oe'), 'Œ', 'oe'), 'ß', 'ss'), 'ẞ', 'ss'), 'þ', 'th'), 'Þ', 'th'),
    'øđðłØĐÐŁ', 'oddlODDL')),
    '[''’‘`´]', '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g')), ''),
    lower(regexp_replace(trim("name"), '\s+', ' ', 'g'))), '^the ', ''));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "media_credit_credited_as_key_idx" ON "media_credit" USING btree (regexp_replace(coalesce(nullif(trim(regexp_replace(replace(regexp_replace(lower(translate(
    replace(replace(replace(replace(replace(replace(replace(replace(
      regexp_replace(normalize("credited_as", NFKD), '[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f\u3099-\u309a]+', '', 'g'),
    'æ', 'ae'), 'Æ', 'ae'), 'œ', 'oe'), 'Œ', 'oe'), 'ß', 'ss'), 'ẞ', 'ss'), 'þ', 'th'), 'Þ', 'th'),
    'øđðłØĐÐŁ', 'oddlODDL')),
    '[''’‘`´]', '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g')), ''),
    lower(regexp_replace(trim("credited_as"), '\s+', ' ', 'g'))), '^the ', ''),"media_item_id") WHERE "media_credit"."role" = 'artist' and "media_credit"."credited_as" is not null;