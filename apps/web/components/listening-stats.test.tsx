import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ListeningSeriesSchema } from '@repo/schemas/lastfm'
import { formatDate } from '@repo/ui/lib/format'
import { FactFigure, Stats, type StatItem } from '@repo/ui/components/ds/facts'
import { type ListeningTabLink, useScrobbleFigures } from './listening-stats'
import { ConfigContext } from './providers'

const network = mock.method(globalThis, 'fetch', async () => {
  throw new Error('Network forbidden in listening stats tests')
})

function monthKey(offset: number) {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1))
    .toISOString()
    .slice(0, 7)
}

const series = ListeningSeriesSchema.parse({
  total: 21,
  firstDate: '2019-03-08',
  lastDate: '2026-11-12',
  historyFrom: '2018-06-20',
  daysFrom: '2021-11-16',
  daysTo: '2026-11-16',
  days: [],
  months: [
    { month: '2019-03', count: 9 },
    { month: monthKey(3), count: 5 },
    { month: monthKey(0), count: 7 },
  ],
})

const items = [
  { label: 'scrobbles', value: '21' },
  { label: 'last played', value: formatDate('2026-11-12', 'UTC') },
]

function render(data: unknown, failed: boolean, stats: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  })
  const queryKey = ['album', 'album-1', 'listening-series']
  if (data !== undefined) client.setQueryData(queryKey, data)
  if (failed)
    client
      .getQueryCache()
      .build(client, { queryKey })
      .setState({
        status: 'error',
        error: new Error('Offline'),
        fetchStatus: 'idle',
      })
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ConfigContext.Provider
          value={{
            appUrl: 'https://app.example.test',
            apiBaseUrl: 'https://api.example.test',
          }}
        >
          {stats}
        </ConfigContext.Provider>
      </QueryClientProvider>,
    )
  } finally {
    client.clear()
    assert.equal(network.mock.callCount(), 0)
  }
}

test('a stats row without a trend is unchanged', () => {
  assert.equal(
    renderToStaticMarkup(<Stats items={items} />),
    '<div class="ds-stats">' +
      '<div class="ds-stat"><span class="ds-stat-value">21</span><span class="ds-stat-label">scrobbles</span></div>' +
      '<div class="ds-stat"><span class="ds-stat-value">12 Nov 2026</span><span class="ds-stat-label">last played</span></div>' +
      '</div>',
  )
})

function Figures({
  items,
  listening,
}: {
  items: readonly StatItem[]
  listening?: ListeningTabLink
}) {
  const figures = useScrobbleFigures('album', 'album-1', items, listening)
  return (
    <div className="ds-detail-facts">
      {figures.map((figure) => (
        <FactFigure key={figure.label} item={figure} />
      ))}
    </div>
  )
}

test('header figures lead with the series total and last date, without a trend, and are empty before it loads', () => {
  const figures = <Figures items={[{ label: 'playlists', value: '3' }]} />
  assert.equal(
    render(series, false, figures),
    '<div class="ds-detail-facts">' +
      '<span class="ds-fact-figure">21 scrobbles</span>' +
      `<span class="ds-fact-figure">Last played ${formatDate('2026-11-12', 'UTC')}</span>` +
      '<span class="ds-fact-figure">3 playlists</span>' +
      '</div>',
  )
  const empty =
    '<span class="ds-fact-figure"><span class="ds-empty-value">–</span> scrobbles</span>' +
    '<span class="ds-fact-figure">Last played <span class="ds-empty-value">–</span></span>'
  assert.ok(render(undefined, false, figures).includes(empty))
  assert.ok(render(undefined, true, figures).includes(empty))
  assert.match(
    render({ ...series, total: 0, lastDate: null, months: [] }, false, figures),
    /<span class="ds-fact-figure">0 scrobbles<\/span>/,
  )
})

test('the scrobbles figure opens Listening when given', () => {
  const opened: string[] = []
  const html = render(
    series,
    false,
    <Figures
      items={[]}
      listening={{
        href: '/albums/album-1?tab=listening',
        onOpen: () => opened.push('listening'),
      }}
    />,
  )
  assert.match(
    html,
    /<a class="ds-fact-figure" data-workspace-href="\/albums\/album-1\?tab=listening" data-workspace-label="Open Listening"[^>]*href="\/albums\/album-1\?tab=listening"[^>]*>21 scrobbles<\/a>/,
  )
  assert.doesNotMatch(html, /<svg/)
})
