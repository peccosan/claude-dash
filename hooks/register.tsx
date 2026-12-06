import { atom, read, update } from 'claude-code'
import type { Color, EngineInterface, Register } from 'claude-code'

type $T = EngineInterface

import type { Snap, Tok, Totals, View } from '../types'

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Bump the shape tag when Snap's fields change: it declines older values.
const snapAtom = atom({ plugin: 'dash', key: 'snap' } as const, null, {
  shape: 'snap-1',
})
const viewAtom = atom({ plugin: 'dash', key: 'view' } as const, 'live' as View)

const VIEWS: View[] = ['live', 'chat', 'all']
const CHUNK = 4 * 1024 * 1024 - 1024 // stay under the 4 MiB read cap
const FAST_MS = 3000
const SLOW_MS = 30000
const MAX_IDS = 50000

/** What the scanner knows about one transcript file. Persisted. */
type FileState = {
  off: number // bytes consumed so far
  skip?: boolean // inside a line longer than one chunk
  t: Totals // usage counted from this file
  skill?: string // last Skill tool call seen in this file
}
type Cache = { v: 2; files: Record<string, FileState>; ids: string[] }

type Ctx = {
  root: string // ~/.claude/projects
  mainFile: string // this session's transcript
  subDir: string // this session's subagents folder
}

// Module variables start over on a reload; what must survive lives in $.store.
let cache: Cache | null = null
let seen = new Set<string>()
let ctx: Ctx | null = null
let busy = false
let lastRefreshMs = 0
let lastSlowMs = 0
let lastError: string | null = null
let allState: Snap['allState'] = 'scanning'

let turn: Totals = {}
let liveModel: string | null = null
let liveSkill: string | null = null

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const norm = (p: string) => p.replace(/\\/g, '/')
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/'))

function utf8Len(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

const zero = (): Tok => ({ in: 0, out: 0, cr: 0, cw: 0, n: 0 })

type UsageLike = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

function addUsage(t: Totals, model: string, u: UsageLike) {
  const k = (t[model] ??= zero())
  k.in += u.input_tokens ?? 0
  k.out += u.output_tokens ?? 0
  k.cr += u.cache_read_input_tokens ?? 0
  k.cw += u.cache_creation_input_tokens ?? 0
  k.n += 1
}

function merge(into: Totals, from: Totals) {
  for (const [m, v] of Object.entries(from)) {
    const k = (into[m] ??= zero())
    k.in += v.in
    k.out += v.out
    k.cr += v.cr
    k.cw += v.cw
    k.n += v.n
  }
}

export function fmt(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1e6) {
    const v = n / 1e3
    return (v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)) + 'k'
  }
  const v = n / 1e6
  return (v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)) + 'M'
}

