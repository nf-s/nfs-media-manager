import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  beginLibraryWrite,
  libraryWriteState,
  subscribeLibraryWrites,
} from './library-writes'

test('a write is pending from its start until it settles, once', () => {
  let calls = 0
  const unsubscribe = subscribeLibraryWrites(() => {
    calls += 1
  })
  const before = libraryWriteState()
  const settle = beginLibraryWrite()
  const during = libraryWriteState()
  assert.equal(during.pending, before.pending + 1)
  assert.notEqual(during.generation, before.generation)
  assert.equal(libraryWriteState(), during)
  const other = beginLibraryWrite()
  settle()
  assert.equal(libraryWriteState().pending, before.pending + 1)
  other()
  const after = libraryWriteState()
  assert.equal(after.pending, before.pending)
  assert.ok(after.settledAt > 0)
  settle()
  assert.equal(libraryWriteState(), after)
  assert.equal(calls, 4)
  unsubscribe()
  beginLibraryWrite()()
  assert.equal(calls, 4)
})
