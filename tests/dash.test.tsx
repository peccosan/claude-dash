import { expect, test } from 'claude-code/testing'

import { buildLines, fmt, labels } from '../hooks/register'
import type { Snap } from '../types'

const text = (segs: { t: string }[]) => segs.map(s => s.t).join('')

const SNAP: Snap = {
  turn: { 'claude-opus-5-5': { in: 2, out: 722, cr: 103227, cw: 2557, n: 1 } },
  liveModel: 'claude-opus-5-5',
  subs: [{ label: 'Explore', model: 'claude-haiku-5-5' }],
  chat: {
    'claude-opus-5-5': { in: 18000, out: 41000, cr: 1900000, cw: 120000, n: 9 },
    'claude-haiku-5-5': { in: 9000, out: 6000, cr: 82000, cw: 1000, n: 3 },
  },
  all: {
    'claude-haiku-4-5-20251001': { in: 1, out: 1, cr: 1, cw: 1, n: 1 },
    'claude-haiku-5-5': { in: 1, out: 1, cr: 1, cw: 1, n: 1 },
  },
  allSessions: 6,
  allState: 'ok',
  ctxPct: 52,
  ctxTokens: 104000,
  ctxWindow: 200000,
  costUsd: 4.123,
  costUnknownPrice: false,
  startedAt: 0,
  now: 23 * 60000,
  skill: 'plugin-authoring',
  err: null,
}

test('numbers and model names are short', async () => {
  expect(fmt(722)).toBe('722')
  expect(fmt(2557)).toBe('2.6k')
  expect(fmt(41000)).toBe('41k')
  expect(fmt(1900000)).toBe('1.9M')
  expect(labels(['claude-opus-5-5', 'claude-sonnet-5'])).toEqual({ 'claude-opus-5-5': 'Opus', 'claude-sonnet-5': 'Sonnet' })
  expect(labels(['claude-haiku-4-5-20251001', 'claude-haiku-5-5'])).toEqual({
    'claude-haiku-4-5-20251001': 'Haiku4.5',
    'claude-haiku-5-5': 'Haiku5.5',
  })
})

test('every view fits wide and narrow, gauges always present', async () => {
  for (const view of ['live', 'chat', 'all'] as const) {
    for (const w of [110, 50, 30]) {
      const [a, b] = buildLines(SNAP, view, true, w)
      expect(text(a).length <= w || w < 35).toBe(true)
      expect(text(b).length <= w).toBe(true)
      expect(text(b).startsWith('ctx')).toBe(true)
    }
  }
  const [live] = buildLines(SNAP, 'live', true, 110)
  expect(text(live)).toBe('LIVE ▸ Opus in 2 out 722 cache r 103k w 2.6k │ sub Haiku·Explore')
  const [, gauges] = buildLines(SNAP, 'chat', false, 110)
  expect(text(gauges)).toBe('ctx ▓▓▓▓▓░░░░░ 52% │ ≈$4.12 │ 23m │ skill: plugin-authoring')
})

test('context colour turns amber past 70 and red past 90', async () => {
  const colourAt = (p: number) => buildLines({ ...SNAP, ctxPct: p }, 'live', false, 110)[1][1]!.c
  expect(colourAt(50)).toBe(undefined)
  expect(colourAt(75)).toBe('warning')
  expect(colourAt(95)).toBe('error')
})

test('missing figures show n/a and an error shows a marker', async () => {
  const [, b] = buildLines({ ...SNAP, ctxPct: null, costUsd: null, err: 'boom' }, 'chat', false, 110)
  expect(text(b)).toContain('ctx n/a')
  expect(text(b)).toContain('cost n/a')
  expect(text(b)).toContain('dash:err')
})