function fmtDur(ms: number): string {
  const m = Math.floor(ms / 60000)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

const FAMILY = /(opus|sonnet|haiku|fable)(?:[-_](\d{1,2}))?(?:[-.](\d{1,2})(?!\d))?/i

/** Short names: Opus, Sonnet, Haiku; a version only where two share a family. */
export function labels(ids: string[]): Record<string, string> {
  const parsed = ids.map(id => {
    const m = FAMILY.exec(id)
    if (!m) return { id, fam: id.replace(/^claude-/, '').slice(0, 12), ver: '' }
    const fam = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase()
    const ver = m[2] ? (m[3] ? `${m[2]}.${m[3]}` : m[2]) : ''
    return { id, fam, ver }
  })
  const count: Record<string, number> = {}
  for (const p of parsed) count[p.fam] = (count[p.fam] ?? 0) + 1
  const out: Record<string, string> = {}
  for (const p of parsed) out[p.id] = (count[p.fam] ?? 0) > 1 && p.ver ? p.fam + p.ver : p.fam
  return out
}

const inAll = (t: Tok) => t.in + t.cr + t.cw

// ---------------------------------------------------------------------------
// Transcript scanning (incremental, by byte offset)
// ---------------------------------------------------------------------------

function eatLine(line: string, st: FileState) {
  const hasUsage = line.includes('"usage"') && line.includes('"assistant"')
  const hasSkill = line.includes('"name":"Skill"')
  if (!hasUsage && !hasSkill) return
  let d: any
  try {
    d = JSON.parse(line)
  } catch {
    return
  }
  if (d?.type !== 'assistant') return
  const m = d.message
  if (hasSkill && Array.isArray(m?.content)) {
    for (const c of m.content) {
      if (c?.type === 'tool_use' && c.name === 'Skill' && typeof c.input?.skill === 'string') {
        st.skill = c.input.skill
      }
    }
  }
  const u = m?.usage
  const model = m?.model
  if (!u || typeof model !== 'string' || model.startsWith('<')) return
  // One response is written once per content block with the same usage:
  // count each message id once, across every file.
  const id: string = m.id ?? d.requestId ?? d.uuid
  if (!id || seen.has(id)) return
  seen.add(id)
  cache!.ids.push(id)
  addUsage(st.t, model, u)
}

/** Reads what was appended to `path` since the last scan. True when it changed. */
async function scanFile($: $T, path: string): Promise<boolean> {
  const files = cache!.files
  const st = (files[path] ??= { off: 0, t: {} })
  const { size } = await $.fs.stat(path)
  if (size < st.off) throw new ShrunkError(path)
  if (size === st.off) return false
  while (st.off < size) {
    const length = Math.min(CHUNK, size - st.off)
    const text = await $.fs.read(path, { offset: st.off, length })
    let start = 0
    if (st.skip) {
      const nl = text.indexOf('\n')
      if (nl < 0) {
        st.off += length
        continue
      }
      start = nl + 1
      st.skip = false
    }
    const last = text.lastIndexOf('\n')
    if (last < start) {
      // A line longer than a chunk: no usage record is that long; skip it.
      if (st.off + length >= size) break // unfinished line at the end: wait
      st.off += length
      st.skip = true
      continue
    }
    const body = text.slice(start, last + 1)
    for (const line of body.split('\n')) if (line) eatLine(line, st)
    st.off += utf8Len(text.slice(0, last + 1))
    if (length < CHUNK) break
  }
  return true
}

class ShrunkError extends Error {
  constructor(p: string) {
    super(`transcript shrank: ${p}`)
  }
}

async function listJsonl($: $T, dir: string): Promise<string[]> {
  if (!(await $.fs.exists(dir))) return []
  const out: string[] = []
  for (const e of await $.fs.list(dir)) {
    if (e.kind === 'file' && e.name.endsWith('.jsonl')) out.push(`${dir}/${e.name}`)
  }
  return out
}

// ---------------------------------------------------------------------------
// The mod
// ---------------------------------------------------------------------------

async function loadCache($: $T) {
  if (cache) return
  const stored = (await $.store.get('cache')) as Cache | undefined
  cache = stored && stored.v === 2 ? stored : { v: 2, files: {}, ids: [] }
  seen = new Set(cache.ids)
}

async function saveCache($: $T) {
  if (!cache) return
  if (cache.ids.length > MAX_IDS) cache.ids = cache.ids.slice(-MAX_IDS)
  await $.store.set('cache', cache)
}

async function logError($: $T, err: unknown) {
  const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
  lastError = msg.split('\n')[0]!.slice(0, 120)
  const list = ((await $.store.get('errors')) as string[] | undefined) ?? []
  list.push(`${new Date(await $.clock.now()).toISOString()} ${msg}`)
  await $.store.set('errors', list.slice(-20))
}

async function ensureCtx($: $T): Promise<Ctx> {
  const info = await $.session.info()
  const main = norm(info.transcriptPath)
  if (!ctx || ctx.mainFile !== main) {
    ctx = {
      mainFile: main,
      subDir: `${main.replace(/\.jsonl$/, '')}/subagents`,
      root: dirOf(dirOf(main)),
    }
    liveSkill = null
  }
  return ctx
}

async function sessionFiles($: $T, c: Ctx) {
  const subs = await listJsonl($, c.subDir)
  return (await $.fs.exists(c.mainFile)) ? [c.mainFile, ...subs] : subs
}

async function scanAll($: $T, c: Ctx) {
  const projects = (await $.fs.list(c.root)).filter(e => e.kind === 'dir')
  for (const p of projects) {
    const dir = `${c.root}/${p.name}`
    const mains = await listJsonl($, dir)
    for (const f of mains) {
      await scanFile($, f)
      await scanSubs($, `${f.replace(/\.jsonl$/, '')}/subagents`)
    }
  }
}

async function scanSubs($: $T, dir: string) {
  for (const f of await listJsonl($, dir)) await scanFile($, f)
}

async function refresh($: $T, slow: boolean) {
  if (busy) return
  busy = true
  const t0 = await $.clock.now()
  try {
    await loadCache($)
    const c = await ensureCtx($)
    const mine = await sessionFiles($, c)
    try {
      for (const f of mine) await scanFile($, f)
      if (slow) {
        await scanAll($, c)
        await saveCache($)
        allState = 'ok'
      }
    } catch (err) {
      if (!(err instanceof ShrunkError)) throw err
      // A transcript was rewritten: rebuild everything from disk.
      cache = { v: 2, files: {}, ids: [] }
      seen = new Set()
      allState = 'scanning'
      for (const f of await sessionFiles($, c)) await scanFile($, f)
      await scanAll($, c)
      await saveCache($)
      allState = 'ok'
    }

    const chat: Totals = {}
    let fileSkill: string | null = null
    for (const f of mine) {
      const st = cache!.files[f]
      if (!st) continue
      merge(chat, st.t)
      if (f === c.mainFile && st.skill) fileSkill = st.skill
    }
    const all: Totals = {}
    let sessions = 0
    for (const [p, st] of Object.entries(cache!.files)) {
      merge(all, st.t)
      if (!p.includes('/subagents/')) sessions++
    }

    const usage = await $.session.usage()
    const agents = await $.agent.list()
    const subs = agents
      .filter(a => a.kind === 'local_agent' && ['pending', 'running', 'waiting'].includes(a.status))
      .map(a => ({ label: a.type, model: a.model ?? 'n/a' }))

    const snap: Snap = {
      turn: JSON.parse(JSON.stringify(turn)),
      liveModel,
      subs,
      chat,
      all,
      allSessions: sessions,
      allState,
      ctxPct: usage.context.percent ?? null,
      ctxTokens: usage.context.tokens ?? null,
      ctxWindow: usage.context.window ?? null,
      costUsd: usage.cost?.usd ?? null,
      costUnknownPrice: usage.cost?.hasUnknownPrice === true,
      startedAt: usage.startedAt ?? null,
      now: await $.clock.now(),
      skill: liveSkill ?? fileSkill,
      err: lastError,
    }
    await update($, snapAtom, () => snap)
    if (slow) {
      lastError = null
      // Plain-text copy of every view, for /dash status and for checking.
      const preview: Record<string, string> = {}
      for (const v of VIEWS) {
        for (const w of [110, 50]) {
          preview[`${v}@${w}`] = buildLines(snap, v, false, w)
            .map(l => l.map(x => x.t).join(''))
            .join('\n')
        }
      }
      await $.store.set('preview', preview)
    }
  } catch (err) {
    if (slow) allState = allState === 'ok' ? 'ok' : 'err'
    await logError($, err)
    await update($, snapAtom, s => (s ? { ...s, err: lastError } : s))
  } finally {
    busy = false
    const t1 = await $.clock.now()
    lastRefreshMs = t1 - t0
    if (slow) lastSlowMs = lastRefreshMs
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    await $.command.register({
      name: 'dash',
      description: 'Dashboard band: cycle views, or /dash live|chat|all|status|refresh',
    })
    const v = (await $.store.get('view')) as View | undefined
    if (v && VIEWS.includes(v)) await update($, viewAtom, () => v)
    void refresh($, true)
    $.clock.every(FAST_MS, () => void refresh($, false))
    $.clock.every(SLOW_MS, () => void refresh($, true))
    return r
  })

  on('prompt.submit', async ($, e, next) => {
    turn = {}
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) liveModel = e.model
    const r = yield* next(e)
    if (!e.agentId && r.usage) {
      addUsage(turn, r.usage.model ?? e.model, r.usage)
      void refresh($, false)
    }
    return r
  })

  on('skill.prompt', async ($, e, next) => {
    liveSkill = e.skill
    return next(e)
  })

  on('command.run', { command: 'dash' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    const cur = await read($, viewAtom)
    if (arg === 'refresh') {
      await refresh($, true)
      return { text: `Refreshed in ${lastRefreshMs} ms.` }
    }
    if (arg === 'status') {
      const s = await read($, snapAtom)
      const errs = ((await $.store.get('errors')) as string[] | undefined) ?? []
      const files = cache ? Object.keys(cache.files).length : 0
      return {
        text: [
          `view: ${cur}`,
          `last refresh: ${lastRefreshMs} ms (fast scan), all-time scan: ${lastSlowMs} ms`,
          `transcript files cached: ${files}, sessions: ${s?.allSessions ?? 0}`,
          `context: ${s?.ctxPct == null ? 'n/a (no API response yet in this session)' : `${s.ctxPct}% of ${fmt(s.ctxWindow ?? 0)}`}`,
          `cost: ${s?.costUsd == null ? 'n/a (the host keeps no cost ledger)' : `~$${s.costUsd.toFixed(2)} client-side estimate, not your bill`}`,
          `skill: ${s?.skill ?? 'none this session'}`,
          errs.length ? `recent errors:\n${errs.slice(-5).join('\n')}` : 'no errors logged',
          'preview (110 and 50 columns):',
          ...Object.entries(((await $.store.get('preview')) as Record<string, string> | undefined) ?? {}).map(
            ([k, v]) => `[${k}]\n${v}`,
          ),
        ].join('\n'),
      }
    }
    const next: View = VIEWS.includes(arg as View)
      ? (arg as View)
      : VIEWS[(VIEWS.indexOf(cur) + 1) % VIEWS.length]!
    await update($, viewAtom, () => next)
    await $.store.set('view', next)
    if (next === 'all') void refresh($, true)
    return { text: `Dashboard view: ${next.toUpperCase()}` }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const snap = await read($, snapAtom)
    const view = await read($, viewAtom)
    const width = Math.max(20, (e.props.bodyColumns ?? 100) - 1)
    const [l1, l2] = buildLines(snap, view, e.props.isWorking, width)

    const row = (segs: Seg[]) => (
      <Box flexDirection="row">
        {segs.map(s => (
          <Text color={s.c} dimColor={s.dim} bold={s.b}>
            {s.t}
          </Text>
        ))}
      </Box>
    )
    return (
      <Box flexDirection="column">
        {row(l1)}
        {row(l2)}
      </Box>
    )
  })
}

