// Both the native URL parser and the PostgreSQL owner index use this grammar.
export const spotifyAlbumUrlPattern =
  '^[Hh][Tt][Tt][Pp][Ss]://[Oo][Pp][Ee][Nn][.][Ss][Pp][Oo][Tt][Ii][Ff][Yy][.][Cc][Oo][Mm](?::443)?/album/([A-Za-z0-9]{22})/?(?:[?#].*)?$'
