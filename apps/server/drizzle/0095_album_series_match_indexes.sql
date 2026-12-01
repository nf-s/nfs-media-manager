CREATE INDEX "artist_album_series_credit_key_idx" ON "artist" USING btree (regexp_replace(trim(regexp_replace(replace(regexp_replace(
    lower(regexp_replace(normalize("name", NFKD), '[̀-ͯ]+', '', 'g')),
    '[''’‘´`]', '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g')), '^the ', ''));--> statement-breakpoint
CREATE INDEX "media_credit_album_series_credit_key_idx" ON "media_credit" USING btree (regexp_replace(trim(regexp_replace(replace(regexp_replace(
    lower(regexp_replace(normalize("credited_as", NFKD), '[̀-ͯ]+', '', 'g')),
    '[''’‘´`]', '', 'g'), '&', ' and '), '[^[:alnum:]]+', ' ', 'g')), '^the ', ''),"media_item_id") WHERE "media_credit"."role" = 'artist' and "media_credit"."credited_as" is not null;