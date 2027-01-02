/*
 * Media Manager design library.
 * Icons, mock data and one template function per component. Each function
 * returns the markup contract for that component; a React port should emit the
 * same structure and class names. All names and numbers here are invented.
 */
;(function () {
  'use strict'

  const esc = (value) =>
    String(value).replace(
      /[&<>"]/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
    )
  const attrs = (map) =>
    Object.entries(map)
      .filter(([, v]) => v !== undefined && v !== null && v !== false)
      .map(([k, v]) => (v === true ? ` ${k}` : ` ${k}="${esc(v)}"`))
      .join('')
  const r1 = (n) => Math.round(n * 10) / 10

  /* Icons: 24px grid, 1.75 stroke, the same drawing style as lucide-react */

  const BOOK =
    '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>'
  const ICON = {
    play: '<path d="M7 4.5v15l12-7.5z"/>',
    pause:
      '<rect x="6.5" y="5" width="4" height="14" rx="1"/><rect x="13.5" y="5" width="4" height="14" rx="1"/>',
    prev: '<path d="M19 5.5v13L9.5 12z"/><rect x="5" y="5.5" width="2.5" height="13" rx="1"/>',
    next: '<path d="M5 5.5v13l9.5-6.5z"/><rect x="16.5" y="5.5" width="2.5" height="13" rx="1"/>',
    queue: '<path d="M4 6h11M4 12h11M4 18h7M18 15v6M15 18h6"/>',
    library: '<path d="M4 19.5v-15m4 15v-15m4 15v-15m4-1 4 15"/>',
    bookPlus: `${BOOK}<path d="M12 7v6M9 10h6"/>`,
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
    sparkles:
      '<path d="m11 4 1.8 4.7 4.7 1.8-4.7 1.8L11 17l-1.8-4.7-4.7-1.8 4.7-1.8z"/><path d="M18.5 15.5v4M16.5 17.5h4"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    filter:
      '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.5"/><circle cx="8" cy="17" r="2.5"/>',
    grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
    detail:
      '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/>',
    table:
      '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 10h17M3.5 15h17M10 4.5v15"/>',
    columns:
      '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15M14.5 4.5v15"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    chevR: '<path d="m9 6 6 6-6 6"/>',
    chevD: '<path d="m6 9 6 6 6-6"/>',
    folder:
      '<path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 10h18"/>',
    chevL: '<path d="m15 6-6 6 6 6"/>',
    external: '<path d="M8 16 16.5 7.5M9.5 7.5h7v7"/>',
    expand: '<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>',
    refresh:
      '<path d="M20 11a8 8 0 0 0-14.5-4M4 4v4h4M4 13a8 8 0 0 0 14.5 4M20 20v-4h-4"/>',
    pencil: '<path d="m4 20 1-4L16.5 4.5l3 3L8 19z"/>',
    history:
      '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5M12 8v4.5l3 1.5"/>',
    music:
      '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
    disc: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2"/>',
    film: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4"/>',
    user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c.8-3.5 3.6-5.5 7-5.5s6.2 2 7 5.5"/>',
    tv: '<rect x="3.5" y="5" width="17" height="11.5" rx="2"/><path d="M8.5 20h7"/>',
    listMusic:
      '<path d="M4 6h12M4 11h8M4 16h6M17 17V8l3-1"/><circle cx="15" cy="17" r="2"/>',
    star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/>',
    tag: '<path d="M4 4h7.5L20 12.5 12.5 20 4 11.5z"/><path d="M8 8h.01"/>',
    star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    alert: '<path d="M12 4 21 19.5H3z"/><path d="M12 10v4.5M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>',
    speaker:
      '<rect x="6" y="3.5" width="12" height="17" rx="2"/><circle cx="12" cy="14" r="3"/><path d="M12 7.5h.01"/>',
    shuffle:
      '<path d="M4 7h3l10 10h3M17.5 14.5 20 17l-2.5 2.5M4 17h3l2.5-2.5M14.5 9.5 17 7h3M17.5 4.5 20 7l-2.5 2.5"/>',
    repeat:
      '<path d="m17 3.5 3 3-3 3M4 11V9.5a3 3 0 0 1 3-3h13M7 20.5l-3-3 3-3M20 13v1.5a3 3 0 0 1-3 3H4"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5M16 7l2.5 2.5M13.5 9.5l2 2"/>',
    activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    layers:
      '<path d="M12 4 3.5 8.5 12 13l8.5-4.5z"/><path d="m3.5 12.5 8.5 4.5 8.5-4.5M3.5 16.5 12 21l8.5-4.5"/>',
    download: '<path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 19.5h14"/>',
    stop: '<circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6M15 9l-6 6"/>',
    eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.5"/>',
    globe:
      '<path d="M21.54 15H17a2 2 0 0 0-2 2v4.54"/><path d="M7 3.34V5a3 3 0 0 0 3 3 2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17"/><path d="M11 21.95V18a2 2 0 0 0-2-2 2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05"/><circle cx="12" cy="12" r="10"/>',
  }
  const FILLED = new Set(['play', 'pause', 'prev', 'next'])

  /* More's dots are filled and heavier than the stroke (data-dots) */
  function icon(name, o = {}) {
    return `<svg class="ds-i"${attrs({ 'data-size': o.size, 'data-fill': FILLED.has(name), 'data-dots': name === 'more' })} viewBox="0 0 24 24" aria-hidden="true">${ICON[name] || ''}</svg>`
  }

  /* Mock artwork: flat shapes from a fixed set of palettes */

  const PALETTES = [
    ['#1f2a44', '#e7b05a', '#c9d2e3'],
    ['#b5533c', '#f1d9c0', '#3a2a2a'],
    ['#d8a7a0', '#6b3a48', '#f4e6df'],
    ['#d9a441', '#3b3a52', '#f6ead0'],
    ['#4b2e4f', '#e59a8a', '#c7b6d6'],
    ['#e6dccb', '#b5533c', '#33415c'],
    ['#5b7499', '#f0e4d0', '#22304a'],
    ['#23262e', '#d86f4c', '#8ea3c2'],
    ['#b9b0d6', '#3f3560', '#f2c078'],
    ['#8c2f39', '#f0c9a8', '#2d2a3e'],
    ['#a9c4e2', '#2b3f66', '#f3efe6'],
    ['#3a3326', '#e1b34f', '#b9c0cc'],
  ]

  function art(seed) {
    const [bg, a, b] = PALETTES[seed % PALETTES.length]
    const shapes = [
      `<circle cx="62" cy="58" r="34" fill="${a}"/><circle cx="30" cy="28" r="12" fill="${b}"/>`,
      `<rect y="46" width="100" height="18" fill="${a}"/><rect y="70" width="100" height="8" fill="${b}"/>`,
      `<circle cx="0" cy="100" r="72" fill="${a}"/><circle cx="0" cy="100" r="40" fill="${b}"/>`,
      `<path d="M0 100 100 0v100z" fill="${a}"/><circle cx="34" cy="34" r="14" fill="${b}"/>`,
      `<circle cx="50" cy="50" r="32" fill="none" stroke="${a}" stroke-width="9"/><circle cx="50" cy="50" r="12" fill="${b}"/>`,
    ]
    return `<svg class="ds-artimg" viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect width="100" height="100" fill="${bg}"/>${shapes[(seed * 7 + 3) % shapes.length]}</svg>`
  }

  const KIND_ICON = {
    album: 'disc',
    track: 'music',
    artist: 'user',
    film: 'film',
    video: 'tv',
    playlist: 'listMusic',
    collection: 'library',
  }
  const KIND_RATIO = {
    film: 'poster',
    video: 'video',
    artist: 'round',
    person: 'round',
  }

  function artBox(item, o = {}) {
    const ratio = o.ratio || KIND_RATIO[item.kind]
    const inner =
      item.art === null
        ? `<span class="ds-art-fallback">${icon(o.icon || KIND_ICON[item.kind] || 'disc')}</span>`
        : art(item.seed)
    return `<span class="ds-art"${attrs({ 'data-ratio': ratio, 'data-size': o.size, 'data-badge': Boolean(o.badge) })}>${inner}${o.badge ? `<span class="ds-art-badge">${esc(o.badge)}</span>` : ''}${o.controls || ''}</span>`
  }

  function thumb(item, o = {}) {
    const ratio = o.ratio || KIND_RATIO[item.kind]
    return `<span class="ds-thumb"${attrs({ 'data-ratio': ratio, style: o.size ? `--ds-thumb:${o.size}px` : undefined })}>${item.art === null ? icon(KIND_ICON[item.kind] || 'disc') : art(item.seed)}</span>`
  }

  /* Controls */

  /* o.lead is ready markup in the icon's place, such as a provider mark.
     o.hit: 'touch' gives a control drawn smaller than a finger a 40px
     pressable area on a phone (data-hit), with no change to its look. */
  function btn(label, o = {}) {
    const inner = `${o.lead || (o.icon ? icon(o.icon, { size: 'sm' }) : '')}${label ? esc(label) : ''}${o.end ? icon(o.end, { size: 'sm' }) : ''}`
    return `<button type="button" class="ds-btn${o.cls ? ` ${o.cls}` : ''}"${attrs(
      {
        'data-variant': o.variant,
        'data-feedback': o.feedback,
        'data-size': o.size,
        'data-icon': !label && Boolean(o.icon),
        'data-hit': o.hit,
        'aria-label': o.aria,
        'aria-pressed': o.pressed ? 'true' : undefined,
        'aria-haspopup': o.menu ? 'menu' : undefined,
        'aria-expanded': o.menu ? 'false' : undefined,
        disabled: o.disabled,
        title: o.title,
      },
    )}>${inner}</button>`
  }

  /* More, the three-dot button. o.feedback ({ phase, label }) paints the
     phase over the dots in the same box, as Button feedback does; the full
     phase is in the accessible name and tooltip. */
  const FEEDBACK_ICON = { pending: 'clock', done: 'check', failed: 'alert' }
  function moreButton(o = {}) {
    const dots = icon('more', { size: 'sm' })
    if (!o.feedback)
      return `<button type="button" aria-haspopup="menu" aria-expanded="${Boolean(o.open)}" aria-label="More actions" title="More actions">${dots}</button>`
    const label = `${o.feedback.label} · More actions`
    return `<button type="button" class="ds-btn" data-size="xs" data-icon data-feedback="${esc(o.feedback.phase)}" aria-haspopup="menu" aria-expanded="${Boolean(o.open)}" aria-label="${esc(label)}" title="${esc(label)}"${attrs({ 'aria-busy': o.feedback.phase === 'pending' ? 'true' : undefined })}><span class="ds-feedback-footprint" aria-hidden="true">${dots}</span><span class="ds-feedback-content">${icon(FEEDBACK_ICON[o.feedback.phase] || 'clock', { size: 'sm' })}<span>${esc(o.feedback.label)}</span></span></button>`
  }

  /* The play group: Play, Add to queue, More, then a provider link
     (o.provider). o.more: false leaves More out where the app has no menu;
     o.playable: false keeps More alone, for an item that cannot be played;
     o.open draws More with its menu open. o.feedback ({ phase, label })
     draws More showing the phase of an action chosen from its menu, such
     as Adding… for Add to library. The header pair starts the header's
     action row (detailHead's o.play): a labelled Play and a square Queue
     button; More stays at the end of the row. o.size: 'touch' draws the
     tile group's touch size (40px buttons on a phone), for cards at the
     Standard and Roomy grid sizes. */
  function play(place = 'row', o = {}) {
    if (place === 'header') {
      return `${btn('Play', { icon: 'play', variant: 'primary', size: 'md' })}${btn('', { icon: 'queue', size: 'md', aria: 'Add to queue', title: 'Add to queue' })}`
    }
    const controls = attrs({ disabled: o.disabled })
    const pair =
      o.playable === false
        ? ''
        : `<button type="button" aria-label="${o.playing ? 'Pause' : 'Play'}"${controls}>${icon(o.playing ? 'pause' : 'play', { size: 'sm' })}</button><button type="button" data-row-secondary="" aria-label="Add to queue"${controls}>${icon('queue', { size: 'sm' })}</button>`
    const more =
      o.more === false ? '' : moreButton({ open: o.open, feedback: o.feedback })
    const link = o.provider
      ? `<a href="#" data-row-secondary="" aria-label="Open on ${esc(PROVIDERS[o.provider].name)} (opens in a new tab)" target="_blank" rel="noopener noreferrer">${mark(o.provider, { size: 'sm', hidden: true })}</a>`
      : ''
    return `<span class="ds-play" data-place="${place}"${attrs({ 'data-size': o.size })}>${pair}${more}${link}</span>`
  }

  /* An item's group in a row or on its artwork. Albums and tracks have Play,
     Add to queue and More; films and subscription items, which cannot be
     played, have More alone; other kinds keep the pair. o.play: false draws
     no group, o.more: false leaves More out, o.feedback shows the phase of
     Add to library on More. Empty when there is nothing. */
  const MORE_KINDS = new Set(['album', 'track', 'film', 'video'])
  function itemPlay(item, place, o = {}) {
    if (o.play === false) return ''
    const playable = item.kind !== 'film' && item.kind !== 'video'
    const more = o.more !== false && MORE_KINDS.has(item.kind)
    if (!playable && !more) return ''
    return play(place, {
      playable,
      more,
      playing: o.playing,
      open: o.open,
      feedback: o.feedback,
      size: o.size,
    })
  }

  const modeGlyph = (mode) =>
    mode === 'required' ? icon('plus') : mode === 'exclude' ? icon('minus') : ''

  /* o.opens: the accessible name of the evidence the whole pill opens
     ('Sources for Quiet Machinery'). The pill is then one button with the
     layers mark after its label and a 40px pressable area on a phone. */
  function pill(label, o = {}) {
    if (o.opens)
      return `<button type="button" class="ds-pill" data-hit="touch"${attrs({ 'data-size': o.size, 'aria-expanded': 'false', 'aria-label': o.opens, title: o.opens })}><span class="ds-pill-label">${esc(label)}</span>${icon('layers')}</button>`
    const tagName = o.static ? 'span' : 'a'
    return `<${tagName} class="ds-pill"${attrs({ href: o.static ? undefined : '#', 'data-mode': o.mode, 'data-tone': o.tone, 'data-size': o.size, 'data-wrap': o.wrap ? '' : undefined })}>${o.icon ? icon(o.icon) : modeGlyph(o.mode)}<span class="ds-pill-label">${esc(label)}</span>${o.remove ? icon('x') : ''}${o.sources ? icon('layers') : ''}</${tagName}>`
  }

  /* Tag names show in title case, as the app's formatTagName writes them */
  const TAG_MINOR = new Set(['a', 'an', 'and', 'of', 'on', 'or', 'the', 'to'])
  const tagLabel = (name) =>
    name
      .split(' ')
      .map((word, i, words) =>
        i > 0 && i < words.length - 1 && TAG_MINOR.has(word)
          ? word
          : word.charAt(0).toUpperCase() + word.slice(1),
      )
      .join(' ')

  function pills(list, o = {}) {
    const max = o.max || list.length
    const shown = list.slice(0, max).map((label) => pill(label, o.pill))
    const rest = list.length - max
    return `<span class="ds-pills"${attrs({ 'data-wrap': o.wrap })}>${shown.join('')}${rest > 0 ? `<span class="ds-more">+${rest}</span>` : ''}</span>`
  }

  const count = (n, tone) =>
    `<span class="ds-count"${attrs({ 'data-tone': tone })}>${esc(n)}</span>`

  const STATUS = {
    queued: 'Queued',
    running: 'Running',
    waiting: 'Waiting',
    done: 'Done',
    failed: 'Failed',
    cancelled: 'Cancelled',
    paused: 'Paused',
    attention: 'Needs attention',
    never: 'Never',
  }
  const status = (state, label) =>
    `<span class="ds-status" data-status="${state}">${esc(label || STATUS[state])}</span>`

  /* The job indicator: a job's Status in a small bordered control that opens
     the job. name says which job; o.count is a batch's progress; o.batch
     opens the batch. Never has no job and draws no chevron. */
  function jobIndicator(state, name, o = {}) {
    const word = o.label || STATUS[state]
    const inner = `<span class="ds-status" data-status="${state}" aria-hidden="true">${esc(word)}</span>`
    if (state === 'never')
      return `<span class="ds-job" data-disabled role="img" aria-label="${esc(`${word}: ${name}`)}">${inner}</span>`
    const opens = `${o.batch ? 'Open batch' : 'Open job'}: ${name}`
    return `<a class="ds-job" href="#" title="${esc(opens)}" aria-label="${esc(`${word}${o.count ? `, ${o.count}` : ''}. ${opens}`)}">${inner}${o.count ? `<span class="ds-job-count" aria-hidden="true">${esc(o.count)}</span>` : ''}${icon('chevR', { size: 'sm' })}</a>`
  }

  /* Each provider's logo file in the app, from this folder. A provider
     without one shows a globe. */
  const PUBLIC = '../../apps/web/public/'
  const PROVIDERS = {
    spotify: { name: 'Spotify', logo: `${PUBLIC}icons/services/spotify.svg` },
    tidal: { name: 'TIDAL', logo: `${PUBLIC}icons/logos/tidal.svg` },
    lastfm: { name: 'Last.fm', logo: `${PUBLIC}icons/logos/lastfm.png` },
    discogs: { name: 'Discogs', logo: `${PUBLIC}icons/ratings/discogs.png` },
    musicbrainz: {
      name: 'MusicBrainz',
      logo: `${PUBLIC}icons/logos/musicbrainz.svg`,
    },
    rym: {
      name: 'Rate Your Music',
      short: 'RYM',
      logo: `${PUBLIC}icons/logos/rym.png`,
    },
    tmdb: { name: 'TMDb', logo: `${PUBLIC}icons/ratings/tmdb.svg` },
    omdb: { name: 'OMDb' },
    mdblist: { name: 'MDBList' },
    youtube: { name: 'YouTube', logo: `${PUBLIC}icons/logos/youtube.svg` },
    sonos: { name: 'Sonos' },
    imdb: { name: 'IMDb', logo: `${PUBLIC}icons/ratings/imdb.svg` },
    letterboxd: {
      name: 'Letterboxd',
      logo: `${PUBLIC}icons/logos/letterboxd.svg`,
    },
    trakt: { name: 'Trakt', logo: `${PUBLIC}icons/ratings/trakt.svg` },
    metacritic: {
      name: 'Metacritic',
      logo: `${PUBLIC}icons/ratings/metacritic.svg`,
    },
    rottentomatoes: {
      name: 'Rotten Tomatoes',
      logo: `${PUBLIC}icons/ratings/rottentomatoes.svg`,
    },
  }
  /* Provider logo: the logo file's shape in the muted ink, so every logo is
     the same grey, or a globe. o.hidden inside a link or beside the
     provider's name, which already name it; o.size 'sm' is 14px. A relative
     url() in a custom property resolves against the stylesheet that uses
     it, so the file's path is made absolute here, as the app's paths are. */
  function mark(id, o = {}) {
    const p = PROVIDERS[id]
    const named = o.hidden
      ? { 'aria-hidden': 'true' }
      : { role: 'img', 'aria-label': p.name, title: p.name }
    return p.logo
      ? `<span class="ds-logo"${attrs({ 'data-size': o.size, style: `--ds-logo:url("${new URL(p.logo, document.baseURI).href}")`, ...named })}></span>`
      : `<span class="ds-logo" data-none=""${attrs({ 'data-size': o.size, ...named })}>${icon('globe', { size: 'sm' })}</span>`
  }
  const provider = (id, o = {}) =>
    `<span class="ds-cell-id">${mark(id, { hidden: true })}<a href="#">${(o.short && PROVIDERS[id].short) || PROVIDERS[id].name}</a></span>`
  /* An item's service logos: one link per service, opening the item there
     in a new tab. The logo is decorative; the link names the service. */
  const logoLinks = (ids) =>
    `<span class="service-links" role="group" aria-label="Service links">${ids
      .map((id) => {
        const name = PROVIDERS[id].short || PROVIDERS[id].name
        return `<a href="#" aria-label="Open on ${esc(name)} (opens in a new tab)" title="Open on ${esc(name)} (new tab)">${mark(id, { hidden: true })}</a>`
      })
      .join('')}</span>`

  const EMPTY = '<span class="ds-empty-value">–</span>'
  /* o.opens names a score that opens its field: the score is wrapped in the
     rating button (RatingButton), whose accessible name and tooltip it is.
     o.state: 'hover' draws the pointer over it. A missing score stays EMPTY. */
  const ratingButton = (inner, o) =>
    `<button type="button" class="ds-rating-button"${attrs({ 'data-state': o.state, 'aria-label': o.opens, title: o.opens })}>${inner}</button>`
  /* The accessible name of a score that opens its field */
  const opensField = (label, value) =>
    `${label}: ${value}. Opens its field evidence.`
  function rating(source, value, o = {}) {
    if (value === null || value === undefined) return EMPTY
    const shown = `<span class="ds-rating"${attrs({ 'data-sorted': o.sorted })}><i>${esc(source)}</i>${esc(value)}</span>`
    return o.opens ? ratingButton(shown, o) : shown
  }

  function ratingWeight(label, value) {
    return `<label class="ds-rating-weight">${esc(label)}<input type="range" min="0" max="3" step="0.5" value="${value}" aria-label="${esc(label)}" aria-valuetext="${value}×"><span class="ds-num" aria-hidden="true">${value}×</span></label>`
  }

  function ratingDifference(
    value,
    difference,
    label,
    evidenceId,
    status = 'counted',
  ) {
    const text =
      difference === null
        ? value
        : `${value} (${difference > 0 ? '+' : ''}${difference.toFixed(1)})`
    const direction =
      (status === 'counted' || status === 'trimmed') &&
      difference !== null &&
      Math.abs(difference) >= 20
        ? difference > 0
          ? 'high'
          : 'low'
        : undefined
    const shown =
      status === 'votes' || status === 'outlier'
        ? `<s>${esc(text)}</s>`
        : esc(text)
    return `<button type="button" class="ds-rating-difference"${attrs({ 'aria-label': `${label}, ${text}`, title: `${label}, ${text}`, 'aria-controls': evidenceId, 'data-status': status, 'data-direction': direction })}>${shown}</button>`
  }

  function ratingPosition(values, score) {
    if (score === null) return ''
    const label = `Source ratings ${values.map((value) => value.toFixed(1)).join(', ')}. Combined score ${score.toFixed(1)} out of 100.`
    return `<span class="ds-rating-position" role="img"${attrs({ 'aria-label': label, title: label })}>${values.map((value) => `<i data-observation="counted" style="left:${value}%"></i>`).join('')}<i data-score style="left:${score}%"></i></span>`
  }

  /* o.edges draws the tab strip (TabsList edges): the row in a ds-tabstrip
     with an edge control on each side, shown on the sides marked by
     o.edges.start and o.edges.end. On a page, hydrate measures the row and
     marks the sides itself, as the app does. o.label names the tablist. */
  const tabEdge = (side) =>
    `<button type="button" class="ds-btn ds-tabstrip-edge" data-variant="ghost" data-icon tabindex="-1" aria-hidden="true" data-side="${side}" title="${side === 'start' ? 'Show earlier tabs' : 'Show later tabs'}">${icon(side === 'start' ? 'chevL' : 'chevR', { size: 'sm' })}</button>`
  function tabs(items, selected = 0, o = {}) {
    const list = `<div class="ds-tabs" role="tablist"${attrs({ 'aria-label': o.label })}>${items
      .map((item, i) => {
        const [label, n] = Array.isArray(item) ? item : [item]
        return `<button type="button" class="ds-tab" role="tab" aria-selected="${i === selected}">${esc(label)}${n !== undefined ? count(n) : ''}</button>`
      })
      .join('')}</div>`
    if (!o.edges) return list
    const more = o.edges === true ? {} : o.edges
    return `<div class="ds-tabstrip"${attrs({ 'data-more-start': Boolean(more.start), 'data-more-end': Boolean(more.end) })}>${list}${tabEdge('start')}${tabEdge('end')}</div>`
  }

  function workspaceTabs(items, selected = 0) {
    return `<div class="ds-workspace-tabs"><div class="ds-workspace-tab-list" role="tablist" aria-label="Workspace tabs">${items
      .map(({ label, glyph }, index) => {
        const closeLabel = `Close ${label} tab`
        const active = index === selected
        const tabIndex = active ? 0 : -1
        return `<span class="ds-workspace-tab" role="presentation">
          <button type="button" class="ds-btn" data-variant="ghost" role="tab" aria-selected="${active}" aria-keyshortcuts="Delete" tabindex="${tabIndex}" title="${esc(label)}"><span class="ds-workspace-tab-icon" aria-hidden="true">${icon(glyph)}</span><span class="ds-truncate">${esc(label)}</span></button>
          <button type="button" class="ds-btn" data-variant="ghost" data-size="xs" data-icon data-close tabindex="${tabIndex}" aria-label="${esc(closeLabel)}" title="${esc(closeLabel)}">${icon('x', { size: 'sm' })}</button>
        </span>`
      })
      .join(
        '',
      )}</div><button type="button" class="ds-btn" data-variant="ghost" data-icon aria-label="New tab" title="New tab">${icon('plus')}</button></div>`
  }

  function seg(items, selected = 0, o = {}) {
    return `<div class="ds-seg" role="group"${attrs({ 'aria-label': o.label, 'data-toggle': true })}>${items
      .map((item, i) => {
        const isIcon = typeof item === 'object'
        return `<button type="button"${attrs({ 'aria-pressed': String(i === selected), 'data-icon': isIcon, 'aria-label': isIcon ? item.label : undefined, 'data-value': isIcon ? item.label : item })}>${isIcon ? icon(item.icon, { size: 'sm' }) : esc(item)}</button>`
      })
      .join('')}</div>`
  }

  const VIEWS = [
    { icon: 'grid', label: 'Grid' },
    { icon: 'list', label: 'List' },
    { icon: 'table', label: 'Table' },
  ]

  function search(placeholder, o = {}) {
    return `<label class="ds-search"${attrs({ style: o.width ? `flex:none;width:${o.width}px` : undefined })}>${icon('search', { size: 'sm' })}<input type="search" placeholder="${esc(placeholder)}"${attrs({ value: o.value })} />${o.ai ? btn('', { icon: 'sparkles', size: 'xs', variant: 'ghost', aria: 'AI search' }) : ''}</label>`
  }

  const select = (options, o = {}) =>
    `<select class="ds-select"${attrs({ 'aria-label': o.label, 'data-size': o.size })}>${[]
      .concat(options)
      .map((x) => `<option>${esc(x)}</option>`)
      .join('')}</select>`

  /* Sort picker: the select's box at a fixed width; a long name is cut short
     and shown in full on hover. It opens the field list. */
  const sortPick = (label) =>
    `<button type="button" class="ds-select ds-sort" aria-haspopup="listbox" aria-expanded="false" aria-label="Sort by: ${esc(label)}" title="${esc(label)}">${esc(label)}</button>`

  /* The open field list. fields: [label, chosen]; o.query is the typed text,
     o.active the row the keyboard is on. The app shows it as a top-layer
     popover; these pages draw it in the flow. */
  function sortList(fields, o = {}) {
    const items = fields
      .map(
        ([label, on], i) =>
          `<button type="button" role="option" aria-selected="${Boolean(on)}" class="ds-menu-item"${attrs({ 'data-active': i === o.active })}>${on ? icon('check', { size: 'sm' }) : '<span class="ds-menu-slot"></span>'}${esc(label)}</button>`,
      )
      .join('')
    return `<div class="ds-pop ds-sortpop" style="position:static"><label class="ds-search">${icon('search', { size: 'sm' })}<input type="search" placeholder="Find a field" aria-label="Find a field"${attrs({ value: o.query })} /></label><div class="ds-sortpop-list" role="listbox" aria-label="Sort by">${items || '<p class="ds-sortpop-none">No field matches</p>'}</div></div>`
  }

  /* The one button for filters, columns and grid size. o.short: the icon and
     the number of filters that are on, for lists inside a detail. */
  function filtersBtn(o = {}) {
    const n = o.count || 0
    const name = n
      ? `Filters, columns and grid size, ${n} ${n === 1 ? 'filter' : 'filters'} on`
      : 'Filters, columns and grid size'
    return `<button type="button" class="ds-btn" data-filters="${o.short ? 'short' : 'full'}" aria-haspopup="dialog" aria-expanded="false" aria-label="${name}" title="${name}">${icon('filter', { size: 'sm' })}<span>${n ? `Filters · ${n}` : 'Filters'}</span>${n ? count(n) : ''}</button>`
  }

  /* Under the toolbar of a Browse list inside a detail: the active filters
     and Clear all, then the count and the link to the same result in Browse. */
  function filterLine(o = {}) {
    const active = o.filters && o.filters.length
    return `<div class="ds-filterline">${active ? `${o.filters.map((filter) => (Array.isArray(filter) ? pill(filter[0], { mode: filter[1], remove: true }) : pill(filter, { remove: true }))).join('')}${btn('Clear all', { variant: 'link', size: 'xs' })}` : ''}${o.count ? `<span class="ds-toolbar-count">${esc(o.count)}</span>` : ''}${o.link ? btn(o.link, { variant: 'link' }) : ''}</div>`
  }

  /* Browse toolbar. Order: actions, search, sort, direction, view, library
     scope toggle, Tags panel, Filters, count. On a list with a view switch,
     grid size and columns are in the Filters drawer, so the button shows
     whenever there are filters, a Grid view or columns. A table without a
     view switch keeps its Columns button. o.short draws the short Filters
     button; leave out o.count when the count is on the filter line. o.tools
     is markup between the view switch and Filters (the scope toggle and the
     Tags panel button); o.searchEnd is markup that ends the search row on a
     phone, drawn with the search in one row. */
  function toolbar(o) {
    const views = o.view !== undefined
    const filters = o.filters !== false || o.view === 0 || (o.columns && views)
    const find = search(o.placeholder, { ai: o.ai !== false, value: o.query })
    return `<div class="ds-toolbar">${o.actions || ''}${o.searchEnd ? `<span class="g-searchrow">${find}${o.searchEnd}</span>` : find}${
      o.sort
        ? `${sortPick(o.sort[0])}${btn('', { icon: o.dir || 'down', aria: o.dir === 'up' ? 'Sort descending' : 'Sort ascending' })}`
        : ''
    }${o.extra || ''}${views ? seg(VIEWS, o.view, { label: 'View' }) : ''}${o.tools || ''}${
      filters ? filtersBtn({ count: o.filterCount, short: o.short }) : ''
    }${o.columns && !views ? btn('Columns', { icon: 'columns' }) : ''}${o.count != null ? `<span class="ds-toolbar-count">${esc(o.count)}</span>` : ''}</div>`
  }

  /* The library scope toggle: Include outside library, icon only */
  const scopeToggle = (pressed) =>
    `<button type="button" class="ds-btn" data-icon aria-pressed="${Boolean(pressed)}" aria-label="Include outside library" title="Include outside library · In library">${icon('library', { size: 'sm' })}</button>`

  /* The Tags panel button: pressed while the panel is docked above 700px;
     on a phone (o.phone) it opens the sheet and has no pressed state */
  const tagsPanelButton = (o = {}) =>
    `<button type="button" class="ds-btn" data-icon${attrs(o.phone ? { 'aria-haspopup': 'dialog' } : { 'aria-pressed': String(Boolean(o.pressed)) })} aria-label="Tags panel" title="Tags of these results">${icon('tag', { size: 'sm' })}</button>`

  /* The Filters drawer. sections: [title, body], in the order View, Columns
     (Table view only), then the filters. */
  const filtersDrawer = (sections) =>
    `<aside class="ds-inspector"><div class="ds-inspector-bar"><div class="ds-crumbs"><b>Filters and view</b></div>${btn('', { icon: 'x', variant: 'ghost', aria: 'Close filters' })}</div><div class="ds-inspector-body">${sections.map(([title, body], i) => section(title, body, { flush: i === 0 })).join('')}</div></aside>`

  const checkRow = (label, on) =>
    `<label class="ds-checkrow"><input type="checkbox" class="ds-check"${on ? ' checked' : ''} /> ${esc(label)}</label>`

  /* Tag location: Auto, then the levels, disabled while Auto is ticked.
     levels: [label, ticked]; o.hint: the line under them. */
  const tagLocation = (levels, o = {}) => {
    const auto = !levels.some(([, on]) => on)
    const box = (label, on, off) =>
      `<label class="ds-checkrow"><input type="checkbox" class="ds-check"${on ? ' checked' : ''}${off ? ' disabled' : ''} /> ${esc(label)}</label>`
    return `<div class="ds-levels" role="group" aria-label="Tag location">${box('Auto: most detailed', auto)}<div class="ds-levels" data-indent>${levels.map(([label, on]) => box(label, on, auto)).join('')}</div>${o.hint ? `<span class="ds-muted">${esc(o.hint)}</span>` : ''}</div>`
  }

  /* Table. cols: { h, c(row, i), end, w, sort, ariaSort, raw, sticky, edge }
     sticky is the column's left offset in px; edge marks the last sticky
     column. ariaSort marks the sorted column of a header drawn as raw
     markup. o: layout, rows, density, cls, label (the table's name), style. */
  const stick = (c) =>
    c.sticky === undefined
      ? {}
      : {
          'data-sticky': c.edge ? 'edge' : '',
          style: `${c.w ? `width:${c.w}px;` : ''}--ds-sticky-left:${c.sticky}px`,
        }
  /* A cell's attributes. c.level gives the level, from 0, of a row in a tree
     with hairlines; it goes on the identity cell. */
  const cellAttrs = (c, r) => {
    const at = { 'data-align': c.end ? 'end' : undefined, ...stick(c) }
    if (!c.level) return attrs(at)
    const level = c.level(r)
    return attrs({
      ...at,
      'data-level': level,
      style:
        [at.style, level ? `--ds-depth:${level}` : '']
          .filter(Boolean)
          .join(';') || undefined,
    })
  }
  function table(cols, rows, o = {}) {
    const head = cols
      .map((c) => {
        const label = c.raw ? c.h : esc(c.h || '')
        const inner =
          c.sort !== undefined
            ? `<button type="button" class="ds-th-sort">${label}${c.sort ? icon(c.sort === 'ascending' ? 'up' : 'down') : ''}</button>`
            : label
        const resizer = c.resize
          ? `<span class="ds-th-resizer" role="separator" aria-orientation="vertical" aria-label="Resize ${esc(c.h || '')}" tabindex="0"></span>`
          : ''
        const heading =
          o.columnFilters && c.h
            ? `<div class="secondary-table-heading">${inner}<button type="button" class="secondary-cell-action" aria-label="Filter ${esc(c.h)}">${icon('filter')}</button></div>`
            : inner
        return `<th${attrs({ 'data-align': c.end ? 'end' : undefined, style: c.w ? `width:${c.w}px` : undefined, 'aria-sort': c.sort || c.ariaSort || undefined, ...stick(c) })}>${heading}${resizer}</th>`
      })
      .join('')
    const body = rows
      .map((r, i) =>
        r._group || r._groupHtml
          ? `<tr data-group><td colspan="${cols.length}">${r._groupHtml || esc(r._group)}</td></tr>`
          : `<tr${attrs(o.row ? o.row(r, i) : {})}>${cols.map((c) => `<td${cellAttrs(c, r)}>${c.c(r, i)}</td>`).join('')}</tr>`,
      )
      .join('')
    return `<table class="ds-table${o.cls ? ` ${o.cls}` : ''}"${attrs({ 'data-layout': o.layout, 'data-rows': o.rows, 'data-touch': o.touch, 'data-density': o.density, 'aria-label': o.label, style: o.style })}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
  }

  const checkCol = (isChecked, o = {}) => ({
    h: '<input type="checkbox" class="ds-check" aria-label="Select all" />',
    raw: true,
    w: 36,
    sticky: o.sticky ? 0 : undefined,
    c: (r, i) =>
      `<input type="checkbox" class="ds-check" aria-label="Select row"${isChecked && isChecked(r, i) ? ' checked' : ''} />`,
  })

  /* o.thumb: false leaves the artwork out; 'slot' keeps its place empty
     (ds-thumb-slot), so the title lines up under titles that have one. */
  const THUMB_SLOT = '<span class="ds-thumb-slot" aria-hidden="true"></span>'
  function idCell(item, o = {}) {
    const lead =
      o.thumb === false ? '' : o.thumb === 'slot' ? THUMB_SLOT : thumb(item)
    return `<span class="ds-cell-id">${lead}<a class="ds-cell-title" href="#">${esc(item.title)}</a>${itemPlay(item, 'row', o)}${o.actions || ''}</span>`
  }

  /* An album's own tracklist (its Overview's Tracks): selection, #, Title,
     Artists on a compilation (o.compilation), Duration, Scrobbles, Share, at
     the app's widths. A row whose cover is the album's (album.seed) leaves
     it out; while another row shows a cover it keeps an empty slot, and with
     no cover in the list the Title column is 32px narrower. o.phone: the
     phone sheet (Title 248px, Play and More only). o.row: row attributes. */
  const coverRepeats = (album, r) => r.seed === album.seed
  function albumTrackTable(album, rows, o = {}) {
    const covers = rows.some((r) => !coverRepeats(album, r))
    const most = Math.max(...rows.map((r) => r.plays))
    const title = (r) => {
      const cell = idCell(r, {
        thumb: !covers ? false : coverRepeats(album, r) ? 'slot' : undefined,
        playing: o.playing === r.n,
      })
      return o.phone
        ? cell.replace(
            /<button type="button" data-row-secondary="" aria-label="Add to queue">[\s\S]*?<\/button>/,
            '',
          )
        : cell
    }
    const cols = [
      checkCol(null, { sticky: true }),
      {
        h: '#',
        w: 56,
        end: true,
        sort: 'ascending',
        sticky: 36,
        c: (r) => `<span class="ds-muted">${r.n}</span>`,
      },
      {
        h: 'Title',
        w: (o.phone ? 248 : 280) - (covers ? 0 : 32),
        sort: '',
        sticky: 92,
        edge: true,
        c: title,
      },
      ...(o.compilation
        ? [{ h: 'Artists', w: 180, sort: '', c: (r) => link(r.by) }]
        : []),
      { h: 'Duration', w: 110, end: true, sort: '', c: (r) => r.duration },
      { h: 'Scrobbles', w: 110, end: true, sort: '', c: (r) => r.plays },
      {
        h: 'Share',
        w: 120,
        c: (r) => (r.plays ? meter(Math.round((r.plays / most) * 100)) : EMPTY),
      },
    ]
    const width = cols.reduce((sum, c) => sum + c.w, 0)
    return table(cols, rows, {
      layout: 'fixed',
      label: 'Album tracks',
      style: `width:${width}px`,
      row: o.row,
    })
  }

  /* A title over one line of description, as in the Providers table.
     o.tone ('danger' or 'attention') draws the line as the reason a row
     needs attention, in the tone of its problem. */
  const cellTwo = (title, sub, o = {}) =>
    `<span class="ds-cell-two"><a class="ds-cell-title" href="#">${esc(title)}</a><span class="ds-cell-sub"${attrs({ 'data-tone': o.tone, title: sub })}>${esc(sub)}</span></span>`
  /* The one fix of a row that needs attention, at the end of its identity
     cell: an extra-small button */
  const cellFix = (label) =>
    `<span class="ds-cell-actions ds-cell-fix">${btn(label, { size: 'xs' })}</span>`

  /* What a record is made of. partToggle: the chevron before the title,
     named for its current state; PART_SLOT: the chevron's space on a row
     with nothing to open; partTitle: a part row's identity cell, a provider's
     mark then the part's title. Part rows are tr[data-part] under the
     record's row. */
  const partToggle = (label, open) =>
    `<button type="button" class="ds-btn ds-part-toggle" data-variant="ghost" data-size="xs" data-icon aria-expanded="${Boolean(open)}" aria-label="${esc(label)}">${icon(open ? 'chevD' : 'chevR', { size: 'sm' })}</button>`
  const PART_SLOT = '<span class="ds-part-slot" aria-hidden="true"></span>'
  const partTitle = (providerId, title) =>
    `<span class="ds-cell-id ds-part-title">${mark(providerId, { hidden: true })}<span class="ds-truncate">${esc(title)}</span></span>`

  /* A group row that carries actions: the buttons (markup), then the
     evidence, cut short. Pass it to table() as a row's _groupHtml. */
  const groupActions = (buttons, evidence) =>
    `<span class="ds-group-actions">${buttons}${evidence ? `<span class="ds-group-evidence" title="${esc(evidence)}">${esc(evidence)}</span>` : ''}</span>`

  /* Require and Exclude for one tag: plus, then minus, in the slot after its
     row's first count (see countShare). mode is the tag's mode in the
     filter; the button of that mode is pressed. */
  const tagModes = (name, mode) => {
    const modeButton = (glyph, verb, on) =>
      `<button type="button" class="ds-btn" data-variant="ghost" data-size="xs" data-icon aria-pressed="${on}" aria-label="${verb} ${esc(name)}" title="${verb} ${esc(name)}">${icon(glyph, { size: 'sm' })}</button>`
    return `<span class="ds-cell-actions">${modeButton('plus', 'Require', mode === 'required')}${modeButton('minus', 'Exclude', mode === 'exclude')}</span>`
  }

  /* A tag's name as one button (TagNameButton): the row's title, or with a
     mode the tag's chip, a pill whose label wraps. */
  const tagName = (name, mode, title) =>
    mode
      ? `<button type="button" class="ds-pill" data-mode="${mode}" data-size="md" data-wrap=""${attrs({ title })}>${modeGlyph(mode)}<span class="ds-pill-label">${esc(name)}</span>${icon('x')}</button>`
      : `<button type="button" class="ds-tag-name"${attrs({ title })}>${esc(name)}</button>`

  /* A row's count, then one slot (CountShare): the share at rest, the
     actions while the row is pointed at or holds the focus. o.touch: the
     actions always show and the share is under the count. */
  const countShare = (number, share, o = {}) => {
    const value = `<span class="ds-count-share-value ds-num">${share}</span>`
    return `<span class="ds-count-share"${attrs({ 'data-actions': o.actions ? '' : undefined, 'data-touch': o.touch ? '' : undefined })}><span class="ds-count-share-number">${number}${o.touch ? value : ''}</span><span class="ds-count-share-slot">${o.touch ? '' : value}${o.actions || ''}</span></span>`
  }

  /* Work area: a side pane (sidePane) docked left of the results, each
     scrolling on its own. results is the results' own scroll area. */
  const workArea = (pane, results) =>
    `<div class="ds-workarea">${pane}${results}</div>`
  /* A pane docked left of the results, then its divider. o.label names the
     pane, o.divider the divider and o.width is the pane's width, the rail's
     × 1.9 when left out. page() fills in the divider's values. */
  const sidePane = (html, o = {}) =>
    `<aside class="ds-sidepane"${attrs({ 'aria-label': o.label, style: `${o.width ? `width:${o.width};` : ''}min-width:320px;max-width:max(320px, 100% - 300px)` })}>${html}</aside><div class="ds-sidepane-divider" role="separator" aria-label="${esc(o.divider || 'Resize pane')}" aria-orientation="vertical" aria-valuemin="320" tabindex="0" title="Drag to resize; double-click to reset; use arrow keys when focused"></div>`

  /* The row above the tag tree: Find a tag, Expand all and, outside the
     phone sheet, the widen button. o: find (the text in the field, which
     disables Expand all), openAll, wide (the widen button pressed), sheet. */
  const tagTreeHead = (o = {}) =>
    `<div class="g-tag-head"><label class="ds-search">${icon('search', { size: 'sm' })}<input type="search" placeholder="Find a tag" aria-label="Find a tag"${attrs({ value: o.find })} /></label>${btn(o.openAll ? 'Collapse all' : 'Expand all', { variant: 'ghost', size: 'xs', disabled: Boolean(o.find) })}${o.sheet ? '' : `<button type="button" class="ds-btn" data-variant="ghost" data-size="xs" data-icon aria-pressed="${Boolean(o.wide)}" aria-label="Counts per tag location and in the library" title="Counts per tag location and in the library">${icon('expand', { size: 'sm' })}</button>`}</div>`

  /* The content of the tags panel and its sheet: the row above, then the
     tree in its own scroll area. o is passed to both. */
  const tagPanel = (rows, o) =>
    `${tagTreeHead(o)}<div class="ds-table-wrap">${tagTree(rows, o)}</div>`

  /* The tags of a list's results, as the one table in compact density.
     rows: { kind: 'with' | 'without' | 'tag' | 'outside', name, depth,
     open (true, false; leave out on a row without listed subtags),
     subtags, mode (the tag's mode in the filter), context (listed only for
     a match beneath it), pointed (drawn as under the pointer), count and
     the counts per location and library }. o: plural ('albums'), total (the
     results), locations (columns after the first count: 'track', 'album',
     'artist', 'library'), sheet (the phone sheet: touch rows, nothing
     pinned, Tag and the first count as wide as the screen), touch (touch
     rows outside the sheet). Tag takes the width the other columns leave. */
  const TAG_WIDTHS = { tag: 214, count: 104, location: 92, library: 78 }
  const TAG_COLUMN = {
    track: [
      'Track tags',
      'track tags',
      'Results with the tag among the track’s own tags',
    ],
    album: [
      'Album tags',
      'album tags',
      'Results with the tag among the album’s tags',
    ],
    artist: [
      'Artist tags',
      'artist tags',
      'Results with the tag among the artists’ tags',
    ],
  }
  const tagShare = (pct) =>
    pct >= 99.5 || pct < 0.5
      ? `${pct.toFixed(pct ? 1 : 0).replace(/\.0$/, '')}%`
      : `${Math.round(pct)}%`
  function tagTree(rows, o) {
    const plural = o.plural
    const Plural = plural.charAt(0).toUpperCase() + plural.slice(1)
    const touch = Boolean(o.sheet || o.touch)
    const n = (value) => Number(value).toLocaleString('en')
    const what = (r) =>
      r.kind === 'with'
        ? 'with tags'
        : r.kind === 'without'
          ? 'without tags'
          : `with ${r.name}`
    const number = (r, key, where) => {
      const value = r[key] || 0
      if (!value) return '<span class="ds-muted g-tag-none">—</span>'
      const label = `${n(value)} ${plural} ${what(r)} · ${where}. Show them.`
      return `<button type="button" class="ds-btn" data-variant="ghost" data-size="xs" aria-label="${esc(label)}" title="${esc(label)}">${n(value)}</button>`
    }
    const share = (r) => {
      const pct = o.total ? ((r.count || 0) / o.total) * 100 : 0
      return countShare(
        number(r, 'count', 'the current results'),
        tagShare(pct),
        { touch, actions: r.kind ? '' : tagModes(r.name, r.mode) },
      )
    }
    const SPACER =
      '<span style="flex:none;width:var(--ds-h-xs)" aria-hidden="true"></span>'
    const tagCell = (r) => {
      if (r.kind === 'with' || r.kind === 'without')
        return `<span class="ds-cell-id">${SPACER}<span class="ds-tag-name">${r.kind === 'with' ? 'With tags' : 'Without tags'}</span></span>`
      const toggle =
        r.open === undefined
          ? SPACER
          : `<button type="button" class="ds-btn" data-variant="ghost" data-size="xs" data-icon aria-expanded="${r.open}" aria-label="${r.open ? 'Hide' : 'Show'} subtags of ${esc(r.name)}">${icon(r.open ? 'chevD' : 'chevR')}</button>`
      const name =
        r.kind === 'outside'
          ? `<span class="ds-tag-name">${esc(r.name)}</span>`
          : tagName(
              r.name,
              r.mode,
              r.mode
                ? 'Remove this filter'
                : `Match any: show ${plural} with ${r.name}`,
            )
      const subtags = r.subtags
        ? `<span class="ds-cell-note ds-num" title="${r.subtags} subtags in these results">${r.subtags}</span>`
        : ''
      return `<span class="ds-cell-id">${toggle}${name}${subtags}</span>`
    }
    const sortButton = (label, key, title) =>
      `<button type="button" class="ds-th-sort"${attrs({ title })}>${esc(label)}${o.sort === key ? icon(o.dir === 'asc' ? 'up' : 'down') : ''}</button>`
    const sorted = (key) =>
      o.sort === key
        ? o.dir === 'asc'
          ? 'ascending'
          : 'descending'
        : undefined
    const pin = o.sheet ? {} : { sticky: 0, edge: true }
    const cols = [
      {
        h: sortButton('Tag', 'name'),
        raw: true,
        level: (r) => r.depth || 0,
        ariaSort: sorted('name'),
        ...pin,
        c: tagCell,
      },
      {
        h: sortButton(
          Plural,
          'count',
          `${Plural} in the current results that a Tags filter on the row would match, subtags included`,
        ),
        raw: true,
        w: TAG_WIDTHS.count,
        end: true,
        ariaSort: sorted('count'),
        c: share,
      },
      ...(o.locations || []).map((key) =>
        key === 'library'
          ? {
              h: sortButton(
                'Library',
                'library',
                `${Plural} in the whole library, without the current filters`,
              ),
              raw: true,
              w: TAG_WIDTHS.library,
              end: true,
              ariaSort: sorted('library'),
              c: (r) => number(r, 'library', 'the library'),
            }
          : {
              h: sortButton(TAG_COLUMN[key][0], key, TAG_COLUMN[key][2]),
              raw: true,
              w: TAG_WIDTHS.location,
              end: true,
              ariaSort: sorted(key),
              c: (r) => number(r, key, TAG_COLUMN[key][1]),
            },
      ),
    ]
    const beyond = cols.slice(2).reduce((sum, c) => sum + c.w, 0)
    return table(cols, rows, {
      layout: 'fixed',
      density: 'compact',
      cls: 'g-tagtree',
      label: `Tags of the matching ${plural}`,
      touch: touch ? '' : undefined,
      style: `width:${o.sheet ? `calc(100% + ${beyond}px)` : '100%'};min-width:${TAG_WIDTHS.tag + TAG_WIDTHS.count + beyond}px`,
      row: (r) => ({
        class: r.pointed ? 'g-pointed' : undefined,
        'data-summary':
          r.kind === 'with' || r.kind === 'without' ? '' : undefined,
        'data-context': r.context ? '' : undefined,
      }),
    })
  }

  /* A toolbar button that switches the list to another view of its rows and
     back: an icon, the label, then how many the view holds (o.count).
     o.lead is ready markup in the icon's place, such as a provider mark for
     a toggle that searches that provider; o.aria and o.title name it. */
  const toolbarToggle = (label, o = {}) =>
    `<button type="button" class="ds-btn" aria-pressed="${Boolean(o.pressed)}"${attrs(o.iconOnly ? { 'aria-label': label, title: label, 'data-icon': true } : { 'aria-label': o.aria, title: o.title })}>${o.lead || (o.icon ? icon(o.icon, { size: 'sm' }) : '')}${o.iconOnly ? '' : esc(label)}${o.count === undefined ? '' : count(Number(o.count).toLocaleString('en'))}</button>`

  /* o.playSize: 'touch' for the tile group's touch size (see play) */
  function card(item, o = {}) {
    const controls = itemPlay(item, 'tile', {
      play: o.play,
      more: o.more,
      open: o.open,
      playing: o.state === 'playing',
      size: o.playSize,
    })
    return `<article class="ds-card"${attrs({ 'data-state': o.state, 'data-meter': Boolean(o.meter), 'aria-selected': o.selected ? 'true' : undefined })}>${artBox(item, { controls, badge: o.badge })}<a class="ds-card-title" href="#">${esc(item.title)}</a>${item.by ? `<span class="ds-card-by">${esc(item.by)}</span>` : ''}<span class="ds-card-meta">${(o.meta || []).join('')}</span>${o.meter || ''}${o.tags !== false && item.tags && item.tags.length ? pills(item.tags, { max: 2 }) : ''}</article>`
  }

  /* Cards whose artwork carries a badge, at rest and on hover, as gallery
     items: a video with its duration and a film poster with Needs ID, then
     the video at the smallest grid size, where the gap closes. The tile
     group sits above the badge (ds-art[data-badge]). */
  function badgeCards() {
    const [video] = VIDEOS
    const [film] = FILMS
    const item = (entry, badge, meta, width, state, caption) =>
      g.item(
        `<div style="width:${width}px">${card(entry, { badge, meta: [meta], tags: false, state })}</div>`,
        caption,
      )
    const videoMeta = `<span>${video.published}</span>`
    return [
      [video, video.duration, videoMeta, 220, 'video'],
      [film, 'Needs ID', `<span>${film.year}</span>`, 132, 'poster'],
    ]
      .flatMap(([entry, badge, meta, width, kind]) =>
        [undefined, 'hover'].map((state) =>
          item(
            entry,
            badge,
            meta,
            width,
            state,
            `${kind} · ${state ? 'hover, focus, touch' : 'at rest'}`,
          ),
        ),
      )
      .concat(
        item(
          video,
          video.duration,
          videoMeta,
          104,
          'hover',
          'video · smallest size, the gap closes',
        ),
      )
  }

  function row(item, o = {}) {
    const controls = itemPlay(item, 'row', {
      play: o.play,
      more: o.more,
      open: o.open,
      playing: o.state === 'playing',
    })
    return `<div class="ds-row"${attrs({ 'data-state': o.state, 'aria-selected': o.selected ? 'true' : undefined })}>${thumb(item)}<div class="ds-row-main"><a class="ds-row-title" href="#">${esc(item.title)}</a><span class="ds-row-by">${esc(o.by || item.by || '')}</span></div>${controls || '<span></span>'}<div class="ds-row-tags">${item.tags ? pills(item.tags, { max: o.maxTags || 3 }) : ''}</div><div class="ds-row-meta">${(o.meta || []).join('')}</div></div>`
  }

  /* A result on the Search page: artwork, title, one line (o.line), then
     the kind's own controls (o.play: false for none, o.more: false for no
     More). Outside the library (o.outside) More holds Add to library; a kind
     whose group has no More gets More alone after it. o.selected highlights
     the row the arrow keys are on. o.provider ('spotify') draws a row of a
     provider's section: albums and tracks get Play, Add to queue, More (Add
     to Library) and the provider link; other kinds the link alone.
     o.source draws a source played from (Recently played from): Play, Add
     to queue and More on every kind, Pause while it plays (o.playing, the
     row in the playing state); a removed source (o.removed) has its title as
     plain text and More alone. o.icon puts a page icon in the artwork's
     place, for a Browse or search source; o.opens names what the title
     opens, in its tooltip. o.state: 'hover'. */
  function searchRow(item, o = {}) {
    const providerPlayable =
      Boolean(o.provider) && (item.kind === 'album' || item.kind === 'track')
    let controls
    if (o.source)
      controls = play('row', { playable: !o.removed, playing: o.playing })
    else if (o.provider)
      controls = play('row', {
        playable: providerPlayable,
        more: providerPlayable,
        provider: o.provider,
      })
    else if (o.outside) {
      controls = itemPlay(item, 'row', { play: o.play })
      if (!MORE_KINDS.has(item.kind))
        controls += play('row', { playable: false })
    } else controls = itemPlay(item, 'row', { play: o.play, more: o.more })
    const by = Array.isArray(o.line)
      ? o.line
          .map((part) =>
            typeof part === 'string' ? esc(part) : link(part.link),
          )
          .join(' · ')
      : esc(o.line || '')
    const art = o.icon
      ? `<span class="ds-thumb">${icon(o.icon)}</span>`
      : thumb(item)
    const title = o.removed
      ? `<span class="ds-row-title">${esc(item.title)}</span>`
      : `<a class="ds-row-title" href="#"${attrs({ title: o.opens ? `Open ${o.opens}` : undefined })}>${esc(item.title)}</a>`
    return `<div class="ds-row"${attrs({ 'data-state': o.playing ? 'playing' : o.state, 'aria-selected': o.selected ? 'true' : undefined })}>${art}<div class="ds-row-main">${title}<span class="ds-row-by">${by}</span></div><span class="ds-actions">${controls}</span><div class="ds-row-tags"></div><div class="ds-row-meta"></div></div>`
  }

  /* Recently played from, on the start page above Recently opened: up to
     eight sources, newest first. A source: { kind, seed, icon, title,
     line: [kind, detail], when, playing, opens, removed }, in the Search
     page's compact list. Nothing is drawn for no sources. o.hover: the
     index of the row under the pointer. */
  const RECENT_SOURCES = 8
  function recentSources(sources, o = {}) {
    if (!sources.length) return ''
    const rows = sources.slice(0, RECENT_SOURCES).map((s, i) =>
      searchRow(s, {
        source: true,
        icon: s.icon,
        playing: s.playing,
        removed: s.removed,
        opens: s.opens,
        state: o.hover === i ? 'hover' : undefined,
        line: [...s.line, s.playing ? 'Playing now' : s.when].join(' · '),
      }),
    )
    return section(
      'Recently played from',
      `<div class="ds-list" data-compact>${rows.join('')}</div>`,
      { flush: true },
    )
  }

  /* The Search page's column: the field, Include outside library and the
     Spotify toggle (o.provider), the status line, then o.body (sections of
     searchRow lists, a provider's section last). */
  function searchScreen(o = {}) {
    return `<div class="g-search"><div class="ds-toolbar">${search('Search albums, tracks, artists, playlists, collections, films', { value: o.query })}${toolbarToggle('Include outside library', { icon: 'library', iconOnly: true, pressed: o.outside })}${toolbarToggle('Spotify', { lead: mark('spotify', { size: 'sm', hidden: true }), aria: 'Search Spotify', title: 'Search Spotify as well · plays on your Spotify devices', pressed: o.provider })}</div><div class="g-search-status"><span class="ds-toolbar-count">${esc(o.status || '')}</span></div>${o.notice || ''}${o.body || ''}</div>`
  }

  /* Compact album recommendations. Track recommendations use Tracks Browse. */
  const SUGGESTION = {
    library: 'In library',
    spotify: 'On Spotify',
    none: 'Not on Spotify',
    unsearched: 'Not looked up on Spotify',
  }
  function suggestion(s, o = {}) {
    const linked = s.state === 'library'
    const service = s.state === 'spotify' ? 'Spotify' : 'TIDAL'
    const title = linked
      ? `<a class="ds-row-title" href="#">${esc(s.title)}</a>`
      : `<span class="ds-row-title">${esc(s.title)}</span>`
    const open = linked
      ? ''
      : btn('', {
          icon: 'external',
          size: 'xs',
          variant: 'ghost',
          aria: `Open on ${service} (opens in a new tab)`,
          title: `Open on ${service} (new tab)`,
        })
    const playable = linked || s.state === 'spotify'
    const badges = s.genres?.length
      ? `<span class="ds-pills" data-wrap role="group" aria-label="Genres">${s.genres.map((genre) => pill(genre, { static: true })).join('')}</span>`
      : ''
    const by = esc([s.by, s.meta, SUGGESTION[s.state]].join(' · '))
    // Outside the library More holds Add to library and Add to playlist…;
    // it stays alone where the album cannot be played.
    const controls = play('row', { playable, feedback: o.feedback })
    return `<div class="ds-row ds-suggestion" data-action${attrs({ 'data-state': o.state })}>${thumb(s)}<div class="ds-row-main">${title}<span class="ds-row-by">${by}</span>${badges}</div>${controls}<div class="ds-row-tags"></div><div class="ds-row-meta"></div><span class="ds-actions">${open}</span></div>`
  }
  /* A list row still loading, in a compact list with a trailing action */
  const skelRow = () =>
    `<div class="ds-row" data-action aria-hidden="true"><span class="ds-thumb ds-skel"></span><div class="ds-row-main ds-skel-lines"><span class="ds-skel" style="width:60%"></span><span class="ds-skel" style="width:38%"></span></div><span></span><span></span></div>`

  const listHead = (labels, o = {}) =>
    `<div class="ds-listhead"><span style="width:${o.thumb || 40}px"></span><span>${labels[0]}</span><span style="width:${o.play === undefined ? 76 : o.play}px"></span><span>${labels[1] || ''}</span><div class="ds-row-meta">${labels.slice(2).join('')}</div></div>`

  /* Facts, stats, sections */

  const facts = (list) =>
    `<dl class="ds-facts">${list.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>`
  const kv = (list) =>
    `<dl class="ds-kv">${list.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`
  /* o.href makes the whole stat a link to the page the figure comes from. */
  const stat = (value, label, o = {}) => {
    const tag = o.href ? 'a' : 'div'
    return `<${tag} class="ds-stat"${attrs({ 'data-tone': o.tone, href: o.href, title: o.title })}><span class="ds-stat-value">${value}${o.extra || ''}</span><span class="ds-stat-label">${esc(label)}</span></${tag}>`
  }
  const stats = (list) =>
    `<div class="ds-stats">${list.map((s) => stat(...s)).join('')}</div>`

  /* o.mark is markup before the title, such as a provider mark */
  function section(title, body, o = {}) {
    return `<section class="ds-section"${attrs({ 'data-flush': o.flush, 'data-group': o.group })}>${title ? `<div class="ds-section-head">${o.mark || ''}<h3>${esc(title)}</h3>${o.note ? `<span class="ds-muted">${o.note}</span>` : ''}${o.aside ? `<span class="ds-section-aside">${o.aside}</span>` : ''}</div>` : ''}${body}</section>`
  }

  const meter = (pct, tone, inline = false) => {
    const tag = inline ? 'span' : 'div'
    return `<${tag} class="ds-meter"${attrs({ 'data-tone': tone })}><i style="width:${pct}%"></i></${tag}>`
  }
  const progress = (done, total, o = {}) => {
    const pct = Math.round((done / total) * 100)
    const full = `${done.toLocaleString('en')} of ${total.toLocaleString('en')}`
    return `<div class="ds-progress"${o.compact ? ` title="${full}"` : ''}>${meter(pct)}<span>${o.compact ? `${pct}%` : `${done} / ${total}`}</span></div>`
  }

  function coverage(label, have, total, o = {}) {
    const missing = total - have
    return `<div class="ds-coverage"><span>${esc(label)}</span>${meter(Math.round((have / total) * 100), o.tone)}<span class="ds-muted ds-num">${have} of ${total}</span>${missing ? btn(o.action || `Queue ${missing}`, { size: 'xs' }) : `<span class="ds-muted ds-coverage-done">Complete</span>`}</div>`
  }

  function source(o) {
    const actions =
      o.actions ||
      `${btn('', { icon: 'refresh', size: 'xs', variant: 'ghost', aria: 'Refresh from provider' })}${btn('', { icon: 'external', size: 'xs', variant: 'ghost', aria: `Open on ${PROVIDERS[o.p].name} (opens in a new tab)`, title: `Open on ${PROVIDERS[o.p].name} (new tab)` })}`
    return `<details class="ds-source"${attrs({ open: o.open })}><summary>${icon('chevR')}${mark(o.p, { hidden: true })}<span class="ds-source-main"><span class="ds-source-line"><a class="ds-source-name" href="#">${PROVIDERS[o.p].name}</a>${status(o.match[0], o.match[1])}</span><span class="ds-source-id">${esc(o.id)}</span></span><span class="ds-source-when"><span>${esc(o.when)}</span>${o.state || ''}</span><span class="ds-cell-actions">${actions}</span></summary>${o.body ? `<div class="ds-source-body">${o.body}</div>` : ''}</details>`
  }

  /* o.wrap: items end in a button (given as markup) instead of a link */
  const timeline = (items, o = {}) =>
    `<ol class="ds-timeline"${attrs({ 'data-wrap': o.wrap })}>${items.map(([when, state, text, link]) => `<li><span class="ds-muted ds-num">${esc(when)}</span>${status(state[0], state[1])}<span class="ds-truncate">${text}</span>${link ? (o.wrap ? link : `<a class="ds-muted" href="#">${esc(link)}</a>`) : '<span></span>'}</li>`).join('')}</ol>`

  function notice(text, o = {}) {
    return `<div class="ds-notice"${attrs({ 'data-tone': o.tone })}>${icon(o.icon || (o.tone ? 'alert' : 'info'), { size: 'sm' })}<span>${text}</span>${o.action || ''}</div>`
  }

  const state = (title, text, o = {}) =>
    `<div class="ds-state"${attrs({ 'data-size': o.size })}><strong>${esc(title)}</strong>${text ? `<span>${esc(text)}</span>` : ''}${o.action || ''}</div>`

  /* Menu. An item is [icon, label, hint, hover], or a named group of
     choices, { group, choices: [[label, chosen]] }, with the chosen one
     ticked. o.label names a menu of actions, such as More. o.sheet marks a
     menu opened from a row's or card's group, a sheet on a phone. */
  const choiceGroup = (item) =>
    `<div class="ds-menu-group" role="group" aria-label="${esc(item.group)}"><div class="ds-pop-head" aria-hidden="true">${esc(item.group)}</div>${item.choices
      .map(
        ([label, on]) =>
          `<button type="button" class="ds-menu-item" role="menuitemradio" aria-checked="${Boolean(on)}">${on ? icon('check', { size: 'sm' }) : '<span class="ds-menu-slot"></span>'}${esc(label)}</button>`,
      )
      .join('')}</div>`
  const menu = (items, head, o = {}) =>
    `<div class="ds-pop"${attrs({ role: o.label ? 'menu' : undefined, 'aria-label': o.label, 'data-sheet': o.sheet })}>${head ? `<div class="ds-pop-head">${esc(head)}</div>` : ''}${items
      .map((item) =>
        item.group
          ? choiceGroup(item)
          : `<button type="button" class="ds-menu-item"${attrs({ role: o.label ? 'menuitem' : undefined, 'data-state': item[3] ? 'hover' : undefined })}>${item[0] ? icon(item[0], { size: 'sm' }) : ''}${esc(item[1])}${item[2] ? `<span class="ds-muted">${esc(item[2])}</span>` : ''}</button>`,
      )
      .join('')}</div>`

  /* Dialog popover (ds-pop-dialog): its heading, then a list of choices or a
     short form. Drawn in place here; in the app it opens on the button that
     opened it. o.truncate cuts a long heading, such as a playlist's name. */
  const popDialog = (head, body, o = {}) =>
    `<div class="ds-pop ds-pop-dialog" role="dialog" aria-label="${esc(head)}" style="position:static"><div class="${o.truncate ? 'ds-pop-head ds-truncate' : 'ds-pop-head'}"${attrs({ title: o.truncate ? head : undefined })}>${esc(head)}</div>${body}</div>`

  /* The picker's list under Find a playlist: New playlist… first, then each
     choice as [label, hint, icon]; o.slots draws rows not loaded yet. */
  const popChoice = (ic, label, hint) =>
    `<button type="button" class="ds-menu-item" title="${esc(label)}">${icon(ic, { size: 'sm' })}<span class="ds-truncate">${esc(label)}</span>${hint ? `<span class="ds-muted">${esc(hint)}</span>` : ''}</button>`
  const popList = (choices, o = {}) =>
    `<label class="ds-search">${icon('search', { size: 'sm' })}<input type="search" placeholder="Find a playlist" aria-label="Find a playlist"${attrs({ value: o.query })} /></label><div class="ds-pop-list">${popChoice('plus', 'New playlist…')}${popChoice('folder', 'New folder…')}${choices
      .map(([label, hint, ic]) => popChoice(ic || 'listMusic', label, hint))
      .join(
        '',
      )}${Array.from({ length: o.slots || 0 }, () => '<div class="ds-pop-slot" aria-hidden="true" style="height:var(--ds-h-sm)"><div class="ds-skel" style="height:12px;width:70%"></div></div>').join('')}</div>`

  /* A dialog's form: o.line (a sentence in bold) or the Name field, o.help
     lines, o.evidence (at most five lines and o.more), the error line when
     o.taken, then o.actions, the primary button last. */
  const popForm = (o) =>
    `<${o.line ? 'div' : 'form'} class="ds-pop-form">${o.line ? `<b>${esc(o.line)}</b>` : `<div class="ds-field"><label class="ds-label">Name</label><input class="ds-input" data-size="md" autocomplete="off"${attrs({ value: o.name, 'aria-invalid': o.taken ? 'true' : undefined })} /></div>`}${(
      o.help || []
    )
      .map((line) => `<span class="ds-help">${esc(line)}</span>`)
      .join(
        '',
      )}${o.evidence ? `<ul class="ds-pop-evidence">${o.evidence.map((line) => `<li class="ds-truncate">${esc(line)}</li>`).join('')}${o.more ? `<li class="ds-muted">${esc(o.more)}</li>` : ''}</ul>` : ''}${o.taken ? '<span class="ds-help" role="alert">A playlist with this name exists.</span>' : ''}<span class="ds-actions">${o.actions}</span></${o.line ? 'div' : 'form'}>`

  /* Detail header and inspector */

  /* Artwork on the left beside the text (kind, title, by-line, facts,
     service logos), then one action row spanning the header under both.
     o.play is the play pair and starts the action row; o.actions follow it
     (see headActions). Without either the row is not drawn. o.figures are
     the headline figures, after the facts on the same line: a string, or
     { text, link: true } for a figure that opens a tab such as Listening.
     o.links is the line of service logos under the facts (logoLinks). */
  function detailHead(o) {
    const cover =
      o.art === false ? '' : artBox(o.item, { ratio: o.ratio, size: o.size })
    const name = esc(o.title || o.item.title)
    const art = o.linked
      ? `<a href="#" aria-label="Open details for ${name}">${cover}</a>`
      : cover
    const title =
      (o.linked ? `<a href="#">${name}</a>` : name) +
      (o.titleAction ? ` ${o.titleAction}` : '')
    const facts = [
      ...o.facts.map((f) => `<span>${f}</span>`),
      ...(o.figures || []).map((f) =>
        typeof f === 'string'
          ? `<span class="ds-fact-figure">${f}</span>`
          : f.link
            ? `<a class="ds-fact-figure" href="#">${f.text}</a>`
            : `<span class="ds-fact-figure">${f.text}</span>`,
      ),
    ].join('')
    const row = `${o.play || ''}${o.actions || ''}`
    return `<header class="ds-detail-head"${attrs({ 'data-art': art ? undefined : 'none' })}>${art ? `<div class="ds-detail-art">${art}</div>` : ''}<div class="ds-detail-text"><div class="ds-kicker">${esc(o.kind)}</div><h2 class="ds-detail-title">${title}</h2>${o.by ? `<div class="ds-detail-by">${o.by}</div>` : ''}${facts ? `<div class="ds-detail-facts"${o.scrollFactsLabel ? attrs({ role: 'group', 'aria-label': o.scrollFactsLabel, tabindex: '0' }) : ''}>${facts}</div>` : ''}${o.links ? `<div class="ds-detail-links">${o.links}</div>` : ''}</div>${row ? `<div class="ds-detail-actions">${row}</div>` : ''}</header>`
  }

  /* The action row after the play pair: the item's own actions (o.lead),
     then More at the far end. On a phone More is in the drawer bar, so leave the row out of a
     phone header with nothing else. */
  const headActions = (o = {}) =>
    `${o.lead || ''}<span class="ds-spacer"></span>${btn('', { icon: 'more', variant: 'ghost', size: 'md', aria: 'More actions', title: 'More actions' })}`

  function inspector(o) {
    const crumbs = o.crumbs
      .map((c, i, all) =>
        i === all.length - 1
          ? `<b>${esc(c)}</b>`
          : `<a href="#">${esc(c)}</a>${icon('chevR', { size: 'sm' })}`,
      )
      .join('')
    return `<aside class="ds-inspector"><div class="ds-inspector-bar">${btn('', { icon: 'chevL', variant: 'ghost', aria: 'Back' })}<div class="ds-crumbs">${crumbs}</div>${btn('Open page', { icon: 'expand', variant: 'ghost' })}${btn('', { icon: 'x', variant: 'ghost', aria: 'Close' })}</div><div class="ds-inspector-body">${o.head}${o.tabs ? tabs(o.tabs, o.tab || 0, { edges: o.edges, label: o.tabsLabel }) : ''}${o.body}</div></aside>`
  }

  /* Shell */

  function navItem(n) {
    return `<a class="ds-nav-item" href="#"${attrs({ 'aria-current': n.current ? 'page' : undefined, 'data-level': n.level })}>${n.icon ? icon(n.icon) : ''}<span>${esc(n.label)}</span>${n.count !== undefined ? count(n.count, n.tone) : ''}</a>`
  }

  /* Job activity beside System in the phone tab bar: a ghost button at the
     touch size holding the count (danger while jobs need attention,
     attention while jobs run or wait). summary names it. */
  const navActivity = (n, tone, summary) =>
    `<button type="button" class="ds-btn ds-nav-activity" data-variant="ghost" data-size="xs" aria-expanded="false" aria-label="Job activity: ${esc(summary)}" title="${esc(summary)}">${count(n, tone)}</button>`

  /* The phone tab bar as the app lays it out at 700px and below (the
     shell's stylesheet), drawn at any width: the library's pages, then
     System with Activity beside it while o.activity ([count, tone,
     summary]) is set. o.current names the current tab. */
  const TAB_BAR_STYLE =
    'display:flex;flex:none;gap:var(--ds-1);padding:var(--ds-2) var(--ds-3);border-top:1px solid var(--ds-line);background:var(--ds-surface)'
  const TAB_STYLE =
    'flex:1 0 auto;flex-direction:column;justify-content:center;gap:var(--ds-1);min-width:var(--ds-h-touch);height:var(--ds-h-touch);padding:0 var(--ds-3);font-size:var(--ds-text-xs);white-space:nowrap'
  function tabBar(items, o = {}) {
    const tab = ([label, ic]) =>
      navItem({ label, icon: ic, current: label === o.current }).replace(
        '<a class="ds-nav-item"',
        `<a class="ds-nav-item" style="${TAB_STYLE}${label === o.current ? ';background:var(--ds-chip);box-shadow:inset 0 calc(var(--ds-1) * -1) 0 var(--ds-accent)' : ''}"`,
      )
    const system = tab(['System', 'activity']).replace(
      'flex:1 0 auto',
      'flex:1 1 auto',
    )
    const activity = o.activity ? navActivity(...o.activity) : ''
    return `<nav aria-label="Main navigation" data-touch style="${TAB_BAR_STYLE}">${items.map(tab).join('')}<div style="display:flex;flex:1 0 auto;min-width:0">${system}${activity}</div></nav>`
  }

  function dock(o = {}) {
    const ghost = (name, aria) =>
      btn('', { icon: name, variant: 'ghost', aria })
    const device = o.needsDevice
      ? `<span class="ds-dock-status" data-tone="attention">Choose a device to play</span>${btn('Devices', { icon: 'speaker', variant: 'primary' })}`
      : `${btn('Kitchen', { icon: 'speaker' })}`
    return `<footer class="ds-dock"><div class="ds-dock-now">${artBox(ALBUMS[0])}<div class="ds-row-main"><a class="ds-row-title" href="#">Sodium Glow</a><span class="ds-row-by">Mira Kestrel</span></div>${btn('', { icon: 'more', variant: 'ghost', aria: 'More actions for Sodium Glow', title: 'More actions', menu: true })}</div><div class="ds-dock-transport"><div class="ds-dock-buttons">${ghost('shuffle', 'Shuffle')}${ghost('prev', 'Previous')}<button type="button" class="ds-dock-toggle" aria-label="Pause">${icon('pause', { size: 'sm' })}</button>${ghost('next', 'Next')}${ghost('repeat', 'Repeat')}</div><div class="ds-dock-scrub"><span>1:24</span>${meter(34)}<span>4:10</span></div></div><div class="ds-dock-tools">${device}${ghost('queue', 'Queue')}</div></footer>`
  }

  /* An open saved view's name, then "Changed" while the view differs */
  const viewName = (name, changed) =>
    `<span class="ds-view-name"><span title="${esc(name)}">${esc(name)}</span>${changed ? '<span class="ds-muted">Changed</span>' : ''}</span>`

  /* The view in the rail: the open smart playlist (o.name, o.changed), the
     active filters (o.chips: [label, mode]) and the actions on the view
     (o.actions: buttons). */
  const railView = (o = {}) => {
    const name = o.name
      ? `<div class="ds-rail-label">Smart playlist</div><div class="ds-rail-view">${viewName(o.name, o.changed)}</div>`
      : ''
    const chips = o.chips?.length
      ? `<div class="ds-rail-label">Filters</div><div class="ds-rail-chips">${o.chips.map(([label, mode]) => pill(label, { mode, remove: true })).join('')}</div>`
      : ''
    const actions = o.actions
      ? `<div class="ds-rail-actions">${o.actions}</div>`
      : ''
    return `${name}${chips}${actions}`
  }

  /* The System item, the same in every library, with the job activity
     count. While a System page is open (current names its tab) it is marked
     current and the System tabs follow it as second-level items; Providers
     counts the providers that need a look. */
  const systemTabs = [
    'Jobs',
    'Providers',
    'Metadata',
    'Matches',
    'History',
    'Tags',
  ]
  function systemNav(current) {
    const tab = current === 'System' ? 'Jobs' : current
    const open = systemTabs.includes(tab)
    const item = navItem({
      label: 'System',
      icon: 'activity',
      count: 3,
      tone: 'attention',
      current: open,
    })
    if (!open) return item
    return (
      item +
      systemTabs
        .map((label) =>
          navItem({
            label,
            level: 2,
            current: label === tab,
            ...(label === 'Providers' ? { count: 3, tone: 'attention' } : {}),
          }),
        )
        .join('')
    )
  }

  /* The account controls: Refresh, Show player (o.player: shown while
     playback is not connected and its prompt was dismissed), then User,
     which opens the User page in the drawer (o.userOpen: it is open). Sign
     out is not here: it ends the User page's head. In the rail they are
     labelled buttons two to a line, laid out as the shell's stylesheet does;
     on a phone (o.phone) they are the same buttons with their labels
     hidden, at the end of the top row. */
  function accountControls(o = {}) {
    const labelled = (html) => (o.phone ? html.replace(' data-icon', '') : html)
    const refresh = labelled(
      btn(o.phone ? '' : 'Refresh', {
        icon: 'refresh',
        variant: 'ghost',
        aria: 'Refresh cached data',
        title: 'Refresh cached data',
      }),
    )
    const player = o.player
      ? labelled(
          btn(o.phone ? '' : 'Player', {
            icon: 'play',
            size: 'md',
            aria: 'Show player',
            title: 'Show player',
          }),
        )
      : ''
    const user = labelled(
      btn(o.phone ? '' : 'User', {
        icon: 'user',
        variant: 'ghost',
        aria: o.phone ? 'User' : undefined,
        title: 'User',
      }),
    ).replace('<button ', `<button aria-expanded="${Boolean(o.userOpen)}" `)
    return `${refresh}${player}${user}`
  }
  const railFoot = (o = {}) =>
    `<div class="ds-rail-foot"><div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:center;gap:var(--ds-2)">${accountControls(o)}</div></div>`

  /* The top row on a phone, as the shell's stylesheet lays it out at 700px
     and below: the Library select taking the room left, the Page select
     only where it switches Browse and Ratings (o.page: Albums and Films),
     then the account controls (o.player, o.userOpen). */
  const PHONE_TOP_STYLE =
    'display:flex;flex:none;align-items:center;gap:var(--ds-2);min-width:0;padding:var(--ds-2) var(--ds-3);background:var(--ds-page)'
  function phoneTop(o = {}) {
    const library = select([o.library], { label: 'Library' }).replace(
      'class="ds-select"',
      'class="ds-select ds-library" style="flex:0 1 auto;min-width:0;margin:0"',
    )
    const page = o.page
      ? select([o.page, o.page === 'Browse' ? 'Ratings' : 'Browse'], {
          label: 'Page',
        }).replace('class="ds-select"', 'class="ds-select" style="flex:none"')
      : ''
    return `<div style="${PHONE_TOP_STYLE}">${library}${page}<span style="display:flex;flex:none;align-items:center;gap:var(--ds-2);margin-left:auto">${accountControls({ ...o, phone: true })}</span></div>`
  }

  /* A page's head (PageHead): its title, a note, then its actions at the
     end */
  const pageHead = (title, o = {}) =>
    `<div class="ds-pagehead"><h1>${esc(title)}</h1>${o.note ? `<p>${o.note}</p>` : ''}${o.actions ? `<span class="ds-toolbar-end ds-actions">${o.actions}</span>` : ''}</div>`

  /* o.current names a System tab while a System page is open (see
     systemNav); library pages mark their item in o.nav. o.player draws Show
     player in the rail foot (playback not connected, prompt dismissed). */
  function shell(o) {
    const libraries = ['Albums', 'Tracks', 'Artists', 'Films', 'Subscriptions']
    const ordered = [o.library, ...libraries.filter((l) => l !== o.library)]
    const chips = railView({ chips: o.chips, ...o.view })
    return `<div class="ds-shell"><aside class="ds-rail">${select(ordered, { label: 'Library' }).replace('ds-select', 'ds-select ds-library')}${o.nav.map(navItem).join('')}${systemNav(o.current)}${chips}${railFoot({ player: o.player, userOpen: o.userOpen })}</aside><section class="ds-main">${o.main}</section>${dock(o.dock)}</div>`
  }

  /* Albums' pages. Ratings is a second-level page under Browse: its icon
     keeps its room but is not shown, so its label lines up with Browse's.
     System follows the library pages in the rail (see shell). */
  const libraryNav = (current) =>
    [
      ['Browse', 'grid'],
      ['Ratings', 'star', 2],
      ['Playlists', 'listMusic'],
      ['Collections', 'library'],
      ['Imports', 'download'],
    ].map(([label, ic, level]) => ({
      label,
      icon: ic,
      level,
      current: label === current,
    }))

  /* Mock data */

  const ALBUMS = [
    [
      'Harbour Lights',
      'Mira Kestrel',
      '8 Mar 2019',
      '2 Oct 2026',
      11,
      '42:18',
      412,
      '3.71',
      ['dream pop', 'shoegaze', 'ethereal', 'nocturnal', 'lush'],
    ],
    [
      'Glasshouse Weather',
      'The Lowlands',
      '16 Sep 2022',
      '27 Sep 2026',
      10,
      '38:54',
      268,
      '3.52',
      ['indie folk', 'chamber pop', 'pastoral'],
    ],
    [
      'Paper Moons',
      'Odile Varga',
      '20 May 2016',
      '14 Sep 2026',
      9,
      '36:02',
      190,
      '3.88',
      ['art pop', 'baroque pop', 'melancholic', 'theatrical'],
    ],
    [
      'Night Bus Atlas',
      'Tenth Floor',
      '5 Nov 2021',
      '30 Aug 2026',
      12,
      '51:40',
      344,
      '3.64',
      ['downtempo', 'trip hop', 'urban', 'nocturnal'],
    ],
    [
      'Salt Maps',
      'Ferro & Vane',
      '2 Feb 2018',
      '11 Aug 2026',
      8,
      '44:27',
      97,
      '3.40',
      ['ambient', 'modern classical'],
    ],
    [
      'Low Tide Radio',
      'Kite Assembly',
      '23 Jun 2023',
      '19 Jul 2026',
      13,
      '47:15',
      156,
      '3.29',
      ['indie rock', 'jangle pop', 'summery'],
    ],
    [
      'Understory',
      'Imogen Hale',
      '17 Apr 2020',
      '2 Jul 2026',
      10,
      '40:09',
      231,
      '3.95',
      ['singer-songwriter', 'folk', 'intimate', 'acoustic'],
    ],
    [
      'Static Bloom',
      'Marlow Quay',
      '26 Jan 2024',
      '21 Jun 2026',
      11,
      '43:33',
      78,
      null,
      ['post-punk', 'new wave'],
    ],
    [
      'Slow Electric',
      'June Okafor',
      '13 Oct 2017',
      '3 Jun 2026',
      9,
      '39:48',
      305,
      '3.77',
      ['neo-soul', 'r&b', 'warm', 'sensual'],
    ],
    [
      'Field Notes Vol. 2',
      'Hollow Coast',
      '7 Aug 2015',
      '18 May 2026',
      14,
      '58:21',
      64,
      '3.18',
      ['field recordings', 'ambient', 'drone'],
    ],
    [
      'Ceramic',
      'Yuki Arden',
      '14 Mar 2025',
      '29 Apr 2026',
      10,
      '35:56',
      122,
      '3.83',
      ['electronic', 'idm', 'glitch', 'playful'],
    ],
    [
      'Open Signal',
      'Nine Rivers',
      '30 Nov 2012',
      '6 Apr 2026',
      12,
      '49:02',
      88,
      '3.46',
      ['post-rock', 'instrumental', 'cinematic'],
    ],
  ].map(
    (
      [title, by, released, added, tracks, duration, plays, rym, tags],
      seed,
    ) => ({
      kind: 'album',
      seed,
      title,
      by,
      released,
      year: released.slice(-4),
      added,
      tracks,
      duration,
      plays,
      rym,
      tags: tags.map(tagLabel),
      art: seed === 7 ? null : undefined,
    }),
  )

  const ALBUM_TRACKS = [
    ['Breakwater', '3:42', 48],
    ['Sodium Glow', '4:10', 61],
    ['Harbour Lights', '3:48', 74],
    ['Ferry Timetable', '2:57', 22],
    ['Low Cloud', '4:33', 35],
    ['Signal Box', '3:21', 29],
    ['Tide Tables', '5:02', 41],
    ['Lanterns Out', '3:39', 33],
    ['Quay Song', '2:46', 18],
    ['Small Hours', '4:18', 37],
    ['Undertow, Again', '4:02', 14],
  ].map(([title, duration, plays], i) => ({
    kind: 'track',
    seed: 0,
    n: i + 1,
    title,
    duration,
    plays,
    by: 'Mira Kestrel',
    album: 'Harbour Lights',
  }))

  const TRACKS = [
    ['Harbour Lights', 0, '3:48', 74, '2 Oct 2026', ['Late shift', 'Kitchen']],
    ['Sodium Glow', 0, '4:10', 61, '2 Oct 2026', ['Late shift']],
    ['Conservatory', 1, '3:27', 52, '27 Sep 2026', ['Sunday slow']],
    ['Paper Moons', 2, '4:41', 47, '14 Sep 2026', []],
    ['Route 9, Night Service', 3, '5:16', 66, '30 Aug 2026', ['Late shift']],
    ['Isobar', 4, '7:02', 19, '11 Aug 2026', ['Sunday slow']],
    ['Longwave', 5, '3:12', 38, '19 Jul 2026', ['Kitchen']],
    ['Moss and Wire', 6, '3:55', 58, '2 Jul 2026', ['Sunday slow', 'Kitchen']],
    ['Slow Electric', 8, '4:24', 71, '3 Jun 2026', ['Late shift', 'Kitchen']],
    ['Kiln', 10, '3:03', 26, '29 Apr 2026', []],
    ['Carrier Wave', 11, '6:38', 21, '6 Apr 2026', ['Late shift']],
  ].map(([title, a, duration, plays, added, playlists]) => ({
    kind: 'track',
    seed: a,
    title,
    by: ALBUMS[a].by,
    album: ALBUMS[a].title,
    duration,
    plays,
    added,
    playlists,
    tags: ALBUMS[a].tags.slice(0, 2),
  }))

  /* Two more album tracklists for the cover rule in albumTrackTable (a
     cover is its seed). A compilation whose tracks bring their own covers,
     tracks 3 and 7 repeating the album's; and Understory, where only track
     4 has its own cover. */
  const albumTrack = (n, title, by, seed, duration, plays) => ({
    kind: 'track',
    n,
    title,
    by,
    seed,
    duration,
    plays,
  })
  const COMPILATION = {
    album: { kind: 'album', seed: 9, title: 'Late Shift, Vol. 2' },
    tracks: [
      [0, 6],
      [2, 9],
      [null, 12, 'Night Ferry (Edit)', 'Tenth Floor', '4:05'],
      [3, 4],
      [4, 7],
      [6, 3],
      [null, 5, 'Quayside Dub', 'June Okafor', '4:52'],
      [8, 8],
      [9, 2],
      [10, 0],
    ].map(([t, plays, title, by, duration], i) =>
      t === null
        ? albumTrack(i + 1, title, by, 9, duration, plays)
        : albumTrack(
            i + 1,
            TRACKS[t].title,
            TRACKS[t].by,
            TRACKS[t].seed,
            TRACKS[t].duration,
            plays,
          ),
    ),
  }
  const ONE_COVER = {
    album: ALBUMS[6],
    tracks: [
      ['Fernlight', 6, '3:58', 12],
      ['Canopy Hours', 6, '4:12', 9],
      ['Under the Leaf', 6, '3:31', 7],
      ['Moss and Wire', 16, '3:55', 58],
      ['Root Letters', 6, '4:20', 10],
      ['Wet Bark', 6, '3:44', 6],
      ['Low Branch', 6, '4:02', 8],
      ['Lichen Map', 6, '3:37', 5],
      ['Clearing', 6, '4:49', 11],
      ['Understory', 6, '4:01', 4],
    ].map(([title, seed, duration, plays], i) =>
      albumTrack(i + 1, title, 'Imogen Hale', seed, duration, plays),
    ),
  }

  const ARTISTS = [
    [
      'Mira Kestrel',
      'New Zealand',
      3,
      31,
      902,
      '2 Oct 2026',
      ['dream pop', 'shoegaze'],
    ],
    [
      'The Lowlands',
      'United Kingdom',
      2,
      21,
      411,
      '27 Sep 2026',
      ['indie folk', 'chamber pop'],
    ],
    [
      'Odile Varga',
      'France',
      4,
      38,
      655,
      '14 Sep 2026',
      ['art pop', 'baroque pop'],
    ],
    [
      'Tenth Floor',
      'Germany',
      2,
      24,
      512,
      '30 Aug 2026',
      ['downtempo', 'trip hop'],
    ],
    ['June Okafor', 'Nigeria', 3, 29, 731, '3 Jun 2026', ['neo-soul', 'r&b']],
    [
      'Imogen Hale',
      'Australia',
      2,
      20,
      388,
      '2 Jul 2026',
      ['singer-songwriter', 'folk'],
    ],
    [
      'Hollow Coast',
      'Iceland',
      5,
      61,
      140,
      '18 May 2026',
      ['ambient', 'drone'],
    ],
    ['Yuki Arden', 'Japan', 1, 10, 122, '29 Apr 2026', ['electronic', 'idm']],
  ].map(([title, country, albums, tracks, plays, added, tags], i) => ({
    kind: 'artist',
    seed: i + 4,
    title,
    country,
    albums,
    tracks,
    plays,
    added,
    tags: tags.map(tagLabel),
    art: i === 6 ? null : undefined,
  }))

  const FILMS = [
    [
      'The Quiet Meridian',
      'Anneke Solberg',
      '2021',
      '1h 52m',
      ['7.4', '78', '91%', '3.8'],
      ['drama', 'slow cinema', 'coastal'],
      '21 Sep 2026',
      '2 Aug 2026',
    ],
    [
      'Paper Lanterns',
      'Hiro Tanabe',
      '2018',
      '1h 38m',
      ['7.9', '84', '95%', '4.1'],
      ['family', 'drama'],
      '30 Oct 2026',
      '15 Jul 2026',
    ],
    [
      'North of Ordinary',
      'Wren Calloway',
      '2023',
      '2h 04m',
      ['6.8', '66', '74%', '3.4'],
      ['road movie', 'comedy'],
      null,
      '11 Oct 2026',
    ],
    [
      'A Small Weather',
      'Leila Marchetti',
      '2015',
      '1h 29m',
      ['7.1', '71', '88%', '3.7'],
      ['romance', 'chamber piece'],
      '28 Dec 2025',
      '30 Nov 2025',
    ],
    [
      'Glass Orchard',
      'Tomas Ibarra',
      '2024',
      '1h 47m',
      ['7.6', '81', '93%', '3.9'],
      ['mystery', 'thriller', 'rural'],
      null,
      '1 Nov 2026',
    ],
    [
      'Last Ferry Home',
      'Dov Arendt',
      '2010',
      '1h 41m',
      ['8.0', '88', '97%', '4.2'],
      ['drama', 'coming-of-age'],
      '2 Mar 2026',
      '19 Sep 2025',
    ],
  ].map(([title, by, year, runtime, r, tags, watched, added], i) => ({
    kind: 'film',
    seed: i + 2,
    title,
    by,
    year,
    runtime,
    imdb: r[0],
    mc: r[1],
    rt: r[2],
    lb: r[3],
    tags: tags.map(tagLabel),
    watched,
    added,
  }))

  const VIDEOS = [
    ['Restoring a 1974 mixing desk', 'Slow Workshop', '12 Nov 2026', '28:14'],
    [
      'Dawn chorus from an estuary hide',
      'Field Recordist',
      '10 Nov 2026',
      '41:07',
    ],
    ['Tape loops for beginners', 'Analogue Hours', '8 Nov 2026', '17:52'],
    ['Rewiring a patch bay', 'Slow Workshop', '3 Nov 2026', '22:36'],
  ].map(([title, by, published, duration], i) => ({
    kind: 'video',
    seed: i + 5,
    title,
    by,
    published,
    duration,
  }))

  /* The tags of 96 albums, for tagTree: Ambient and Jazz are Tags filters
     as Any and Post-Punk as Excluded. Electronic, Ambient and the tags under
     Drone are open, down to the sixth level. */
  const TAG_COUNTS = [
    { kind: 'with', count: 96, album: 92, artist: 65, library: 1204 },
    { kind: 'without', count: 0, album: 4, artist: 31, library: 148 },
    {
      name: 'Electronic',
      open: true,
      subtags: 3,
      count: 61,
      album: 58,
      artist: 37,
      library: 512,
    },
    {
      name: 'Ambient',
      depth: 1,
      open: true,
      subtags: 2,
      mode: 'any',
      count: 58,
      album: 55,
      artist: 22,
      library: 188,
    },
    {
      name: 'Drone',
      depth: 2,
      open: true,
      subtags: 1,
      count: 9,
      album: 9,
      artist: 0,
      library: 31,
    },
    {
      name: 'Electroacoustic Improvisation',
      depth: 3,
      open: true,
      subtags: 1,
      count: 6,
      album: 6,
      artist: 0,
      library: 19,
    },
    {
      name: 'Instrumental Tape and Loop Composition',
      depth: 4,
      open: true,
      subtags: 1,
      count: 4,
      album: 4,
      artist: 0,
      library: 11,
    },
    {
      name: 'Prepared Piano and Field Recordings',
      depth: 5,
      count: 2,
      album: 2,
      artist: 0,
      library: 6,
    },
    {
      name: 'Environmental Soundscapes',
      depth: 2,
      count: 5,
      album: 5,
      artist: 2,
      library: 24,
    },
    { name: 'Techno', depth: 1, count: 12, album: 10, artist: 9, library: 140 },
    { name: 'House', depth: 1, count: 4, album: 4, artist: 2, library: 97 },
    {
      name: 'Jazz',
      open: false,
      subtags: 2,
      mode: 'any',
      count: 41,
      album: 38,
      artist: 30,
      library: 233,
    },
    {
      name: 'Post-Punk',
      mode: 'exclude',
      count: 0,
      album: 0,
      artist: 0,
      library: 76,
    },
    {
      kind: 'outside',
      name: 'Outside the hierarchy',
      open: false,
      subtags: 2,
      count: 7,
      album: 5,
      artist: 3,
      library: 61,
    },
  ]

  const PLAYLISTS = [
    {
      kind: 'playlist',
      seed: 3,
      title: 'Late shift',
      by: 'Spotify',
      tracks: 42,
      duration: '2h 51m',
      updated: '9 Nov 2026',
    },
    {
      kind: 'playlist',
      seed: 8,
      title: 'Kitchen',
      by: 'Spotify',
      tracks: 118,
      duration: '7h 12m',
      updated: '14 Nov 2026',
    },
    {
      kind: 'playlist',
      seed: 10,
      title: 'Sunday slow',
      by: 'Spotify',
      tracks: 67,
      duration: '4h 38m',
      updated: '26 Oct 2026',
    },
  ]

  /* Listening and activity series: daily counts, generated from a fixed seed */

  const DAY = 86400000
  const TODAY = Date.UTC(2026, 10, 16)
  const MONTHS = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ]
  const dateLabel = (t) => {
    const d = new Date(t)
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
  }

  function rng(seed) {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  function daily(seed, start, rate, o = {}) {
    const rand = rng(seed)
    const first = Date.parse(`${start}T00:00:00Z`)
    const n = Math.round((TODAY - first) / DAY) + 1
    const days = []
    let mood = 1
    for (let i = 0; i < n; i++) {
      if (rand() < (o.vary ? 0.3 : 0.02))
        mood = o.vary ? 0.55 + rand() * 0.9 : 0.25 + rand() * 2.4
      const burst = 1 + (o.burst || 0) * Math.exp(-i / 45)
      const lambda =
        rate *
        mood *
        burst *
        (1 + 0.25 * Math.sin((i / 365) * 2 * Math.PI + seed))
      let v
      if (lambda > 30) {
        v = Math.max(
          0,
          Math.round(
            lambda + (rand() + rand() + rand() - 1.5) * Math.sqrt(lambda) * 1.6,
          ),
        )
      } else {
        const limit = Math.exp(-lambda)
        let k = 0
        let p = 1
        do {
          k++
          p *= rand()
        } while (p > limit)
        v = k - 1
      }
      days.push({ t: first + i * DAY, v })
    }
    if (o.total) {
      let sum = days.reduce((s, d) => s + d.v, 0)
      while (sum !== o.total) {
        const d = days[Math.floor(rand() * n)]
        if (sum > o.total && d.v > 0) {
          d.v--
          sum--
        } else if (sum < o.total && (d.v > 0 || rand() < 0.1)) {
          d.v++
          sum++
        }
      }
    }
    return days
  }

  const SETS = {
    album: () => daily(11, '2019-04-02', 0.14, { burst: 5, total: 412 }),
    track: () => daily(23, '2019-04-02', 0.03, { burst: 5, total: 74 }),
    artist: () => daily(37, '2017-06-10', 0.3, { burst: 2, total: 902 }),
    playlist: () => daily(41, '2024-02-01', 1.3, { total: 1284 }),
    recent: () => daily(53, '2026-10-26', 0.6, { total: 14 }),
    requests: () => daily(67, '2026-05-01', 420, { vary: true }),
    jobs: () => daily(71, '2026-05-01', 180, { vary: true }),
  }
  const cache = {}
  const series = (name) => (cache[name] = cache[name] || SETS[name]())
  /*
   * The earliest scrobble of the whole library. "All" on every listening
   * chart and every listening sparkline start here, not at the first scrobble
   * of the item, so they all cover the same period.
   */
  const HISTORY_FROM = Date.UTC(2014, 2, 10)
  const LISTENING = ['album', 'track', 'artist', 'playlist', 'recent']
  const historyFrom = (name) =>
    LISTENING.includes(name) ? HISTORY_FROM : undefined

  /*
   * Granularity follows the data, so the line reads as a line. Of day, week,
   * month, quarter and year, take the finest that averages three or more per
   * point with 10 to 120 points on screen. A sparse history falls back to the
   * coarsest that still gives ten points. "All" never shows less than 30 days.
   */
  const GRAINS = ['day', 'week', 'month', 'quarter', 'year']
  function grainKey(t, g) {
    const d = new Date(t)
    if (g === 'day') return t
    if (g === 'week') return t - ((d.getUTCDay() + 6) % 7) * DAY
    if (g === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
    if (g === 'quarter')
      return Date.UTC(
        d.getUTCFullYear(),
        Math.floor(d.getUTCMonth() / 3) * 3,
        1,
      )
    return Date.UTC(d.getUTCFullYear(), 0, 1)
  }
  function bucket(days, range, maxPoints = 120, start = TODAY) {
    const spans = { '30d': 29, '90d': 89, '1y': 364, '5y': 1825 }
    const first = Math.min(days.length ? days[0].t : TODAY, start)
    const from =
      range in spans
        ? TODAY - spans[range] * DAY
        : Math.min(first, TODAY - 29 * DAY)
    const build = (g) => {
      const start = grainKey(from, g)
      const map = new Map()
      for (let t = start; t <= TODAY; t += DAY)
        if (!map.has(grainKey(t, g))) map.set(grainKey(t, g), 0)
      for (const d of days)
        if (d.t >= start && d.t <= TODAY)
          map.set(grainKey(d.t, g), map.get(grainKey(d.t, g)) + d.v)
      return { g, points: [...map].map(([t, v]) => ({ t, v })) }
    }
    const all = GRAINS.map(build)
    const options = all.filter((c) => c.points.length <= maxPoints)
    const fits = options.filter((c) => c.points.length >= 10)
    const total = (c) => c.points.reduce((s, p) => s + p.v, 0)
    return (
      fits.find((c) => total(c) / c.points.length >= 3) ||
      fits[fits.length - 1] ||
      options[0] ||
      all[all.length - 1]
    )
  }

  /* Monotone cubic through the points: smooth, and never dips below a value */
  function smooth(pts) {
    const n = pts.length
    const start = `M${pts[0][0]} ${pts[0][1]}`
    if (n < 3)
      return { start, segs: pts.slice(1).map((p) => `L${p[0]} ${p[1]}`) }
    const dx = []
    const slope = []
    for (let i = 0; i < n - 1; i++) {
      dx[i] = pts[i + 1][0] - pts[i][0]
      slope[i] = (pts[i + 1][1] - pts[i][1]) / dx[i]
    }
    const tan = [slope[0]]
    for (let i = 1; i < n - 1; i++) {
      tan[i] =
        slope[i - 1] * slope[i] <= 0
          ? 0
          : (2 * slope[i - 1] * slope[i]) / (slope[i - 1] + slope[i])
    }
    tan[n - 1] = slope[n - 2]
    const segs = []
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3
      segs.push(
        `C${r1(pts[i][0] + h)} ${r1(pts[i][1] + tan[i] * h)} ${r1(pts[i + 1][0] - h)} ${r1(pts[i + 1][1] - tan[i + 1] * h)} ${pts[i + 1][0]} ${pts[i + 1][1]}`,
      )
    }
    return { start, segs }
  }

  function ticks(max) {
    const steps = [
      1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000,
      10000, 20000, 50000,
    ]
    const step = steps.find((s) => max / s <= 3.2) || 100000
    const top = Math.max(step, Math.ceil(max / step) * step)
    const out = []
    for (let v = 0; v <= top; v += step) out.push(v)
    return out
  }

  const QUARTERS = ['Jan–Mar', 'Apr–Jun', 'Jul–Sep', 'Oct–Dec']
  function periodLabel(t, g, isLast) {
    const d = new Date(t)
    const label =
      g === 'day'
        ? dateLabel(t)
        : g === 'week'
          ? `Week of ${dateLabel(t)}`
          : g === 'month'
            ? `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
            : g === 'quarter'
              ? `${QUARTERS[d.getUTCMonth() / 3]} ${d.getUTCFullYear()}`
              : String(d.getUTCFullYear())
    return isLast && g !== 'day' ? `${label}, so far` : label
  }

  function axisLabels(points, g, room) {
    const all = []
    points.forEach((p, i) => {
      const d = new Date(p.t)
      if (g === 'day' && d.getUTCDay() === 1)
        all.push([i, `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`])
      if (g === 'week' && d.getUTCDate() <= 7)
        all.push([
          i,
          d.getUTCMonth() === 0
            ? `Jan ${d.getUTCFullYear()}`
            : MONTHS[d.getUTCMonth()],
        ])
      if ((g === 'month' || g === 'quarter') && d.getUTCMonth() === 0)
        all.push([i, String(d.getUTCFullYear())])
      if (g === 'year') all.push([i, String(d.getUTCFullYear())])
    })
    const step = Math.max(1, Math.ceil(all.length / room))
    return all.filter((_, i) => i % step === 0)
  }

  function drawChart(el) {
    const days = series(el.dataset.chart)
    const range = el.dataset.range || 'all'
    const unit = el.dataset.unit || 'scrobbles'
    const W = Math.max(240, el.clientWidth)
    const H = Number(el.dataset.height) || 168
    const m = { t: 10, r: 6, b: 22, l: 32 }
    const iw = W - m.l - m.r
    const ih = H - m.t - m.b
    /* No more than one point every 8px, so a narrow chart takes a coarser grain */
    const { g, points } = bucket(
      days,
      range,
      Math.min(120, Math.max(12, Math.floor(iw / 8))),
      historyFrom(el.dataset.chart),
    )
    const tk = ticks(Math.max(1, ...points.map((p) => p.v)))
    const top = tk[tk.length - 1]
    const x = (i) =>
      r1(m.l + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw))
    const y = (v) => r1(m.t + ih - (v / top) * ih)
    const pts = points.map((p, i) => [x(i), y(p.v)])
    const path = smooth(pts)
    const partial = g !== 'day' && path.segs.length > 1
    const solid =
      path.start + (partial ? path.segs.slice(0, -1) : path.segs).join('')
    const last = pts[pts.length - 1]
    const dashed = partial
      ? `M${pts[pts.length - 2][0]} ${pts[pts.length - 2][1]}${path.segs[path.segs.length - 1]}`
      : ''
    const area = `${path.start}${path.segs.join('')}L${last[0]} ${y(0)}L${pts[0][0]} ${y(0)}Z`
    const grid = tk
      .map((v) =>
        v === 0
          ? `<line class="ds-chart-base" x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}"/><text x="${m.l - 8}" y="${y(0) + 4}" text-anchor="end">0</text>`
          : `<line class="ds-chart-grid" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${m.l - 8}" y="${y(v) + 4}" text-anchor="end">${v.toLocaleString('en')}</text>`,
      )
      .join('')
    const xl = axisLabels(points, g, Math.floor(iw / 72))
      .map(([i, text]) => {
        const anchor =
          x(i) < m.l + 20 ? 'start' : x(i) > W - m.r - 20 ? 'end' : 'middle'
        return `<text x="${x(i)}" y="${H - 5}" text-anchor="${anchor}">${text}</text>`
      })
      .join('')
    const total = points.reduce((s, p) => s + p.v, 0)
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${total.toLocaleString('en')} ${unit}, by ${g}">${grid}${xl}<path class="ds-chart-area" d="${area}"/><path class="ds-chart-line" d="${solid}"/>${dashed ? `<path class="ds-chart-line" stroke-dasharray="1 5" d="${dashed}"/>` : ''}<g data-hover style="display:none"><line class="ds-chart-cross" y1="${m.t}" y2="${y(0)}"/><circle class="ds-chart-dot" r="4"/></g><rect x="${m.l}" y="0" width="${iw}" height="${H}" fill="transparent"/></svg><div class="ds-chart-tip" hidden></div>`
    const caption = el
      .closest('[data-chartbox]')
      ?.querySelector('[data-chart-caption]')
    if (caption)
      caption.textContent = `${unit[0].toUpperCase()}${unit.slice(1)} per ${g}`

    const hover = el.querySelector('[data-hover]')
    const tip = el.querySelector('.ds-chart-tip')
    const hit = el.querySelector('rect')
    hit.addEventListener('pointermove', (event) => {
      const box = hit.getBoundingClientRect()
      const i = Math.max(
        0,
        Math.min(
          points.length - 1,
          Math.round(
            ((event.clientX - box.left) / box.width) * (points.length - 1),
          ),
        ),
      )
      hover.style.display = ''
      hover.querySelector('line').setAttribute('x1', pts[i][0])
      hover.querySelector('line').setAttribute('x2', pts[i][0])
      hover.querySelector('circle').setAttribute('cx', pts[i][0])
      hover.querySelector('circle').setAttribute('cy', pts[i][1])
      tip.hidden = false
      tip.innerHTML = `<b>${points[i].v.toLocaleString('en')} ${unit}</b><span>${periodLabel(points[i].t, g, i === points.length - 1)}</span>`
      const scale = el.clientWidth / W
      const left = pts[i][0] * scale
      tip.style.left =
        left > el.clientWidth - 150
          ? `${left - tip.offsetWidth - 10}px`
          : `${left + 10}px`
    })
    hit.addEventListener('pointerleave', () => {
      hover.style.display = 'none'
      tip.hidden = true
    })
  }

  function chartBox(set, o = {}) {
    const ranges = o.ranges || ['30d', '1y', '5y', 'All']
    const selected = Math.max(0, ranges.indexOf(o.range || 'All'))
    return `<div data-chartbox><div class="ds-charthead"><span class="ds-muted ds-chart-caption" data-chart-caption></span>${o.extra || ''}${ranges.length > 1 ? seg(ranges, selected, { label: 'Range' }) : ''}</div><div class="ds-chart"${attrs({ 'data-chart': set, 'data-range': (ranges[selected] || 'All').toLowerCase(), 'data-unit': o.unit, 'data-height': o.height })}></div></div>`
  }

  /* Histogram: bars are [label, count, state]; state is 'selected' or
     'partial'. A bar with no count is still loading. */
  function hist(bars, o = {}) {
    const top = Math.max(1, ...bars.map(([, n]) => n || 0))
    return `<div class="ds-hist" role="group"${attrs({ 'aria-label': o.label })}>${bars
      .map(([label, n, state]) => {
        const loading = n === undefined || n === null
        return `<button type="button" class="ds-hist-bar"${attrs({ 'aria-pressed': String(state === 'selected'), 'data-partial': state === 'partial' })}><span class="ds-hist-count">${loading ? '' : n.toLocaleString('en')}</span>${loading ? '<span class="ds-hist-track ds-skel"></span>' : `<span class="ds-hist-track"><i style="height:${Math.round(Math.sqrt(n / top) * 100)}%"></i></span>`}<span>${esc(label)}</span></button>`
      })
      .join('')}</div>`
  }

  /* Condition: an outlined card of lines. Each line is a list of parts; a
     part is a word, or an object for a control:
     { select: 'At most' }, { number: 6 }, { date: '2019-01-01' } */
  const condPart = (part) =>
    typeof part === 'string'
      ? `<span>${esc(part)}</span>`
      : part.select !== undefined
        ? select([part.select], { label: part.label })
        : part.number !== undefined
          ? `<input class="ds-input" type="number" min="0"${attrs({ value: part.number, 'aria-label': part.label })} />`
          : `<input class="ds-input" type="date"${attrs({ value: part.date, 'aria-label': part.label })} />`
  const condLine = (parts) =>
    `<div class="ds-cond-line">${parts.map(condPart).join('')}</div>`
  const cond = (lines) =>
    `<div class="ds-cond">${lines.map(condLine).join('')}${btn('Remove', { icon: 'x', variant: 'ghost' })}</div>`

  function spark(values, o = {}) {
    const w = o.w || 72
    const h = o.h || 20
    const max = Math.max(1, ...values)
    const pts = values.map((v, i) => [
      r1((i / (values.length - 1)) * w),
      r1(h - 2 - (v / max) * (h - 4)),
    ])
    const path = smooth(pts)
    const d = path.start + path.segs.join('')
    return `<svg class="ds-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><path data-area d="${d}L${w} ${h}L0 ${h}Z"/><path d="${d}"/></svg>`
  }

  /*
   * Sparkline of a named series: every month since the start of the
   * listening history, or the last 30 days. Values merge into at most 16
   * equal runs counted from the end, so only the oldest run can be short.
   */
  function sparkOf(set, range = 'all') {
    let values
    if (range === 'all') {
      const months = new Map()
      for (let t = HISTORY_FROM; t <= TODAY; t += DAY)
        months.set(grainKey(t, 'month'), 0)
      for (const d of series(set))
        months.set(
          grainKey(d.t, 'month'),
          months.get(grainKey(d.t, 'month')) + d.v,
        )
      values = [...months.values()]
    } else {
      values = bucket(series(set), range)
        .points.slice(0, -1)
        .map((p) => p.v)
    }
    const size = Math.ceil(values.length / 16)
    const merged = []
    for (let end = values.length; end > 0; end -= size)
      merged.unshift(
        values.slice(Math.max(0, end - size), end).reduce((s, v) => s + v, 0),
      )
    return spark(merged)
  }
  const sparkSeed = (seed) => {
    const rand = rng(seed)
    let v = 4 + rand() * 6
    return spark(
      Array.from(
        { length: 14 },
        () => (v = Math.max(0, v + (rand() - 0.5) * 6)),
      ),
    )
  }

  /* Page chrome and behaviour */

  const PAGES = [
    ['index.html', 'Overview'],
    ['foundations.html', 'Foundations'],
    ['components.html', 'Components'],
    ['screens-browse.html', 'Browse screens'],
    ['screens-detail.html', 'Detail screens'],
    ['screens-data.html', 'Sources and listening'],
    ['screens-ops.html', 'Jobs and providers'],
  ]

  function hydrate(root) {
    root.querySelectorAll('.ds-rating-weight input').forEach((input) => {
      input.addEventListener('input', () => {
        const text = `${input.value}×`
        input.nextElementSibling.textContent = text
        input.setAttribute('aria-valuetext', text)
      })
    })
    root
      .querySelectorAll('.ds-rating-difference[aria-controls]')
      .forEach((button) => {
        button.addEventListener('click', () => {
          const evidence = document.getElementById(
            button.getAttribute('aria-controls'),
          )
          if (evidence) evidence.open = true
        })
      })
    const charts = [...root.querySelectorAll('[data-chart]')]
    charts.forEach(drawChart)
    if ('ResizeObserver' in window) {
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (Math.abs(entry.contentRect.width - (entry.target._w || 0)) > 2) {
            entry.target._w = entry.contentRect.width
            drawChart(entry.target)
          }
        }
      })
      charts.forEach((c) => observer.observe(c))
    }
    root.querySelectorAll('.ds-table-wrap').forEach((wrap) => {
      const tableEl = wrap.querySelector('.ds-table')
      const sync = () =>
        tableEl.toggleAttribute('data-scrolled', wrap.scrollLeft > 0)
      wrap.addEventListener('scroll', sync, { passive: true })
      sync()
    })
    /* Tab strips behave as TabsList edges does: mark the sides with tabs
       out of view on scroll and when the row's width changes, bring the
       selected tab into view on load and when a tab is selected, step on an
       edge press without taking focus. */
    root.querySelectorAll('.ds-tabstrip').forEach((strip) => {
      const list = strip.querySelector('.ds-tabs')
      const sync = () => {
        const max = list.scrollWidth - list.clientWidth
        strip.toggleAttribute('data-more-start', list.scrollLeft > 1)
        strip.toggleAttribute('data-more-end', list.scrollLeft < max - 1)
      }
      const reveal = (tab) => {
        if (tab) {
          const style = getComputedStyle(list)
          const start = parseFloat(style.scrollPaddingInlineStart) || 0
          const end = parseFloat(style.scrollPaddingInlineEnd) || 0
          const row = list.getBoundingClientRect()
          const item = tab.getBoundingClientRect()
          if (item.left < row.left + start)
            list.scrollLeft += item.left - row.left - start
          else if (item.right > row.right - end)
            list.scrollLeft += item.right - row.right + end
        }
        sync()
      }
      const revealSelected = () =>
        reveal(list.querySelector('[aria-selected="true"]'))
      list.addEventListener('scroll', sync, { passive: true })
      list.addEventListener('click', (event) =>
        reveal(event.target.closest('.ds-tab')),
      )
      if ('ResizeObserver' in window) new ResizeObserver(sync).observe(list)
      strip.querySelectorAll('.ds-tabstrip-edge').forEach((edge) => {
        edge.addEventListener('mousedown', (event) => event.preventDefault())
        edge.addEventListener('click', () =>
          list.scrollBy({
            left:
              (edge.dataset.side === 'end' ? 1 : -1) * list.clientWidth * 0.75,
          }),
        )
      })
      revealSelected()
      if (document.fonts) document.fonts.ready.then(revealSelected)
    })
    root.addEventListener('click', (event) => {
      const segButton = event.target.closest('.ds-seg[data-toggle] button')
      if (segButton) {
        segButton.parentElement
          .querySelectorAll('button')
          .forEach((b) =>
            b.setAttribute('aria-pressed', String(b === segButton)),
          )
        const chart = segButton
          .closest('[data-chartbox]')
          ?.querySelector('[data-chart]')
        if (chart) {
          chart.dataset.range = segButton.dataset.value.toLowerCase()
          drawChart(chart)
        }
      }
      const tab = event.target.closest('.ds-tab')
      if (tab)
        tab.parentElement
          .querySelectorAll('.ds-tab')
          .forEach((t) => t.setAttribute('aria-selected', String(t === tab)))
      if (event.target.closest('a[href="#"]')) event.preventDefault()
    })
  }

  /* A tag tree indents less in a narrow Tag column, as the app's does: 12px
     a level and down to 4px. */
  function fitTagTrees(root) {
    root.querySelectorAll('.g-tagtree').forEach((tree) => {
      const column = tree.querySelector('th')
      new ResizeObserver(() => {
        const step = Math.floor((column.offsetWidth - 182) / 8)
        tree.parentElement.style.setProperty(
          '--ds-tree-step',
          `${Math.max(4, Math.min(12, step))}px`,
        )
      }).observe(column)
    })
  }

  /* The divider's current and greatest width, for assistive technology */
  function fitDividers(root) {
    root.querySelectorAll('.ds-sidepane-divider').forEach((divider) => {
      const pane = divider.previousElementSibling
      const area = divider.parentElement
      const observer = new ResizeObserver(() => {
        divider.setAttribute('aria-valuenow', pane.offsetWidth || 320)
        divider.setAttribute(
          'aria-valuemax',
          Math.max(320, area.clientWidth - 300),
        )
      })
      observer.observe(pane)
      observer.observe(area)
    })
  }

  function page(o) {
    const here = document.body.dataset.page
    const nav = `<nav class="g-nav" aria-label="Design library"><div class="g-nav-title">Media Manager</div><div class="g-nav-sub">Design library</div>${PAGES.map(
      ([href, label]) =>
        `<a href="${href}"${href === here ? ' aria-current="page"' : ''}>${label}</a>${href === here ? o.sections.map((s) => `<a data-sub href="#${s.id}">${esc(s.title)}</a>`).join('') : ''}`,
    ).join('')}</nav>`
    const main = `<main class="g-main"><header class="g-head"><h1>${esc(o.title)}</h1><p>${o.lede}</p></header>${o.sections.map((s) => `<section class="g-sec" id="${s.id}"><h2>${esc(s.title)}</h2>${s.body}</section>`).join('')}</main>`
    document.body.innerHTML = nav + main
    hydrate(document.body)
    fitTagTrees(document.body)
    fitDividers(document.body)
  }

  /* Default columns for each resource, in the shared column order:
     identity, creator, parent, properties, dates, counts, ratings, pills */

  const link = (text) => `<a href="#">${esc(text)}</a>`
  /* o.opens: the score opens its field (see rating) */
  const mono = (value, o = {}) => {
    if (value === null || value === undefined) return EMPTY
    const shown = `<span class="ds-mono">${esc(value)}</span>`
    return o.opens ? ratingButton(shown, o) : shown
  }
  const COLS = {
    albums: [
      { h: 'Title', sort: '', c: (r) => idCell(r) },
      { h: 'Artists', sort: '', c: (r) => link(r.by) },
      { h: 'Released', sort: '', c: (r) => r.released },
      { h: 'Added', sort: 'descending', c: (r) => r.added },
      { h: 'Tracks', sort: '', end: true, c: (r) => r.tracks },
      { h: 'Scrobbles', sort: '', end: true, c: (r) => r.plays },
      { h: 'RYM', sort: '', end: true, c: (r) => mono(r.rym) },
      { h: 'Tags', c: (r) => pills(r.tags, { max: 2 }) },
    ],
    tracks: [
      { h: 'Title', sort: '', c: (r) => idCell(r) },
      { h: 'Artists', sort: '', c: (r) => link(r.by) },
      { h: 'Album', sort: '', c: (r) => link(r.album) },
      { h: 'Duration', sort: '', end: true, c: (r) => r.duration },
      { h: 'Added', sort: 'descending', c: (r) => r.added },
      { h: 'Scrobbles', sort: '', end: true, c: (r) => r.plays },
      {
        h: 'Playlists',
        c: (r) => (r.playlists.length ? pills(r.playlists, { max: 2 }) : EMPTY),
      },
      { h: 'Tags', c: (r) => pills(r.tags, { max: 2 }) },
    ],
    albumTracks: [
      {
        h: '#',
        w: 40,
        end: true,
        c: (r) => `<span class="ds-muted">${r.n}</span>`,
      },
      { h: 'Title', c: (r) => idCell(r, { thumb: false, playing: r.n === 2 }) },
      { h: 'Duration', end: true, w: 80, c: (r) => r.duration },
      { h: 'Scrobbles', end: true, w: 88, c: (r) => r.plays },
    ],
    artists: [
      { h: 'Artist', sort: '', c: (r) => idCell(r) },
      { h: 'Country', sort: '', c: (r) => r.country },
      { h: 'Added', sort: 'descending', c: (r) => r.added },
      { h: 'Albums', sort: '', end: true, c: (r) => r.albums },
      { h: 'Tracks', sort: '', end: true, c: (r) => r.tracks },
      { h: 'Scrobbles', sort: '', end: true, c: (r) => r.plays },
      { h: 'Tags', c: (r) => pills(r.tags, { max: 2 }) },
    ],
    films: [
      { h: 'Title', sort: '', c: (r) => idCell(r) },
      { h: 'Directors', sort: '', c: (r) => link(r.by) },
      { h: 'Released', sort: '', c: (r) => r.year },
      { h: 'Runtime', sort: '', end: true, c: (r) => r.runtime },
      { h: 'Watched', sort: '', c: (r) => r.watched || EMPTY },
      { h: 'Added', sort: 'descending', c: (r) => r.added },
      { h: 'IMDb', sort: '', end: true, c: (r) => mono(r.imdb) },
      { h: 'Metacritic', sort: '', end: true, c: (r) => mono(r.mc) },
      { h: 'RT', sort: '', end: true, c: (r) => mono(r.rt) },
      { h: 'Tags', c: (r) => pills(r.tags, { max: 2 }) },
    ],
  }

  /* Gallery helpers */
  const g = {
    spec: (html, o = {}) =>
      `<div class="g-spec"${attrs({ 'data-flush': o.flush, style: o.style })}>${html}</div>`,
    flow: (items, o = {}) =>
      `<div class="g-flow"${attrs({ 'data-top': o.top })}>${items.join('')}</div>`,
    item: (html, caption) =>
      `<div class="g-item">${html}<small>${caption}</small></div>`,
    rules: (list) =>
      `<ul class="g-rules">${list.map((r) => `<li>${r}</li>`).join('')}</ul>`,
    note: (label, text) => `<p class="g-note"><b>${label}</b> ${text}</p>`,
    sub: (text) => `<h3 class="g-sub">${text}</h3>`,
    label: (text, kind) =>
      `<span class="g-label"${attrs({ 'data-kind': kind })}>${text}</span>`,
    tag: (kind) =>
      kind === 'api'
        ? '<span class="g-tag" data-kind="api">Needs API</span>'
        : '<span class="g-tag">UI only</span>',
    doc: (head, rows) =>
      `<table class="ds-table g-doc"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
  }

  window.DS = {
    COLS,
    g,
    link,
    mono,
    esc,
    icon,
    ICON,
    art,
    artBox,
    thumb,
    btn,
    play,
    itemPlay,
    pill,
    pills,
    count,
    status,
    STATUS,
    jobIndicator,
    mark,
    provider,
    logoLinks,
    PROVIDERS,
    rating,
    opensField,
    ratingWeight,
    ratingDifference,
    ratingPosition,
    EMPTY,
    tabs,
    workspaceTabs,
    seg,
    VIEWS,
    search,
    select,
    sortPick,
    sortList,
    filtersBtn,
    filterLine,
    toolbar,
    filtersDrawer,
    viewName,
    railView,
    checkRow,
    tagLocation,
    table,
    checkCol,
    idCell,
    albumTrackTable,
    cellTwo,
    cellFix,
    partToggle,
    PART_SLOT,
    partTitle,
    groupActions,
    tagModes,
    tagName,
    countShare,
    workArea,
    sidePane,
    tagTreeHead,
    tagTree,
    tagPanel,
    scopeToggle,
    tagsPanelButton,
    toolbarToggle,
    card,
    badgeCards,
    row,
    searchRow,
    recentSources,
    searchScreen,
    suggestion,
    SUGGESTION,
    skelRow,
    listHead,
    facts,
    kv,
    stat,
    stats,
    section,
    meter,
    progress,
    coverage,
    source,
    timeline,
    notice,
    state,
    menu,
    popDialog,
    popList,
    popForm,
    detailHead,
    headActions,
    inspector,
    navItem,
    navActivity,
    tabBar,
    dock,
    accountControls,
    railFoot,
    phoneTop,
    pageHead,
    shell,
    systemNav,
    libraryNav,
    chartBox,
    hist,
    cond,
    condLine,
    spark,
    sparkOf,
    sparkSeed,
    series,
    bucket,
    page,
    data: {
      ALBUMS,
      ALBUM_TRACKS,
      COMPILATION,
      ONE_COVER,
      TRACKS,
      ARTISTS,
      FILMS,
      VIDEOS,
      PLAYLISTS,
      TAG_COUNTS,
    },
  }
})()
