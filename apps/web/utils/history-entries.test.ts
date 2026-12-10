import assert from 'node:assert/strict'
import { test } from 'node:test'
import { historyEntryDecision, recordHistoryEntry } from './history-entries'

// Tab one made entries a and b, tab two made c and d.
const entries = ['a', 'b', 'c', 'd'].map((key, index) => ({ key, index }))
const owners = { a: 'one', b: 'one', c: 'two', d: 'two' }
function at(key: string) {
  const found = entries.find((entry) => entry.key === key)
  if (!found) throw new Error('No fixture entry ' + key)
  return found
}

test('an entry the showing tab made, or no tab recorded, stays in that tab', () => {
  const base = { owners, openTabIds: ['one', 'two'], entries }
  assert.deepEqual(
    historyEntryDecision({
      ...base,
      current: at('c'),
      previous: at('d'),
      activeId: 'two',
    }),
    { kind: 'own' },
  )
  assert.deepEqual(
    historyEntryDecision({
      ...base,
      owners: {},
      current: at('b'),
      previous: at('c'),
      activeId: 'two',
    }),
    { kind: 'own' },
  )
})

test('Back into an entry another open tab made selects that tab', () => {
  assert.deepEqual(
    historyEntryDecision({
      current: at('b'),
      previous: at('c'),
      owners,
      openTabIds: ['one', 'two'],
      activeId: 'two',
      entries,
    }),
    { kind: 'select', tabId: 'one' },
  )
})

test("a closed tab's entries are skipped in the direction of travel", () => {
  const closed = { owners, openTabIds: ['two'], activeId: 'two', entries }
  const withEarlier = [{ key: 'z', index: -1 }, ...entries]
  assert.deepEqual(
    historyEntryDecision({
      ...closed,
      entries: withEarlier,
      owners: { ...owners, z: 'two' },
      current: at('b'),
      previous: at('c'),
    }),
    { kind: 'skip', key: 'z' },
  )
  assert.deepEqual(
    historyEntryDecision({ ...closed, current: at('b'), previous: at('c') }),
    { kind: 'skip', key: 'c' },
    'with nothing left behind them, Back returns to the entry it left',
  )
  assert.deepEqual(
    historyEntryDecision({
      ...closed,
      owners: { a: 'two', b: 'one', c: 'one', d: 'two' },
      current: at('b'),
      previous: at('a'),
    }),
    { kind: 'skip', key: 'd' },
    'Forward passes over them too',
  )
})

test('recording an entry keeps only entries still in the history', () => {
  assert.deepEqual(
    recordHistoryEntry({ gone: 'one', a: 'one' }, 'b', 'two', entries),
    { a: 'one', b: 'two' },
  )
  assert.deepEqual(recordHistoryEntry({ a: 'one' }, 'a', 'two', entries), {
    a: 'two',
  })
})
