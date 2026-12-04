import { expect, test, type Page } from '@playwright/test'
import { webOrigin } from './preview'

const queuedMix = 'Tidal Hours w/ Odd Weather'

// SDK fixtures listen before the app mounts the iframe. Cache its ready
// signal in case it arrives before the app binds a listener.
const widgetBridge = `
  const readyFrames = new WeakSet();
  const listeners = new WeakMap();
  window.addEventListener('message', (event) => {
    if (event.origin !== widgetOrigin || !event.source) return;
    if (event.data === 'ready') readyFrames.add(event.source);
    listeners.get(event.source)?.get(event.data)?.();
  });

  function player(frame) {
    const callbacks = new Map();
    const source = frame.contentWindow;
    listeners.set(source, callbacks);
    // A YouTube iframe may have loaded before its SDK. The SDK can then
    // start the readiness handshake from the parent.
    source.postMessage('listening', widgetOrigin);
    return {
      ready: new Promise((resolve) => {
        if (readyFrames.has(source)) resolve();
        else callbacks.set('ready', resolve);
      }),
      play: () => source.postMessage('play', widgetOrigin),
      pause: () => source.postMessage('pause', widgetOrigin),
      callbacks,
    };
  }
`

const soundCloudApi = `
(() => {
  const widgetOrigin = 'https://w.soundcloud.com';
  ${widgetBridge}
  function Widget(frame) {
    const { ready, callbacks, play, pause } = player(frame);
    return {
      play,
      pause,
      bind(event, listener) {
        if (event === 'ready') void ready.then(listener);
        else callbacks.set(event, listener);
      },
      unbind(event) { callbacks.delete(event); },
      seekTo() {},
    };
  }
  Widget.Events = {
    READY: 'ready', PLAY: 'play', PAUSE: 'pause', FINISH: 'ended',
    ERROR: 'error', PLAY_PROGRESS: 'progress', SEEK: 'seek',
  };
  window.SC = { Widget };
})();
`

const mixcloudApi = `
(() => {
  const widgetOrigin = 'https://www.mixcloud.com';
  ${widgetBridge}
  function PlayerWidget(frame) {
    const { ready, callbacks, play, pause } = player(frame);
    const events = Object.fromEntries(
      ['play', 'pause', 'progress', 'ended', 'error'].map((event) => [
        event,
        {
          on: (listener) => callbacks.set(event, listener),
          off: () => callbacks.delete(event),
        },
      ])
    );
    return { ready, play: async () => play(), pause: async () => pause(), seek: async () => {}, events };
  }
  window.Mixcloud = { PlayerWidget };
})();
`

const youtubeApi = `
(() => {
  const widgetOrigin = 'https://www.youtube-nocookie.com';
  ${widgetBridge}
  class Player {
    constructor(frame, { events }) {
      const { ready, callbacks, play, pause } = player(frame);
      this.playVideo = play;
      this.pauseVideo = pause;
      for (const [event, data] of [['play', 1], ['pause', 2], ['ended', 0]]) {
        callbacks.set(event, () => events.onStateChange({ target: this, data }));
      }
      void ready.then(() => events.onReady({ target: this }));
    }
    seekTo() {}
    getCurrentTime() { return 0; }
    destroy() {}
  }
  window.YT = { Player };
  window.onYouTubeIframeAPIReady();
})();
`

const widgetScripts = new Map([
  ['w.soundcloud.com/player/api.js', soundCloudApi],
  ['widget.mixcloud.com/media/js/widgetApi.js', mixcloudApi],
  ['www.youtube.com/iframe_api', youtubeApi],
])

const iframePage = `
  <!doctype html>
  <p role="status">Paused</p>
  <button type="button">Finish recording</button>
  <script>
    const parentOrigin = ${JSON.stringify(webOrigin)};
    const status = document.querySelector('[role="status"]');
    const send = (event) => window.parent.postMessage(event, parentOrigin);
    window.addEventListener('message', (event) => {
      if (event.source !== window.parent || event.origin !== parentOrigin) return;
      if (event.data === 'listening') { send('ready'); return; }
      if (event.data !== 'play' && event.data !== 'pause') return;
      status.textContent = event.data === 'play' ? 'Playing' : 'Paused';
      send(event.data);
    });
    document.querySelector('button').addEventListener('click', () => send('ended'));
    send('ready');
  </script>
`

async function mockMixWidgets(page: Page) {
  await page.route(
    /^https:\/\/(?:[\w.-]+\.)?(?:soundcloud|mixcloud|youtube|youtube-nocookie)\.com\//,
    (route) => {
      const { hostname, pathname } = new URL(route.request().url())
      const resource = hostname + pathname
      const script = widgetScripts.get(resource)
      if (script)
        return route.fulfill({
          contentType: 'application/javascript',
          body: script,
        })
      if (
        resource === 'w.soundcloud.com/player/' ||
        resource === 'www.mixcloud.com/widget/iframe/' ||
        resource === 'www.youtube-nocookie.com/embed/example0001'
      ) {
        return route.fulfill({ contentType: 'text/html', body: iframePage })
      }
      return route.abort()
    },
  )
}

for (const { provider, id, title } of [
  {
    provider: 'SoundCloud',
    id: 'nts.pv-tidal-hours-1',
    title: 'Tidal Hours w/ Mara Quill',
  },
  {
    provider: 'YouTube',
    id: 'rinse.pv-lantern-club-4',
    title: 'Lantern Club closing set',
  },
]) {
  test(`a finished ${provider} mix starts the queued Mixcloud recording`, async ({
    page,
  }) => {
    await mockMixWidgets(page)
    await page.goto('/mixes/nts.pv-tidal-hours-2')
    await page
      .getByRole('button', { name: `Add ${queuedMix} to queue` })
      .click()
    const dock = page.getByRole('region', { name: 'Mix player' })
    await expect(
      dock.getByRole('button', { name: 'Mix queue: 1 queued' }),
    ).toBeVisible()

    await page.goto(`/mixes/${id}`)
    await page
      .getByRole('button', { name: `Play ${title}`, exact: true })
      .click()
    const initial = dock.getByTitle(`${title} on ${provider}`)
    await expect(initial).toBeVisible()
    await expect(initial.contentFrame().getByRole('status')).toHaveText(
      'Playing',
    )
    await initial
      .contentFrame()
      .getByRole('button', { name: 'Finish recording' })
      .click()

    const mixcloud = dock.getByTitle(`${queuedMix} on Mixcloud`)
    await expect(mixcloud).toBeVisible()
    await expect(mixcloud.contentFrame().getByRole('status')).toHaveText(
      'Playing',
    )
    await expect(initial).toHaveCount(0)
    await expect(dock.getByRole('link', { name: queuedMix })).toBeVisible()
    await expect(
      dock.getByRole('button', { name: 'Mix queue: 0 queued' }),
    ).toBeVisible()
  })
}
