/** Token counts for one model, as the API reports them. */
export type Tok = { in: number; out: number; cr: number; cw: number; n: number }

/** Model id -> counts. */
export type Totals = Record<string, Tok>

export type View = 'live' | 'chat' | 'all'

export type Snap = {
  /** Main-loop responses of the current turn. */
  turn: Totals
  /** Model of the request in flight or last answered, or null before any. */
  liveModel: string | null
  /** Subagents running now: label and model. */
  subs: { label: string; model: string }[]
  /** This session, main loop and every subagent, from its transcript files. */
  chat: Totals
  /** Every transcript on this machine (cached, incremental). */
  all: Totals
  allSessions: number
  allState: 'scanning' | 'ok' | 'err'
  /** Context fill in percent, or null when the engine has none yet. */
  ctxPct: number | null
  ctxTokens: number | null
  ctxWindow: number | null
  /** Client-side cost estimate in USD, or null when the host keeps none. */
  costUsd: number | null
  costUnknownPrice: boolean
  startedAt: number | null
  now: number
  /** Last skill triggered in this session. */
  skill: string | null
  /** Short error text when the last refresh failed. */
  err: string | null
}

declare module 'claude-code' {
  interface PluginState {
    dash: { snap: Shaped<Snap | null>; view: View }
  }
}
