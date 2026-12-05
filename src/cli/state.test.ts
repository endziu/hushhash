import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeypair } from '../shared/keypair'
import { NAME_MAX_LENGTH, LocalState, cleanName, statePath } from './state'

let directory: string
let path: string
const self = generateKeypair().address
const bob = generateKeypair().address

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hushhash-state-'))
  path = join(directory, 'tui-state.json')
})

afterEach(() => rmSync(directory, { recursive: true, force: true }))

test('the state file sits beside the identity file', () => {
  expect(statePath('/home/me/.config/hushhash/identity.json')).toBe('/home/me/.config/hushhash/tui-state.json')
})

test('names, last-seen and removals survive a reload, in a private file', () => {
  const state = LocalState.load(path, self)
  state.setName(bob, '  Bob  ')
  state.markSeen(bob, 2000)
  const reloaded = LocalState.load(path, self)
  expect(reloaded.name(bob)).toBe('Bob')
  expect(reloaded.lastSeen(bob)).toBe(2000)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  // Written atomically: no temporary file is left behind.
  expect(readdirSync(directory)).toEqual(['tui-state.json'])

  reloaded.remove(bob, 3000)
  const removed = LocalState.load(path, self)
  expect(removed.name(bob)).toBeNull()
  expect(removed.lastSeen(bob)).toBeNull()
  expect(removed.isRemoved(bob, 3000)).toBe(true)
  expect(removed.isRemoved(bob, 3001)).toBe(false)
  expect(removed.unreadAfter(bob)).toBe(3000)
})

test('a missing or corrupt file starts empty', () => {
  expect(LocalState.load(join(directory, 'missing.json'), self).names()).toEqual({})
  writeFileSync(path, '{not json')
  const state = LocalState.load(path, self)
  expect(state.names()).toEqual({})
  // And the next change replaces it with a valid file.
  state.setName(bob, 'Bob')
  expect(LocalState.load(path, self).name(bob)).toBe('Bob')
})

test('invalid entries are dropped and the rest kept', () => {
  writeFileSync(path, JSON.stringify({ version: 1, identities: { [self]: { conversations: {
    [bob]: { name: 'Bob', lastSeen: 'yesterday', removedAt: -1 },
    '0xNOT': { name: 'nobody' },
    [generateKeypair().address]: { name: 42 },
  } } } }))
  const state = LocalState.load(path, self)
  expect(state.names()).toEqual({ [bob]: 'Bob' })
  expect(state.lastSeen(bob)).toBeNull()
})

test('each identity keeps its own state in the same file', () => {
  const other = generateKeypair().address
  LocalState.load(path, self).setName(bob, 'Bob')
  LocalState.load(path, other).setName(bob, 'Robert')
  expect(LocalState.load(path, self).name(bob)).toBe('Bob')
  expect(LocalState.load(path, other).name(bob)).toBe('Robert')
  expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).identities).sort()).toEqual([self, other].sort())
})

test('names are trimmed and capped; an empty name clears it', () => {
  const state = LocalState.memory(self)
  expect(state.setName(bob, 'x'.repeat(NAME_MAX_LENGTH + 10))).toHaveLength(NAME_MAX_LENGTH)
  // Counted in characters, so an emoji is never cut in half.
  expect([...cleanName('🙂'.repeat(NAME_MAX_LENGTH + 1))]).toHaveLength(NAME_MAX_LENGTH)
  expect(state.setName(bob, '   ')).toBe('')
  expect(state.name(bob)).toBeNull()
  expect(state.names()).toEqual({})
})

test('last-seen only moves forward', () => {
  const state = LocalState.memory(self)
  state.markSeen(bob, 5000)
  state.markSeen(bob, 4000)
  expect(state.lastSeen(bob)).toBe(5000)
})

test('a failed save is reported and the state in memory kept', () => {
  writeFileSync(join(directory, 'file'), '')
  const state = LocalState.load(join(directory, 'file', 'tui-state.json'), self)
  const errors: unknown[] = []
  state.onError = error => errors.push(error)
  state.setName(bob, 'Bob')
  expect(errors).toHaveLength(1)
  expect(state.name(bob)).toBe('Bob')
})

test('desktop notifications are on until turned off, per identity', () => {
  const other = generateKeypair().address
  const state = LocalState.load(path, self)
  expect(state.notifications()).toBe(true)
  state.setNotifications(false)
  expect(LocalState.load(path, self).notifications()).toBe(false)
  expect(LocalState.load(path, other).notifications()).toBe(true)
  LocalState.load(path, self).setNotifications(true)
  expect(LocalState.load(path, self).notifications()).toBe(true)
  // On is the default, so it is not written.
  expect(JSON.parse(readFileSync(path, 'utf8')).identities[self]).toEqual({ conversations: {} })
})

test('listed conversations are remembered, newest first, until removed', () => {
  const carol = generateKeypair().address
  const state = LocalState.load(path, self)
  state.remember([{ address: bob, last_message_at: 1000 }, { address: carol, last_message_at: 2000 }])
  // Times only move forward.
  state.remember([{ address: bob, last_message_at: 500 }])
  expect(LocalState.load(path, self).remembered()).toEqual([
    { address: carol, last_message_at: 2000 },
    { address: bob, last_message_at: 1000 },
  ])

  state.remove(carol, 2000)
  expect(LocalState.load(path, self).remembered()).toEqual([{ address: bob, last_message_at: 1000 }])
  // Newer activity brings it back.
  state.remember([{ address: carol, last_message_at: 3000 }])
  expect(state.remembered()[0]).toEqual({ address: carol, last_message_at: 3000 })
  expect(state.unreadAfter(carol)).toBe(2000)
})

test('a conversation seen before conversations were remembered is remembered from when you saw it', () => {
  const state = LocalState.load(path, self)
  state.setName(bob, 'Bob')
  expect(state.remembered()).toEqual([])
  state.markSeen(bob, 1500)
  expect(LocalState.load(path, self).remembered()).toEqual([{ address: bob, last_message_at: 1500 }])
  state.remove(bob, 1500)
  expect(state.remembered()).toEqual([])
})

test('merge keeps expired conversations, drops removed ones, and remembers the rest', () => {
  const carol = generateKeypair().address
  const dave = generateKeypair().address
  const state = LocalState.load(path, self)
  state.remember([{ address: carol, last_message_at: 1000 }])
  state.remove(dave, 3000)
  const merged = state.merge([{ address: bob, last_message_at: 2000 }, { address: dave, last_message_at: 3000 }])
  expect(merged).toEqual({
    conversations: [{ address: bob, last_message_at: 2000 }, { address: carol, last_message_at: 1000 }],
    expired: [{ address: carol, last_message_at: 1000 }],
  })
  expect(LocalState.load(path, self).remembered().map(conversation => conversation.address)).toEqual([bob, carol])
})