// ---------------------------------------------------------------------------
// Layout: richest variant that fits the width wins
// ---------------------------------------------------------------------------

export type Seg = { t: string; c?: Color; dim?: boolean; b?: boolean }
const len = (segs: Seg[]) => segs.reduce((n, s) => n + s.t.length, 0)
const pick = (variants: Seg[][], width: number) =>
  variants.find(v => len(v) <= width) ?? variants[variants.length - 1]!
const SEP: Seg = { t: ' │ ', dim: true }

function modelList(t: Totals, rich: boolean, max: number): Seg[] {
  const ids = Object.keys(t).sort((a, b) => inAll(t[b]!) + t[b]!.out - (inAll(t[a]!) + t[a]!.out))
  const lab = labels(ids)
  const out: Seg[] = []
  ids.slice(0, max).forEach((id, i) => {
    const v = t[id]!
    if (i) out.push(SEP)
    out.push({ t: lab[id]!, b: true })
    out.push({
      t: rich
        ? ` in ${fmt(v.in)} out ${fmt(v.out)} cache r ${fmt(v.cr)} w ${fmt(v.cw)}`
        : ` ↑${fmt(inAll(v))} ↓${fmt(v.out)}`,
    })
  })
  if (ids.length > max) out.push({ t: ` +${ids.length - max}`, dim: true })
  return out
}

