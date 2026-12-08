import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { z } from 'zod'
import { buildDerivedTables } from '@/services/musicbrainz-local/derived-tables'
import { musicBrainzLocalIndexes } from '@/services/musicbrainz-local/indexes'

/**
 * An invented MusicBrainz copy: hand-written tables with the upstream column
 * names and types the resolver reads, and made-up artists, albums and IDs.
 */

function mbid(prefix: string, n: number) {
  return `00000000-0000-4000-8000-${prefix}${String(n).padStart(12 - prefix.length, '0')}`
}

export const fixtureMbids = {
  artist: {
    fjord: mbid('a1', 1),
    strassenlicht: mbid('a1', 2),
    hollow: mbid('a1', 3),
    marla: mbid('a1', 4),
    tessaly: mbid('a1', 5),
  },
  releaseGroup: {
    glassHarbour: mbid('b1', 1),
    nightFerry: mbid('b1', 2),
    lowTide: mbid('b1', 3),
    paperLanterns: mbid('b1', 4),
    otherGlassHarbour: mbid('b1', 5),
    quietEngines: mbid('b1', 6),
    tidewater10: mbid('b1', 7),
    tidewater9: mbid('b1', 8),
  },
  release: {
    glassHarbourCd: mbid('b2', 1),
    glassHarbourDigital: mbid('b2', 2),
    nightFerry: mbid('b2', 3),
    lowTideSessions: mbid('b2', 4),
    paperLanterns: mbid('b2', 5),
    otherGlassHarbour: mbid('b2', 6),
    quietEngines: mbid('b2', 7),
  },
  recording: {
    harbourLights: mbid('c1', 1),
    undertow: mbid('c1', 2),
    kaltesLicht: mbid('c1', 3),
    nightFerry: mbid('c1', 4),
  },
  track: {
    harbourLightsCd: mbid('c2', 1),
    undertowCd: mbid('c2', 2),
    harbourLightsDigital: mbid('c2', 3),
    harbourLightsSessions: mbid('c2', 4),
    kaltesLicht: mbid('c2', 5),
    nightFerry: mbid('c2', 6),
  },
  series: {
    harbourCycle: mbid('d1', 1),
    coastalAnthology: mbid('d1', 2),
    completeCoastal: mbid('d1', 3),
    songbook: mbid('d1', 4),
    laterVolumes: mbid('d1', 5),
  },
  work: {
    songForAFerry: mbid('d2', 1),
    anthem10: mbid('d2', 2),
    anthem9: mbid('d2', 3),
  },
  redirect: {
    releaseGroup: mbid('f1', 1),
    release: mbid('f1', 2),
    recording: mbid('f1', 3),
    artist: mbid('f1', 4),
    track: mbid('f1', 5),
  },
  label: mbid('e3', 1),
  area: mbid('e4', 1),
}

export const fixtureExternalIds = {
  spotifyCdAlbum: '1111111111111111111111',
  spotifyDigitalAlbum: '2222222222222222222222',
  spotifyArtist: '3333333333333333333333',
  spotifyTrack: '4444444444444444444444',
  deezerAlbum: '900001',
  discogsMaster: '900002',
  unrecognisedUrl: 'https://example.org/fjord-aesthetik/glass-harbour',
  plainReleaseUrl: 'https://plain-links.example/album/1',
  isrc: 'XXZZZ2600001',
  secondIsrc: 'XXZZZ2600002',
  barcode: '0012345678905',
}

export const fixtureExport = {
  exportName: 'fixture-export-20261128',
  exportTimestamp: '2026-11-28 00:00:00+00',
  schemaSequence: 31,
  schemaCommit: 'fixture',
}

/** Real link type and attribute IDs the derived tables look for. */
const linkTypeGids = {
  releaseGroupSeries: '01018437-91d8-36b9-bf89-3f885d53b5bd',
  seriesSeries: '8fe04b66-fe39-40ce-a28f-76b816d3f55a',
  subseries: 'a3af4c16-de83-4d63-b9b8-77e074c9babe',
  workSeries: 'b0d44366-cdf0-3acb-bee6-0f65a77a6ef0',
  number: 'a59c5830-5ec7-38fe-9a21-c7ea54f6650a',
}

