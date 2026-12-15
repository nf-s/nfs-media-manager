/* Shared by the concept-*.html pages and the accepted-*.html pages (accepted
   designs not yet applied). Deleted with the last of them.

   CK.frame(id, kind, html, caption) registers one screen and returns a figure
   holding an iframe of this same page with ?frame=<id>. The iframe has a real
   375px (kind 'phone') or 1280px (kind 'desktop') viewport, so the phone
   rules of components.css apply in the phone frames on any screen, and each
   frame can be opened on its own.

   CK.start(options) takes the place of DS.page(options): it draws the page,
   or only the named frame when the address carries ?frame=<id>. Build every
   frame before calling it. */
window.CK = (() => {
  const D = window.DS
  const SIZES = { phone: [375, 740], desktop: [1280, 720] }
  const frames = new Map()
  const file = location.pathname.split('/').pop()

  /* o.w, o.h: another viewport, such as [360, 740] or a taller desktop.
     caption: plain text or markup; lead with <b>Now</b>, <b>Concept A</b>
     or <b>Accepted</b>. */
  function figure(id, kind, w, h, caption) {
    const src = `${file}?frame=${encodeURIComponent(id)}`
    return `<figure class="c-figure" data-kind="${kind}" style="--c-w:${w}px;--c-h:${h}px;--c-box-w:${w}px;--c-box-h:${h}px" data-w="${w}" data-h="${h}"><div class="c-scroll-x"><div class="c-box"><iframe src="${src}" title="${D.esc(id)}"></iframe></div></div><figcaption><span>${caption} · ${w}px</span><a href="${src}" target="_blank" rel="noopener">Open alone</a></figcaption></figure>`
  }
  /* DS.shell ends its rail with a single Account item. The app's rail foot
     is Refresh, Show player, then User and Sign out (app-shell.tsx). A frame
     whose shell still has the Account foot gets the app's; a page that has
     already put its own foot in place keeps it. */
  const SHELL_FOOT = `<div class="ds-rail-foot">${D.navItem({ label: 'Account', icon: 'user' })}</div>`
  const railFoot = () =>
    `<div class="ds-rail-foot c-rail-foot">${D.btn('Refresh', { icon: 'refresh', variant: 'ghost', title: 'Refresh cached data' })}${D.btn('Player', { icon: 'play', size: 'md', title: 'Show player' })}<div class="c-rail-user">${D.btn('User', { icon: 'user', variant: 'ghost', title: 'User' })}${D.btn('Sign out', { size: 'md' })}</div></div>`

  function frame(id, kind, html, caption, o = {}) {
    const [w, h] = [o.w || SIZES[kind][0], o.h || SIZES[kind][1]]
    if (frames.has(id)) throw new Error(`Frame id used twice: ${id}`)
    frames.set(id, {
      kind,
      html: html.replaceAll(SHELL_FOOT, railFoot()),
      w,
      h,
    })
    return figure(id, kind, w, h, caption)
  }

  /* The same registered frame shown a second time, such as Now beside each
     concept. */
  function again(id, caption) {
    const found = frames.get(id)
    if (!found) throw new Error(`No frame named ${id}`)
    return figure(id, found.kind, found.w, found.h, caption)
  }

  /* A row of frames to compare: the current screen first, then each concept */
  const compare = (figures) =>
    `<div class="c-compare">${figures.join('')}</div>`

  /* The trade-off under a concept, one or two lines */
  const trade = (forText, againstText) =>
    `<ul class="c-trade"><li><b>For:</b> ${forText}</li><li><b>Against:</b> ${againstText}</li></ul>`

  /* The app's phone screen as it is today (see concept-kit.css).
     o.library: the Library select's value. o.page: 'Browse' | 'Ratings', or
     leave out where the app shows no Page select (Artists, Films has it,
     Tracks has it with one option, System pages do not).
     o.tab, o.glyph: the workspace tab. o.nav: [label, icon, count?] rows with
     o.current. o.body: what the white panel holds, usually a toolbar then
     <div class="c-scroll" data-touch>results</div>. o.top: markup that
     replaces the top row, o.tabs: markup that replaces the workspace tab row
     ('' leaves it out), for a concept that changes them. o.after: sheets and
     scrims drawn over the screen. */
  const PHONE_NAV = [
    ['Browse', 'grid'],
    ['Playlists', 'listMusic'],
    ['Imports', 'download'],
    ['System', 'activity', 16],
  ]
  function phoneTop(o) {
    return `<div class="c-top">${D.select([o.library], { label: 'Library' })}${o.page ? D.select([o.page], { label: 'Page' }) : ''}<span class="c-top-end">${D.btn('', { icon: 'refresh', variant: 'ghost', aria: 'Refresh data' })}${D.btn('', { icon: 'play', aria: 'Show player' })}${D.btn('', { icon: 'user', variant: 'ghost', aria: 'Account' })}${D.btn('Sign out')}</span></div>`
  }
  function phoneNav(o = {}) {
    return `<nav class="c-nav" aria-label="Main navigation">${(
      o.nav || PHONE_NAV
    )
      .map(([label, ic, n]) =>
        D.navItem({
          label,
          icon: ic,
          count: n,
          tone: n ? 'attention' : undefined,
          current: label === (o.current || 'Browse'),
        }),
      )
      .join('')}</nav>`
  }
  function appPhone(o) {
    const tabs =
      o.tabs ??
      D.workspaceTabs(
        [{ label: o.tab || o.library, glyph: o.glyph || 'grid' }],
        0,
      )
    return `<div class="c-phone">${tabs}${o.top ?? phoneTop(o)}<div class="c-panel">${o.body}</div>${phoneNav(o)}${o.after || ''}</div>`
  }

  /* The app's desktop screen: DS.shell(o) filling the frame, with the app's
     rail foot once it is registered with CK.frame. o.inspector:
     an open detail drawer (DS.inspector markup) over the right side. */
  const appDesktop = (o) =>
    `<div class="c-desktop">${D.shell(o)}${o.inspector || ''}</div>`

  function fit() {
    document.querySelectorAll('.c-figure').forEach((figure) => {
      const w = Number(figure.dataset.w)
      const h = Number(figure.dataset.h)
      const room = figure.parentElement.clientWidth
      /* A phone frame shrinks to fit a narrower page. A desktop frame
         shrinks to no less than 0.6 and then scrolls sideways. */
      const least = figure.dataset.kind === 'desktop' ? 0.6 : 0.5
      const s = Math.max(least, Math.min(1, room / w))
      figure.style.setProperty('--c-s', String(s))
      figure.style.setProperty('--c-box-w', `${Math.round(w * s)}px`)
      figure.style.setProperty('--c-box-h', `${Math.round(h * s)}px`)
    })
  }

  function start(options) {
    const id = new URLSearchParams(location.search).get('frame')
    if (id === null) {
      /* Only a concept page links back to the list of concepts */
      const back = file.startsWith('concept-')
        ? ' <a href="concept-index.html">All concepts</a>'
        : ''
      D.page({ ...options, lede: `${options.lede}${back}` })
      fit()
      window.addEventListener('resize', fit)
      return
    }
    const found = frames.get(id)
    D.page({
      title: id,
      lede: '',
      sections: [
        {
          id: 'frame',
          title: id,
          body: found ? found.html : `No frame named ${D.esc(id)}`,
        },
      ],
    })
    const section = document.getElementById('frame')
    section.querySelector('h2').remove()
    document.body.className = 'ds c-frame-body'
    document.body.replaceChildren(...section.childNodes)
  }

  return {
    frame,
    again,
    compare,
    trade,
    appPhone,
    phoneTop,
    phoneNav,
    appDesktop,
    start,
    PHONE_NAV,
    SIZES,
  }
})()