export function buildLines(snap: Snap | null, view: View, working: boolean, width: number): [Seg[], Seg[]] {
  const tag: Seg = { t: { live: 'LIVE', chat: 'CHAT', all: 'ALL ' }[view] + ' ', b: true, c: 'claude' }
  if (!snap) return [[tag, { t: 'starting…', dim: true }], [{ t: 'ctx n/a', dim: true }]]

  // ---- line 1
  let v1: Seg[][]
  if (view === 'live') {
    const head: Seg[] = [tag, { t: working ? '▸ ' : '■ ', c: working ? 'success' : undefined, dim: !working }]
    const ids = Object.keys(snap.turn)
    const sum: Totals = {}
    for (const v of Object.values(snap.turn)) merge(sum, { all: v })
    const t = sum['all'] ?? zero()
    const name = ids.length
      ? Object.values(labels(ids)).join('+')
      : snap.liveModel
        ? labels([snap.liveModel])[snap.liveModel]!
        : null
    const subLab = labels(snap.subs.map(s => s.model))
    const subsRich: Seg[] = snap.subs.length
      ? [SEP, { t: 'sub ', dim: true }, { t: snap.subs.map(s => `${subLab[s.model]}·${s.label}`).join(', ') }]
      : []
    const subsShort: Seg[] = snap.subs.length ? [{ t: ` +${snap.subs.length} sub`, c: 'suggestion' }] : []
    const when: Seg = { t: working ? '' : ' (last turn)', dim: true }
    if (!name) {
      v1 = [[...head, { t: 'no request yet', dim: true }, ...subsShort]]
    } else if (!ids.length) {
      // Model known, but no response counted since the mod (re)loaded.
      v1 = [
        [...head, { t: name, b: true }, { t: ' · waiting for the next turn', dim: true }, ...subsRich],
        [...head, { t: name, b: true }, { t: ' · waiting', dim: true }, ...subsShort],
      ]
    } else {
      const rich: Seg[] = [{ t: name, b: true }, { t: ` in ${fmt(t.in)} out ${fmt(t.out)} cache r ${fmt(t.cr)} w ${fmt(t.cw)}` }, when]
      const short: Seg[] = [{ t: name, b: true }, { t: ` ↑${fmt(inAll(t))} ↓${fmt(t.out)}` }]
      v1 = [
        [...head, ...rich, ...subsRich],
        [...head, ...rich, ...subsShort],
        [...head, ...short, ...subsShort],
        [...head, ...short],
      ]
    }
  } else if (view === 'all' && snap.allState !== 'ok') {
    v1 = [[tag, { t: snap.allState === 'scanning' ? 'scanning transcripts…' : 'n/a (scan failed, see /dash status)', dim: true }]]
  } else {
    const t = view === 'chat' ? snap.chat : snap.all
    const n = Object.keys(t).length
    const extra: Seg[] = view === 'all' ? [{ t: `  (${snap.allSessions} sessions)`, dim: true }] : []
    if (!n) v1 = [[tag, { t: 'no usage recorded yet', dim: true }]]
    else {
      v1 = []
      for (let max = n; max >= 1; max--) {
        v1.push([tag, ...modelList(t, true, max), ...extra])
        v1.push([tag, ...modelList(t, false, max), ...extra])
        v1.push([tag, ...modelList(t, false, max)])
      }
    }
  }

  // ---- line 2: gauges
  const pct = snap.ctxPct
  const color: Color | undefined = pct == null ? undefined : pct >= 90 ? 'error' : pct >= 70 ? 'warning' : undefined
  const bar = (cells: number) => {
    const full = pct == null ? 0 : Math.round((Math.min(100, pct) / 100) * cells)
    return '▓'.repeat(full) + '░'.repeat(cells - full)
  }
  const ctxSeg = (cells: number): Seg[] =>
    pct == null
      ? [{ t: 'ctx n/a', dim: true }]
      : [{ t: 'ctx ', dim: true }, { t: `${bar(cells)} ${Math.round(pct)}%`, c: color, b: color !== undefined }]
  const cost: Seg[] =
    snap.costUsd == null
      ? [SEP, { t: 'cost n/a', dim: true }]
      : [SEP, { t: `≈$${snap.costUsd.toFixed(2)}${snap.costUnknownPrice ? '?' : ''}` }]
  const dur: Seg[] = snap.startedAt == null ? [SEP, { t: 'n/a', dim: true }] : [SEP, { t: fmtDur(snap.now - snap.startedAt) }]
  const sk = snap.skill
  const skillFull: Seg[] = sk ? [SEP, { t: 'skill: ', dim: true }, { t: sk, c: 'suggestion' }] : []
  const skillShort: Seg[] = sk ? [SEP, { t: `⚑${sk}`, c: 'suggestion' }] : []
  const flag: Seg[] = sk ? [{ t: ' ⚑', c: 'suggestion' }] : []
  const err: Seg[] = snap.err ? [{ t: ' dash:err', c: 'error' }] : []
  const v2: Seg[][] = [
    [...ctxSeg(10), ...cost, ...dur, ...skillFull, ...err],
    [...ctxSeg(10), ...cost, ...dur, ...skillShort, ...err],
    [...ctxSeg(10), ...cost, ...dur, ...flag, ...err],
    [...ctxSeg(6), ...cost, ...dur, ...flag, ...err],
    [...ctxSeg(6), ...cost, ...flag, ...err],
    [...ctxSeg(5), ...flag, ...err],
    [...ctxSeg(0), ...err],
  ]
  return [pick(v1, width), pick(v2, width)]
}