const entityTables = [
  'area',
  'artist',
  'event',
  'genre',
  'instrument',
  'label',
  'place',
  'recording',
  'release',
  'release_group',
  'series',
  'work',
]

const simpleEntityTables = ['event', 'genre', 'instrument', 'place', 'work']

const relationship = (table: string) => `create table musicbrainz.${table} (
  id serial, link integer not null, entity0 integer not null,
  entity1 integer not null,
  link_order integer not null default 0 check (link_order >= 0))`

const schemaSql = [
  'create schema musicbrainz',
  `create collation musicbrainz.musicbrainz
    (provider = icu, locale = '@colCaseFirst=lower;colNumeric=yes')`,
  `create type musicbrainz.cover_art_presence
    as enum ('absent', 'present', 'darkened')`,
  `create table musicbrainz.area (id serial, gid uuid not null,
    name varchar not null, comment varchar(255) not null default '')`,
  'create table musicbrainz.iso_3166_1 (area integer not null, code char(2) not null)',
  'create table musicbrainz.artist_type (id serial, name varchar(255) not null)',
  'create table musicbrainz.artist_alias_type (id serial, name text not null)',
  'create table musicbrainz.recording_alias_type (id serial, name text not null)',
  'create table musicbrainz.release_status (id serial, name varchar(255) not null)',
  'create table musicbrainz.release_packaging (id serial, name varchar(255) not null)',
  'create table musicbrainz.medium_format (id serial, name varchar(100) not null)',
  'create table musicbrainz.release_group_primary_type (id serial, name varchar(255) not null)',
  'create table musicbrainz.release_group_secondary_type (id serial, name text not null)',
  `create table musicbrainz.series_type (id serial, name varchar(255) not null,
    entity_type varchar(50) not null, gid uuid not null)`,
  'create table musicbrainz.series_ordering_type (id serial, name varchar(255) not null)',
  `create table musicbrainz.link_type (id serial, gid uuid not null,
    entity_type0 varchar(50) not null, entity_type1 varchar(50) not null,
    name varchar(255) not null, link_phrase varchar(255) not null default '',
    reverse_link_phrase varchar(255) not null default '')`,
  `create table musicbrainz.link (id serial, link_type integer not null,
    attribute_count integer not null default 0,
    ended boolean not null default false)`,
  `create table musicbrainz.link_attribute_type (id serial, root integer not null,
    gid uuid not null, name varchar(255) not null)`,
  `create table musicbrainz.link_attribute (link integer not null,
    attribute_type integer not null)`,
  `create table musicbrainz.link_attribute_text_value (link int not null,
    attribute_type int not null, text_value text not null)`,
  `create table musicbrainz.artist (id serial, gid uuid not null,
    name varchar not null, sort_name varchar not null, type integer,
    area integer, comment varchar(255) not null default '')`,
  `create table musicbrainz.artist_alias (id serial, artist integer not null,
    name varchar not null, locale text, type integer, sort_name varchar not null,
    primary_for_locale boolean not null default false)`,
  `create table musicbrainz.artist_credit (id serial, name varchar not null,
    artist_count smallint not null, gid uuid not null)`,
  `create table musicbrainz.artist_credit_name (artist_credit integer not null,
    position smallint not null, artist integer not null, name varchar not null,
    join_phrase text not null default '')`,
  `create table musicbrainz.label (id serial, gid uuid not null,
    name varchar not null, comment varchar(255) not null default '')`,
  `create table musicbrainz.release_group (id serial, gid uuid not null,
    name varchar not null, artist_credit integer not null, type integer,
    comment varchar(255) not null default '')`,
  `create table musicbrainz.release_group_secondary_type_join (
    release_group integer not null, secondary_type integer not null)`,
  `create table musicbrainz.release_group_meta (id integer not null,
    release_count integer not null default 0,
    first_release_date_year smallint, first_release_date_month smallint,
    first_release_date_day smallint)`,
  `create table musicbrainz.release (id serial, gid uuid not null,
    name varchar not null, artist_credit integer not null,
    release_group integer not null, status integer, packaging integer,
    barcode varchar(255), comment varchar(255) not null default '')`,
  `create table musicbrainz.release_meta (id integer not null,
    cover_art_presence musicbrainz.cover_art_presence not null default 'absent')`,
  `create table musicbrainz.release_country (release integer not null,
    country integer not null, date_year smallint, date_month smallint,
    date_day smallint)`,
  `create table musicbrainz.release_unknown_country (release integer not null,
    date_year smallint, date_month smallint, date_day smallint)`,
  `create table musicbrainz.release_label (id serial, release integer not null,
    label integer, catalog_number varchar(255))`,
  `create table musicbrainz.medium (id serial, release integer not null,
    position integer not null, format integer,
    track_count integer not null default 0, gid uuid not null)`,
  `create table musicbrainz.recording (id serial, gid uuid not null,
    name varchar not null, artist_credit integer not null,
    length integer check (length is null or length > 0),
    comment varchar(255) not null default '',
    video boolean not null default false)`,
  `create table musicbrainz.recording_alias (id serial,
    recording integer not null, name varchar not null, locale text,
    type integer, sort_name varchar not null,
    primary_for_locale boolean not null default false)`,
  `create table musicbrainz.track (id serial, gid uuid not null,
    recording integer not null, medium integer not null,
    position integer not null, number text not null, name varchar not null,
    artist_credit integer not null,
    length integer check (length is null or length > 0))`,
  `create table musicbrainz.isrc (id serial, recording integer not null,
    isrc char(12) not null check (isrc ~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$'))`,
  `create table musicbrainz.series (id serial, gid uuid not null,
    name varchar not null, comment varchar(255) not null default '',
    type integer not null, ordering_type integer not null)`,
  `create table musicbrainz.series_alias (id serial, series integer not null,
    name varchar not null)`,
  ...simpleEntityTables.map(
    (table) => `create table musicbrainz.${table} (id serial, gid uuid not null,
      name varchar not null, comment varchar(255) not null default '')`,
  ),
  `create table musicbrainz.track_gid_redirect (gid uuid not null,
    new_id integer not null)`,
  'create table musicbrainz.url (id serial, gid uuid not null, url text not null)',
  ...entityTables
    .filter((table) => table !== 'genre')
    .map(
      (table) => `create table musicbrainz.${table}_gid_redirect (
        gid uuid not null, new_id integer not null)`,
    ),
  ...entityTables.map((table) =>
    relationship(table === 'work' ? 'l_url_work' : `l_${table}_url`),
  ),
  ...[
    'l_artist_series',
    'l_event_series',
    'l_recording_series',
    'l_release_series',
    'l_release_group_series',
    'l_series_series',
    'l_series_work',
  ].map(relationship),
]

