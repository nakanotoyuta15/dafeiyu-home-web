import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  mergeSessions,
  stripServerFileHandles,
} from '../src/services/chat/history/mergeSessions.js'
import { groupSessions } from '../src/services/chat/sessionGroups.js'
import type { Session, SessionSummary } from '../src/services/chat/types.js'

const DAY = 86_400_000

test('groupSessions puts pinned sessions in top Pinned group sorted by pinnedAt desc', () => {
  const now = new Date('2026-12-21T12:00:00+08:00').getTime()
  const sessions: SessionSummary[] = [
    {
      id: 'today-1',
      title: 'Today',
      createdAt: now - 1000,
      updatedAt: now - 1000,
    },
    {
      id: 'old-pinned-1',
      title: 'Old Pinned 1',
      createdAt: now - 10 * DAY,
      updatedAt: now - 10 * DAY,
      pinned: true,
      pinnedAt: now - 5000,
    },
    {
      id: 'old-pinned-2',
      title: 'Old Pinned 2',
      createdAt: now - 20 * DAY,
      updatedAt: now - 20 * DAY,
      pinned: true,
      pinnedAt: now - 2000,
    },
    {
      id: 'unpinned-old',
      title: 'Unpinned Old',
      createdAt: now - 10 * DAY,
      updatedAt: now - 10 * DAY,
      pinned: false,
      pinnedAt: now - 1000,
    },
  ]

  const groups = groupSessions(sessions, now)
  assert.equal(groups[0]?.key, 'sessionHistoryTimelineLabelPinned')
  assert.deepEqual(
    groups[0]?.sessions.map((s) => s.id),
    ['old-pinned-2', 'old-pinned-1']
  )
  assert.equal(groups[1]?.key, 'sessionHistoryTimelineLabelToday')
  assert.deepEqual(
    groups[1]?.sessions.map((s) => s.id),
    ['today-1']
  )
  assert.equal(groups[2]?.key, 'sessionHistoryTimelineLabel30days')
  assert.deepEqual(
    groups[2]?.sessions.map((s) => s.id),
    ['unpinned-old']
  )
})

test('mergeSessions keeps newer pin/unpin state based on pinnedAt', () => {
  const base: Session = {
    id: 's1',
    title: 'Test',
    createdAt: 1000,
    updatedAt: 2000,
    rootMessageId: null,
    messages: [],
  }

  const localPinned: Session = { ...base, pinned: true, pinnedAt: 3000 }
  const remoteUnpinnedNewer: Session = { ...base, pinned: false, pinnedAt: 4000 }
  const mergedUnpin = mergeSessions(localPinned, remoteUnpinnedNewer)
  assert.equal(mergedUnpin.pinned, false)
  assert.equal(mergedUnpin.pinnedAt, 4000)

  const localUnpinnedOlder: Session = { ...base, pinned: false, pinnedAt: 2500 }
  const remotePinnedNewer: Session = { ...base, pinned: true, pinnedAt: 5000 }
  const mergedPin = mergeSessions(localUnpinnedOlder, remotePinnedNewer)
  assert.equal(mergedPin.pinned, true)
  assert.equal(mergedPin.pinnedAt, 5000)
})

test('stripServerFileHandles preserves pinned metadata', () => {
  const session: Session = {
    id: 's2',
    title: 'Pinned chat',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: true,
    pinnedAt: 2500,
    rootMessageId: null,
    messages: [],
  }
  const stripped = stripServerFileHandles(session)
  assert.equal(stripped.pinned, true)
  assert.equal(stripped.pinnedAt, 2500)
})
