import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type QueryKey,
} from '@tanstack/react-query'
import { SpotifyAlbumReferenceLink } from './spotify-album-reference-link'

/**
 * The web tests have no DOM library. React only needs a container to attach
 * to, so these few nodes stand in for the document while the hooks mount.
 */
class TestNode {
  childNodes: TestNode[] = []
  parentNode: TestNode | null = null
  nodeValue: string | null = null
  readonly namespaceURI = null
  private readonly attributes = new Map<string, string>()
  constructor(
    readonly ownerDocument: TestDocument | null,
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}
  get tagName() {
    return this.nodeName
  }
  get firstChild() {
    return this.childNodes[0] ?? null
  }
  get lastChild() {
    return this.childNodes.at(-1) ?? null
  }
  get firstElementChild() {
    return this.childNodes.find((node) => node.nodeType === 1) ?? null
  }
  get textContent(): string {
    return this.nodeValue ?? this.childNodes.map((n) => n.textContent).join('')
  }
  set textContent(text: string) {
    for (const node of this.childNodes) node.parentNode = null
    this.childNodes = []
    if (text && this.ownerDocument)
      this.appendChild(this.ownerDocument.createTextNode(text))
  }
  appendChild(node: TestNode) {
    return this.insertBefore(node, null)
  }
  insertBefore(node: TestNode, before: TestNode | null) {
    node.parentNode?.removeChild(node)
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index < 0) this.childNodes.push(node)
    else this.childNodes.splice(index, 0, node)
    node.parentNode = this
    return node
  }
  removeChild(node: TestNode) {
    this.childNodes = this.childNodes.filter((child) => child !== node)
    node.parentNode = null
    return node
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null
  }
  hasAttribute(name: string) {
    return this.attributes.has(name)
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value))
  }
  removeAttribute(name: string) {
    this.attributes.delete(name)
  }
  addEventListener() {}
  removeEventListener() {}
}

class TestDocument extends TestNode {
  activeElement = null
  body = null
  readonly defaultView = { document: this, HTMLIFrameElement: TestNode }
  constructor() {
    super(null, 9, '#document')
  }
  createElement(name: string) {
    return new TestNode(this, 1, name.toUpperCase())
  }
  createTextNode(text: string) {
    const node = new TestNode(this, 3, '#text')
    node.nodeValue = text
    return node
  }
}

const testDocument = new TestDocument()
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: testDocument,
})
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { event: undefined, document: testDocument },
})
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)

async function settle() {
  for (let turn = 0; turn < 5; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0))
}

function newClient(t: TestContext) {
  const client = new QueryClient()
  client.mount()
  t.after(() => {
    client.clear()
    client.unmount()
  })
  return client
}

async function mount(t: TestContext, client: QueryClient, node: ReactElement) {
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    )
    await settle()
  })
  t.after(() => act(() => root.unmount()))
  return container
}

/** A fetch on `queryKey` that stays in flight until `finish` is called. */
function startFetch(client: QueryClient, queryKey: QueryKey) {
  const answer: { finish: (value: string) => void } = { finish: () => {} }
  const done = client.fetchQuery({
    queryKey,
    queryFn: () =>
      new Promise<string>((resolve) => {
        answer.finish = resolve
      }),
  })
  return {
    finish: async () => {
      await act(async () => {
        answer.finish('done')
        await done
        await settle()
      })
    },
  }
}

/**
 * Counts what the notify manager schedules and what scans the cache while
 * `burst` runs. Scheduled callbacks still run, so a subscriber that is
 * scheduled also gets to scan.
 */
async function measure(t: TestContext, client: QueryClient, burst: () => void) {
  const findAll = t.mock.method(client.getQueryCache(), 'findAll')
  let scheduled = 0
  notifyManager.setScheduler((callback) => {
    scheduled += 1
    defaultScheduler(callback)
  })
  t.after(() => notifyManager.setScheduler(defaultScheduler))
  await act(async () => {
    burst()
    await settle()
  })
  notifyManager.setScheduler(defaultScheduler)
  return { scheduled, scans: findAll.mock.callCount() }
}

/** 200 writes to unrelated queries, and observers added to and removed from others. */
function unrelatedEvents(client: QueryClient) {
  for (let index = 0; index < 200; index += 1)
    client.setQueryData(['other', index], index)
  for (let index = 0; index < 20; index += 1)
    new QueryObserver(client, {
      queryKey: ['other-observed', index],
      enabled: false,
    }).subscribe(() => undefined)()
}

function links(count: number) {
  return Array.from({ length: count }, (_, index) => (
    <SpotifyAlbumReferenceLink key={index} trackId={`track-${index}`}>
      Album {index}
    </SpotifyAlbumReferenceLink>
  ))
}

test('a page of Spotify album links does nothing for events about other queries', async (t) => {
  const client = newClient(t)
  await mount(t, client, <>{links(30)}</>)
  const result = await measure(t, client, () => unrelatedEvents(client))
  assert.deepEqual(result, { scheduled: 0, scans: 0 })
})

test('a Spotify album link is busy while its album is opening', async (t) => {
  const client = newClient(t)
  const container = await mount(
    t,
    client,
    <SpotifyAlbumReferenceLink trackId="track-7" spotifyAlbumId="album-3">
      Album
    </SpotifyAlbumReferenceLink>,
  )
  const link = container.firstElementChild
  assert.ok(link)
  assert.equal(link.nodeName, 'A')
  assert.equal(link.getAttribute('aria-busy'), null)

  const other = startFetch(client, ['spotify-album-reference', 'track-7', null])
  await act(settle)
  assert.equal(link.getAttribute('aria-busy'), null)

  const opening = startFetch(client, [
    'spotify-album-reference',
    'track-7',
    'album-3',
  ])
  await act(settle)
  assert.equal(link.getAttribute('aria-busy'), 'true')

  await opening.finish()
  assert.equal(link.getAttribute('aria-busy'), null)
  await other.finish()
})