const g = fixtureMbids
const x = fixtureExternalIds

const dataSql = `
  insert into musicbrainz.area (id, gid, name) values (1, '${g.area}', 'Invented Coast');
  insert into musicbrainz.iso_3166_1 (area, code) values (1, 'XA');
  insert into musicbrainz.artist_type (id, name) values (1, 'Group'), (2, 'Person');
  insert into musicbrainz.artist_alias_type (id, name) values (1, 'Artist name');
  insert into musicbrainz.recording_alias_type (id, name) values (1, 'Recording name');
  insert into musicbrainz.release_status (id, name) values (1, 'Official');
  insert into musicbrainz.release_packaging (id, name) values (1, 'Jewel Case');
  insert into musicbrainz.medium_format (id, name) values (1, 'CD'), (2, 'Digital Media');
  insert into musicbrainz.release_group_primary_type (id, name) values (1, 'Album');
  insert into musicbrainz.release_group_secondary_type (id, name) values (1, 'Live');
  insert into musicbrainz.series_type (id, name, entity_type, gid) values
    (1, 'Release group series', 'release_group', '${mbid('d3', 1)}'),
    (2, 'Work series', 'work', '${mbid('d3', 2)}'),
    (3, 'Series of series', 'series', '${mbid('d3', 3)}');
  insert into musicbrainz.series_ordering_type (id, name) values
    (1, 'Automatic'), (2, 'Manual');
  insert into musicbrainz.label (id, gid, name) values
    (1, '${g.label}', 'Invented Records');

  insert into musicbrainz.artist (id, gid, name, sort_name, type, area) values
    (1, '${g.artist.fjord}', 'Fjørd Æsthetik', 'Æsthetik, Fjørd', 1, 1),
    (2, '${g.artist.strassenlicht}', 'Straßenłicht', 'Straßenłicht', 1, null),
    (3, '${g.artist.hollow}', 'Hollow Strasse', 'Hollow Strasse', 1, null),
    (4, '${g.artist.marla}', 'Marla Quince', 'Quince, Marla', 2, null),
    (5, '${g.artist.tessaly}', 'Tessaly Vond', 'Vond, Tessaly', 2, null);
  insert into musicbrainz.artist_alias
    (id, artist, name, locale, type, sort_name, primary_for_locale) values
    (1, 1, 'Fjord Aesthetic Ensemble', 'en', 1, 'Fjord Aesthetic Ensemble', true);
  insert into musicbrainz.artist_credit (id, name, artist_count, gid) values
    (1, 'Fjørd Æsthetik', 1, '${mbid('a2', 1)}'),
    (2, 'Straßenłicht', 1, '${mbid('a2', 2)}'),
    (3, 'Hollow Strasse', 1, '${mbid('a2', 3)}'),
    (4, 'Fjørd Æsthetik & Marla Quince', 2, '${mbid('a2', 4)}'),
    (5, 'Tessaly Vond', 1, '${mbid('a2', 5)}'),
    (6, 'F. Aesthetik', 1, '${mbid('a2', 6)}');
  insert into musicbrainz.artist_credit_name
    (artist_credit, position, artist, name, join_phrase) values
    (1, 0, 1, 'Fjørd Æsthetik', ''),
    (2, 0, 2, 'Straßenłicht', ''),
    (3, 0, 3, 'Hollow Strasse', ''),
    (4, 0, 1, 'Fjørd Æsthetik', ' & '),
    (4, 1, 4, 'Marla Quince', ''),
    (5, 0, 5, 'Tessaly Vond', ''),
    (6, 0, 1, 'F. Aesthetik', '');

  insert into musicbrainz.release_group (id, gid, name, artist_credit, type) values
    (1, '${g.releaseGroup.glassHarbour}', 'Glass Harbour', 1, 1),
    (2, '${g.releaseGroup.nightFerry}', 'Night Ferry', 4, 1),
    (3, '${g.releaseGroup.lowTide}', 'Low Tide Signals', 1, 1),
    (4, '${g.releaseGroup.paperLanterns}', 'Paper Lanterns', 2, 1),
    (5, '${g.releaseGroup.otherGlassHarbour}', 'Glass Harbour', 5, 1),
    (6, '${g.releaseGroup.quietEngines}', 'Quiet Engines', 3, 1),
    (7, '${g.releaseGroup.tidewater10}', 'Tidewater Vol. 10', 1, 1),
    (8, '${g.releaseGroup.tidewater9}', 'Tidewater Vol. 9', 1, 1);
  insert into musicbrainz.release_group_secondary_type_join
    (release_group, secondary_type) values (3, 1);
  insert into musicbrainz.release_group_meta (id, release_count,
    first_release_date_year, first_release_date_month, first_release_date_day)
    values (1, 2, 2026, 3, null), (3, 1, 2025, null, null);

  insert into musicbrainz.release
    (id, gid, name, artist_credit, release_group, status, packaging, barcode, comment)
    values
    (1, '${g.release.glassHarbourCd}', 'Glass Harbour', 1, 1, 1, 1, '${x.barcode}', ''),
    (2, '${g.release.glassHarbourDigital}', 'Glass Harbour', 1, 1, 1, null, '', 'digital'),
    (3, '${g.release.nightFerry}', 'Night Ferry', 4, 2, 1, null, '000000000000', ''),
    (4, '${g.release.lowTideSessions}', 'Low Tide Signals: Harbour Sessions', 1, 3, 1, null, null, ''),
    (5, '${g.release.paperLanterns}', 'Paper Lanterns', 2, 4, 1, null, null, ''),
    (6, '${g.release.otherGlassHarbour}', 'Glass Harbour', 5, 5, 1, null, null, ''),
    (7, '${g.release.quietEngines}', 'Quiet Engines', 3, 6, 1, null, null, '');
  insert into musicbrainz.release_meta (id, cover_art_presence) values
    (1, 'present'), (2, 'absent');
  insert into musicbrainz.release_country (release, country, date_year, date_month, date_day)
    values (1, 1, 2026, 3, 14);
  insert into musicbrainz.release_unknown_country (release, date_year) values (2, 2026);
  insert into musicbrainz.release_label (id, release, label, catalog_number) values
    (1, 1, 1, 'INV-001'), (2, 2, null, 'none');

  insert into musicbrainz.recording (id, gid, name, artist_credit, length) values
    (1, '${g.recording.harbourLights}', 'Harbour Lights', 1, 201000),
    (2, '${g.recording.undertow}', 'Undertow', 6, null),
    (3, '${g.recording.kaltesLicht}', 'Kaltes Łicht', 2, null),
    (4, '${g.recording.nightFerry}', 'Night Ferry', 4, null);
  insert into musicbrainz.recording_alias
    (id, recording, name, locale, type, sort_name, primary_for_locale) values
    (1, 1, 'Lights of the Harbour', 'en', 1, 'Lights of the Harbour', true);
  insert into musicbrainz.isrc (id, recording, isrc) values
    (1, 1, '${x.isrc}'), (2, 1, '${x.secondIsrc}');
  insert into musicbrainz.medium (id, release, position, format, track_count, gid) values
    (1, 1, 1, 1, 2, '${mbid('c3', 1)}'),
    (2, 2, 1, 2, 1, '${mbid('c3', 2)}'),
    (3, 4, 1, 1, 1, '${mbid('c3', 3)}'),
    (4, 5, 1, 1, 1, '${mbid('c3', 4)}'),
    (5, 3, 1, 1, 1, '${mbid('c3', 5)}');
  insert into musicbrainz.track
    (id, gid, recording, medium, position, number, name, artist_credit) values
    (1, '${g.track.harbourLightsCd}', 1, 1, 1, '1', 'Harbour Lights', 1),
    (2, '${g.track.undertowCd}', 2, 1, 2, '2', 'Undertow', 6),
    (3, '${g.track.harbourLightsDigital}', 1, 2, 1, 'A1', 'Harbour Lights', 1),
    (4, '${g.track.harbourLightsSessions}', 1, 3, 1, '1', 'Harbour Lights', 1),
    (5, '${g.track.kaltesLicht}', 3, 4, 1, '1', 'Kaltes Łicht', 2),
    (6, '${g.track.nightFerry}', 4, 5, 1, '1', 'Night Ferry', 4);

  insert into musicbrainz.work (id, gid, name) values
    (1, '${g.work.songForAFerry}', 'Song for a Ferry'),
    (2, '${g.work.anthem10}', 'Anthem 10'),
    (3, '${g.work.anthem9}', 'Anthem 9');
  insert into musicbrainz.series (id, gid, name, type, ordering_type) values
    (1, '${g.series.harbourCycle}', 'Harbour Cycle', 1, 1),
    (2, '${g.series.coastalAnthology}', 'Coastal Anthology', 3, 2),
    (3, '${g.series.completeCoastal}', 'Complete Coastal Works', 3, 2),
    (4, '${g.series.songbook}', 'Harbour Songbook', 2, 2),
    (5, '${g.series.laterVolumes}', 'Harbour Cycle: Later Volumes', 1, 1);
  insert into musicbrainz.series_alias (id, series, name) values
    (1, 1, 'The Harbour Cycle'), (2, 1, 'Harbour Cycle Collection');

  insert into musicbrainz.release_group_gid_redirect (gid, new_id) values
    ('${g.redirect.releaseGroup}', 1);
  insert into musicbrainz.release_gid_redirect (gid, new_id) values
    ('${g.redirect.release}', 1);
  insert into musicbrainz.recording_gid_redirect (gid, new_id) values
    ('${g.redirect.recording}', 1);
  insert into musicbrainz.artist_gid_redirect (gid, new_id) values
    ('${g.redirect.artist}', 1);
  insert into musicbrainz.track_gid_redirect (gid, new_id) values
    ('${g.redirect.track}', 5);

  insert into musicbrainz.link_type (id, gid, entity_type0, entity_type1, name) values
    (1, '${mbid('e2', 1)}', 'release', 'url', 'streaming'),
    (2, '${mbid('e2', 2)}', 'release_group', 'url', 'discogs'),
    (3, '${mbid('e2', 3)}', 'release_group', 'url', 'other databases'),
    (4, '${mbid('e2', 4)}', 'artist', 'url', 'streaming'),
    (5, '${mbid('e2', 5)}', 'recording', 'url', 'streaming'),
    (6, '${linkTypeGids.releaseGroupSeries}', 'release_group', 'series', 'part of'),
    (7, '${linkTypeGids.seriesSeries}', 'series', 'series', 'part of'),
    (8, '${linkTypeGids.workSeries}', 'series', 'work', 'part of'),
    (9, '${mbid('e2', 9)}', 'release_group', 'series', 'invented other'),
    (10, '${mbid('e2', 10)}', 'release', 'url', 'free streaming'),
    (11, '${linkTypeGids.subseries}', 'series', 'series', 'subseries');
  update musicbrainz.link_type set link_phrase = 'part of', reverse_link_phrase = 'has parts'
    where id = 7;
  update musicbrainz.link_type set link_phrase = 'has subseries', reverse_link_phrase = 'subseries of'
    where id = 11;
  insert into musicbrainz.link_attribute_type (id, root, gid, name) values
    (1, 1, '${linkTypeGids.number}', 'number');
  insert into musicbrainz.link (id, link_type, attribute_count, ended) values
    (1, 1, 0, false), (3, 10, 0, true), (4, 2, 0, false), (5, 3, 0, false),
    (6, 4, 0, false), (7, 5, 0, false),
    (10, 6, 1, false), (11, 6, 1, false), (12, 6, 1, false), (13, 6, 1, false),
    (14, 6, 0, false), (15, 9, 0, false), (16, 7, 1, false), (17, 7, 1, false),
    (18, 8, 1, false), (19, 8, 1, false), (20, 8, 0, false),
    (21, 11, 0, false), (22, 6, 1, false);
  insert into musicbrainz.link_attribute (link, attribute_type) values
    (10, 1), (11, 1), (12, 1), (13, 1), (16, 1), (17, 1), (18, 1), (19, 1),
    (22, 1);
  insert into musicbrainz.link_attribute_text_value (link, attribute_type, text_value) values
    (10, 1, '1'), (11, 1, '2'), (12, 1, '12a'), (13, 1, '12b'),
    (16, 1, 'II'), (17, 1, '1'), (18, 1, '9'), (19, 1, '10'), (22, 1, '10');

  insert into musicbrainz.url (id, gid, url) values
    (1, '${mbid('e1', 1)}', 'https://open.spotify.com/album/${x.spotifyCdAlbum}'),
    (2, '${mbid('e1', 2)}', 'https://open.spotify.com/album/${x.spotifyDigitalAlbum}'),
    (3, '${mbid('e1', 3)}', 'https://www.deezer.com/album/${x.deezerAlbum}'),
    (4, '${mbid('e1', 4)}', 'https://www.discogs.com/master/${x.discogsMaster}'),
    (5, '${mbid('e1', 5)}', '${x.unrecognisedUrl}'),
    (6, '${mbid('e1', 6)}', 'https://open.spotify.com/artist/${x.spotifyArtist}'),
    (7, '${mbid('e1', 7)}', 'https://open.spotify.com/track/${x.spotifyTrack}'),
    (8, '${mbid('e1', 8)}', '${x.plainReleaseUrl}');
  insert into musicbrainz.l_release_url (id, link, entity0, entity1) values
    (1, 1, 1, 1), (2, 1, 2, 2), (3, 3, 1, 3), (4, 3, 1, 8);
  insert into musicbrainz.l_release_group_url (id, link, entity0, entity1) values
    (1, 4, 1, 4), (2, 5, 1, 5);
  insert into musicbrainz.l_artist_url (id, link, entity0, entity1) values (1, 6, 1, 6);
  insert into musicbrainz.l_recording_url (id, link, entity0, entity1) values (1, 7, 1, 7);

  insert into musicbrainz.l_release_group_series (id, link, entity0, entity1, link_order) values
    (20, 11, 5, 1, 2), (21, 11, 1, 1, 2), (22, 10, 3, 1, 1), (23, 12, 6, 1, 3),
    (24, 13, 4, 1, 3), (25, 14, 7, 1, 4), (26, 14, 8, 1, 4), (27, 15, 2, 1, 0),
    (28, 22, 7, 5, 1);
  insert into musicbrainz.l_series_series (id, link, entity0, entity1, link_order) values
    (30, 16, 1, 2, 1), (31, 17, 2, 3, 1), (32, 21, 1, 5, 0);
  insert into musicbrainz.l_series_work (id, link, entity0, entity1, link_order) values
    (40, 20, 4, 1, 0), (41, 19, 4, 2, 0), (42, 18, 4, 3, 0);
`

