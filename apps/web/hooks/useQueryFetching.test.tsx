import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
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
import { useQueriesFetching, useQueryFetching } from './useQueryFetching'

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
  const root = createRoot(document.createElement('div'))
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    )
    await settle()
  })
  t.after(() => act(() => root.unmount()))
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

const seen = new Map<string, boolean | number>()

function Fetching({ id, queryKey }: { id: string; queryKey: QueryKey }) {
  seen.set(id, useQueryFetching(queryKey))
  return null
}

function Counting({ id, queryKey }: { id: string; queryKey: QueryKey }) {
  seen.set(id, useQueriesFetching(queryKey))
  return null
}

test('useQueryFetching follows the query with exactly that key', async (t) => {
  const client = newClient(t)
  await mount(
    t,
    client,
    <Fetching id="exact" queryKey={['reference', 'track-1', null]} />,
  )
  assert.equal(seen.get('exact'), false)

  const longer = startFetch(client, ['reference', 'track-1', null, 'more'])
  const other = startFetch(client, ['reference', 'track-2', null])
  await act(settle)
  assert.equal(seen.get('exact'), false)

  const own = startFetch(client, ['reference', 'track-1', null])
  await act(settle)
  assert.equal(seen.get('exact'), true)

  await longer.finish()
  await other.finish()
  assert.equal(seen.get('exact'), true)
  await own.finish()
  assert.equal(seen.get('exact'), false)
})

test('useQueryFetching does nothing for events about other queries', async (t) => {
  const client = newClient(t)
  await mount(
    t,
    client,
    <>
      {Array.from({ length: 30 }, (_, index) => (
        <Fetching
          key={index}
          id={`row-${index}`}
          queryKey={['reference', `track-${index}`, null]}
        />
      ))}
    </>,
  )
  const result = await measure(t, client, () => unrelatedEvents(client))
  assert.deepEqual(result, { scheduled: 0, scans: 0 })
})

const prefix = ['ratings', 'albums']

test('useQueriesFetching counts the fetching queries under a prefix', async (t) => {
  const client = newClient(t)
  await mount(t, client, <Counting id="count" queryKey={prefix} />)
  assert.equal(seen.get('count'), 0)

  const first = startFetch(client, [...prefix, 'page-1'])
  const second = startFetch(client, [...prefix, 'page-2'])
  const outside = startFetch(client, ['ratings', 'films', 'page-1'])
  await act(settle)
  assert.equal(seen.get('count'), 2)

  await first.finish()
  assert.equal(seen.get('count'), 1)
  await outside.finish()
  assert.equal(seen.get('count'), 1)
  await second.finish()
  assert.equal(seen.get('count'), 0)

  const result = await measure(t, client, () => unrelatedEvents(client))
  assert.deepEqual(result, { scheduled: 0, scans: 0 })
})

// `useIsFetching` is called back for every cache event and scans the whole
// cache each time, which delays every query result on pages with many rows.
const skipped = new Set(['node_modules', '.next', '.open-next', '.wrangler'])

async function sourceFiles(directory: URL): Promise<URL[]> {
  const found: URL[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (skipped.has(entry.name)) continue
    if (entry.isDirectory())
      found.push(...(await sourceFiles(new URL(`${entry.name}/`, directory))))
    else if (
      /\.[cm]?[jt]sx?$/.test(entry.name) &&
      !/\.(test|spec)\.tsx?$/.test(entry.name)
    )
      found.push(new URL(entry.name, directory))
  }
  return found
}

test('no web source imports useIsFetching', async () => {
  const root = new URL('../', import.meta.url)
  const failures: string[] = []
  for (const file of await sourceFiles(root)) {
    const source = await readFile(file, 'utf8')
    const relative = fileURLToPath(file).slice(fileURLToPath(root).length)
    for (const match of source.matchAll(
      /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@tanstack\/react-query['"]/g,
    )) {
      if (!/\buseIsFetching\b/.test(match[1] ?? '')) continue
      const line = source.slice(0, match.index).split('\n').length
      failures.push(
        `${relative}:${line} imports useIsFetching; use useQueryFetching or useQueriesFetching from hooks/useQueryFetching`,
      )
    }
  }
  assert.deepEqual(failures, [])
})
