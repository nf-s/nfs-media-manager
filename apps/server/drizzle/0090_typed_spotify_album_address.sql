DROP INDEX "album_spotify_url_native_idx";--> statement-breakpoint
CREATE INDEX "provider_reference_spotify_album_idx" ON "provider_reference" USING btree (coalesce(substring("external_id" from '^(?:spotify:album:)?([A-Za-z0-9]{22})$'),
    substring("external_id" from '^[Hh][Tt][Tt][Pp][Ss]://[Oo][Pp][Ee][Nn][.][Ss][Pp][Oo][Tt][Ii][Ff][Yy][.][Cc][Oo][Mm](?::443)?/album/([A-Za-z0-9]{22})/?(?:[?#].*)?$'))) WHERE "provider_reference"."provider" = 'spotify' and "provider_reference"."reference_type" in ('spotify', 'album', 'spotify_album');--> statement-breakpoint
CREATE INDEX "album_spotify_url_typed_idx" ON "album" USING btree (coalesce(substring("spotify_url" from '^(?:spotify:album:)?([A-Za-z0-9]{22})$'),
    substring("spotify_url" from '^[Hh][Tt][Tt][Pp][Ss]://[Oo][Pp][Ee][Nn][.][Ss][Pp][Oo][Tt][Ii][Ff][Yy][.][Cc][Oo][Mm](?::443)?/album/([A-Za-z0-9]{22})/?(?:[?#].*)?$'))) WHERE "album"."spotify_url" is not null;