const tableNames = z.array(z.object({ name: z.string() }))

export type MusicBrainzLocalFixture = {
  database: string
  connectionString: string
  pool: pg.Pool
  end: () => Promise<void>
}

/**
 * Creates a disposable database holding the invented copy, its indexes, an
 * export row and the derived `media_manager` tables. `end` drops it.
 * `extraSql` adds a test's own invented rows before the indexes and derived
 * tables are built.
 */
export async function createMusicBrainzLocalFixture(
  connection: {
    host: string
    port: number
    user: string
    password: string
    database: string
  },
  options: { extraSql?: string } = {},
): Promise<MusicBrainzLocalFixture> {
  const database = `musicbrainz_local_test_${randomUUID().replaceAll('-', '')}`
  const server = {
    host: connection.host,
    port: connection.port,
    user: connection.user,
    password: connection.password,
  }
  const admin = new pg.Client({ ...server, database: connection.database })
  await admin.connect()
  await admin.query(
    `create database ${database} template template0 encoding 'UTF8'
      lc_collate 'C' lc_ctype 'C'`,
  )
  const pool = new pg.Pool({ ...server, database, max: 4 })
  const end = async () => {
    // The forced drop can reach a session the pool is still closing. The pool
    // reports that as an error, which without a listener ends the test run.
    pool.on('error', () => undefined)
    await pool.end()
    await admin.query(`drop database if exists ${database} with (force)`)
    await admin.end()
  }
  try {
    for (const statement of schemaSql) await pool.query(statement)
    await pool.query(dataSql)
    if (options.extraSql) await pool.query(options.extraSql)
    const tables = tableNames.parse(
      (
        await pool.query(
          `select table_name as name from information_schema.tables
            where table_schema = 'musicbrainz' and table_type = 'BASE TABLE'`,
        )
      ).rows,
    )
    for (const statement of musicBrainzLocalIndexes(
      new Set(tables.map((table) => table.name)),
    )) {
      await pool.query(statement)
    }
    await pool.query(`create schema media_manager;
      create table media_manager.export_info (
        export_name text not null, export_timestamp text not null,
        schema_sequence integer not null, schema_commit text not null,
        archives jsonb not null, loaded_tables jsonb not null,
        skipped_tables jsonb not null,
        built_at timestamptz not null default now())`)
    await pool.query(
      `insert into media_manager.export_info (export_name, export_timestamp,
          schema_sequence, schema_commit, archives, loaded_tables, skipped_tables)
        values ($1, $2, $3, $4, '[]', '[]', '[]')`,
      [
        fixtureExport.exportName,
        fixtureExport.exportTimestamp,
        fixtureExport.schemaSequence,
        fixtureExport.schemaCommit,
      ],
    )
    const session = await pool.connect()
    try {
      await buildDerivedTables(session)
    } finally {
      session.release()
    }
  } catch (error) {
    await end()
    throw error
  }
  const password = encodeURIComponent(connection.password)
  const user = encodeURIComponent(connection.user)
  return {
    database,
    connectionString: `postgres://${user}:${password}@${connection.host}:${String(connection.port)}/${database}`,
    pool,
    end,
  }
}
