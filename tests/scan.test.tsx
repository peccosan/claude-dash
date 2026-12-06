import { expect, test } from 'claude-code/testing'


// One response written twice (once per content block), one Skill call,
// and a subagent file on another model.
const rec = (id: string, model: string, i: number, o: number, cr: number, cw: number, extra = '') =>
  JSON.stringify({
    type: 'assistant',
    message: {
      id,
      model,
      content: extra ? [{ type: 'tool_use', name: 'Skill', input: { skill: extra } }] : [{ type: 'text', text: 'x' }],
      usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw },
    },
  }) + '\n'

const MAIN =
  JSON.stringify({ type: 'user', message: { content: 'hi' } }) + '\n' +
  rec('m1', 'claude-opus-5-5', 2, 100, 1000, 50) +
  rec('m1', 'claude-opus-5-5', 2, 100, 1000, 50, 'fun-isometric') +
  rec('<x>', '<synthetic>', 9, 9, 9, 9) +
  rec('m2', 'claude-opus-5-5', 3, 200, 2000, 0)
const SUB = rec('s1', 'claude-haiku-5-5', 5, 40, 300, 7)
const OTHER = rec('o1', 'claude-sonnet-5', 1, 1, 1, 1)

const FILES: Record<string, string> = {
  'C:/h/.claude/projects/proj/sess.jsonl': MAIN,
  'C:/h/.claude/projects/proj/sess/subagents/agent-a.jsonl': SUB,
  'C:/h/.claude/projects/proj/old.jsonl': OTHER,
}
const DIRS: Record<string, { name: string; kind: 'file' | 'dir' }[]> = {
  'C:/h/.claude/projects': [{ name: 'proj', kind: 'dir' }],
  'C:/h/.claude/projects/proj': [
    { name: 'sess.jsonl', kind: 'file' },
    { name: 'old.jsonl', kind: 'file' },
    { name: 'sess', kind: 'dir' },
  ],
  'C:/h/.claude/projects/proj/sess/subagents': [{ name: 'agent-a.jsonl', kind: 'file' }],
}

// The engine hands hooks resolved Windows paths: compare with forward slashes.
const k = (p: string) => p.split(String.fromCharCode(92)).join('/')

test('counts each response once, includes subagents, finds the skill', async ($, on) => {
  const store: Record<string, unknown> = {}
  on('session.info', () => ({ value: { transcriptPath: String.raw`C:\h\.claude\projects\proj\sess.jsonl`, sessionId: 'sess' } as any }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000, tokens: 150000, percent: 75 }, rateLimits: [], version: 't', cost: { usd: 1.5 } } as any }))
  on('agent.list', () => ({ value: [] }))
  on('clock.now', () => ({ value: 60000 }))
  on('fs.exists', (_, e) => ({ value: k(e.path) in FILES || k(e.path) in DIRS }))
  on('fs.list', (_, e) => ({ value: (DIRS[k(e.path)] ?? []) as any }))
  on('fs.stat', (_, e) => ({ value: { size: FILES[k(e.path)]!.length, kind: 'file', mtimeMs: 0 } as any }))
  on('fs.read', (_, e) => ({ value: FILES[k(e.path)]!.slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? 1e9)) }))
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  await $.command.run({ command: 'dash', args: 'refresh', origin: 'user', presentation: 'inline' } as any)
  const preview = store['preview'] as Record<string, string>

  expect(preview['chat@110']).toContain('Opus in 5 out 300 cache r 3k w 50')
  expect(preview['chat@110']).toContain('Haiku in 5 out 40 cache r 300 w 7')
  expect(preview['chat@110']).not.toContain('Sonnet')
  expect(preview['all@110']).toContain('Sonnet ↑3 ↓1')
  expect(preview['all@110']).toContain('(2 sessions)')
  expect(preview['chat@110']).toContain('skill: fun-isometric')
  expect(preview['chat@110']).toContain('75%')
  expect(preview['chat@110']).toContain('≈$1.50')

  // Nothing new on disk: a second scan adds nothing.
  await $.command.run({ command: 'dash', args: 'refresh', origin: 'user', presentation: 'inline' } as any)
  expect((store['preview'] as Record<string, string>)['chat@110']).toBe(preview['chat@110'])
})
