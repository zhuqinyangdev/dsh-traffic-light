import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

/* The desktop card and the "bring the app to front" helper are PowerShell + WPF scripts.
   Everything else (state aggregation, HTTP routes, the in-app overlay) is platform neutral,
   so a macOS/Linux host simply runs without the desktop window. */
const IS_WINDOWS = process.platform === 'win32'

const STATE = Object.freeze({
  RUNNING: 'running',
  WAITING: 'waiting',
  ERROR: 'error',
  /* the Turn ended but not cleanly: truncated output, hit a limit, was blocked.
     It is a result, not a failure — loud enough to notice, not the same as red. */
  ANOMALY: 'anomaly',
  DONE: 'done',
  IDLE: 'idle',
})

/* Tools that block on a human answer; used as a fallback when the
   `user-questions/request` event arrives without an agent reference. */
const QUESTION_TOOLS = new Set(['ask_user_question', 'askuserquestion', 'user_question'])

/* `exit_plan_mode` blocks on a plan review: the tool call stays open until the user
   approves or keeps planning, so it is "waiting for a human" from start to result. */
const PLAN_TOOLS = new Set(['exit_plan_mode'])

/** First markdown heading of a plan, used as the waiting reason. */
const planTitleOf = (raw) => {
  let args = raw
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return null
    }
  }
  const plan = typeof args?.plan === 'string' ? args.plan : ''
  const match = /^#\s+(.+)$/m.exec(plan)
  return match ? match[1].trim().slice(0, 60) : null
}

/* A `tool/result` carries the identity of its call inside the recorded message
   (`message.toolCallId`) — the top-level `callId` is absent. Reading only `data.callId` is why
   a question lamp stayed red until the model produced its next message: the result that proves
   the answer had arrived never matched the tool call that opened the lamp. */
const toolResultCallId = (data) => {
  const raw = data?.message?.toolCallId ?? data?.callId ?? null
  return raw == null ? null : String(raw)
}

/* The timed `ask_user_question` variant answers with `{pending: true}` while its card is still
   on screen — such a result says "nobody answered yet", so it must not clear the lamp. */
const isPendingToolResult = (data) => {
  if (data?.error?.code === 'TOOL_OUTCOME_UNKNOWN') return true
  const content = data?.message?.content
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (parsed && typeof parsed === 'object' && parsed.pending === true) return true
    } catch {
      /* not JSON: an ordinary tool result */
    }
  }
  return false
}

/* A confined tool reports a sandbox refusal as a marker line inside its result text —
   `[sandbox: file access denied under <mode> mode]`, optionally followed by
   `[sandbox: escalation available — retry this exact …; the approval prompt asks the user]`.
   That marker is the earliest proof that the session is stuck on a permission decision the
   user has to answer, and unlike `approval/request` it survives a dismissed card and a
   finished Turn. */
const SANDBOX_MARKER =
  /(?:^|\n)[ \t]*\[sandbox: (?:file access denied|escalation available|the sandbox runner itself failed)[^\]\n]*\]/i

/* Only the tail of a result is scanned: the sandbox appends its marker to the end, while
   prose that merely quotes the marker (docs, source reads) keeps it inline in backticks. */
const MARKER_TAIL = 1500

const toolResultText = (data) => {
  const content = data?.message?.content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += `\n${block.text}`
  }
  return text
}

const isPermissionResult = (data) => {
  const code = String(data?.error?.code ?? '')
  if (/SANDBOX_DENIED|PERMISSION_DENIED|ACCESS_DENIED/.test(code)) return true
  const text = toolResultText(data)
  if (!text) return false
  return SANDBOX_MARKER.test(text.length > MARKER_TAIL ? text.slice(-MARKER_TAIL) : text)
}

const DEFAULTS = Object.freeze({
  maxLights: 6,
  /* How many rows the overlay's "recently used" list shows. 0 hides the list entirely. */
  recentCount: 5,
  titleTtlMs: 60_000,
  endpoint: '/api/traffic-light/state',
  reconcileMs: 10_000,
  staleIdleMs: 12 * 60 * 60_000,
  maxEntries: 60,
  /* A Turn that ends within this window after you answered one of its questions (or a plan
     review) is not painted green: it is the "ask, then wrap up" tail of the very Turn that only
     asked, and the green flash that follows a click reads as noise. 0 disables the rule. */
  answerQuietMs: 20_000,
  sortOrder: 'asc',
  desktopWindow: Object.freeze({
    enabled: true,
    refreshMs: 1000,
    opacity: 1,
    width: 300,
    /* 0 = the card grows with its rows; a positive value caps the height and scrolls rows.
       The card remembers the value picked from its right-click menu afterwards. */
    maxHeight: 0,
    focusApp: true,
    /* Screen-edge glow: breathes green when something just finished, red while a session
       waits on the user, and goes quiet a few blinks after the mouse or keyboard is touched.
       edgeFlashes is counted in blinks, not seconds: you always see whole pulses and never a
       pulse cut in half. The card and the tray menu let the user change it without editing
       this file, and one blink is always shown even if the mouse is already moving — an alert
       that lands mid-motion still gets seen. */
    edgeGlow: true,
    edgeThickness: 140,
    edgeFlashes: 2,
    /* Windows notification-area lamp: shows the same colours as the card, survives closing
       the card, and has its own menu to bring the card back. */
    tray: true,
  }),
})

const nowMs = () => Date.now()

const shortId = (id) => String(id ?? '').replace(/^session-/, '').slice(0, 4)

function workspaceName(cwd) {
  if (!cwd) return ''
  const parts = String(cwd).replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

function clip(value, max) {
  const chars = Array.from(String(value ?? ''))
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

function endedLabel(kind) {
  switch (kind) {
    case 'completed': return null
    case 'aborted':
    case 'interrupted': return '已停止'
    case 'max-tokens': return '达到长度上限'
    case 'forked': return '已分叉'
    case 'blocked': return '被拦截'
    case 'error': return null
    case 'stopped': return '已停止'
    default: return kind ? String(kind) : null
  }
}

function errorText(error) {  if (!error) return 'error'
  if (typeof error === 'string') return clip(error, 80)
  const message = error.message ?? error.code ?? error.reason
  return clip(typeof message === 'string' && message ? message : String(error), 80)
}

class ReadStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'read-state.json')
    this.sessions = new Map()
    this.timer = null
    this.load()
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      for (const [id, at] of Object.entries(raw?.sessions ?? {})) {
        if (typeof at === 'number') this.sessions.set(id, at)
      }
    } catch {
      /* first run: no state yet */
    }
  }

  readAt(id) {
    return this.sessions.get(id) ?? 0
  }

  mark(id, at = nowMs()) {
    this.sessions.set(id, at)
    this.schedule()
  }

  markAll(ids, at = nowMs()) {
    for (const id of ids) this.sessions.set(id, at)
    this.schedule()
  }

  /* Forgets one mark so the lamp for that Session counts as unread again; used by the debug
     route that exercises the "viewing a Session is reading it" path. */
  forget(id) {
    if (this.sessions.delete(id)) this.schedule()
  }

  schedule() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      try {
        mkdirSync(this.dir, { recursive: true })
        writeFileSync(this.file, JSON.stringify({ version: 1, sessions: Object.fromEntries(this.sessions) }))
      } catch {
        /* best effort: read state is a convenience, not a truth source */
      }
    }, 250)
  }

  dispose() {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }
}

function dataDir() {
  const base = process.env.DSH_PROFILE_DIR || process.env.DSH_HOME
  return base ? join(base, '.traffic-light') : join(tmpdir(), 'dsh-traffic-light')
}

/* Preferences live next to the card's own saved geometry (%LOCALAPPDATA%\dsh-traffic-light),
   not in the temp fallback the read-state uses: a temporary folder gets cleaned up, and
   "I turned the glow off" has to survive that. */
function prefDir() {
  const local = process.env.LOCALAPPDATA
  return local ? join(local, 'dsh-traffic-light') : dataDir()
}

/* Preferences the user flips from the UI (panel footer, card menu, tray menu). The bundle
   config is the default; this file remembers the last click so a switch stays off across
   reloads, restarts and supervisor respawns. */
class PrefStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'prefs.json')
    this.values = {}
    this.timer = null
    this.load()
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      if (raw && typeof raw === 'object') this.values = { ...raw }
    } catch {
      /* first run: no preferences yet */
    }
  }

  get(key, fallback) {
    const value = this.values[key]
    return value === undefined ? fallback : value
  }

  set(key, value) {
    this.values[key] = value
    this.schedule()
  }

  schedule() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      try {
        mkdirSync(this.dir, { recursive: true })
        writeFileSync(this.file, JSON.stringify({ version: 1, ...this.values }))
      } catch {
        /* best effort: losing a toggle is better than breaking the host */
      }
    }, 250)
  }

  dispose() {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }
}

export const inject = ['webServer']

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  /* Both counts come from a hand-edited config file, so accept "5" as well as 5, and let a
     typo fall back to the default instead of blanking the panel. 0 is meaningful for
     recentCount: it hides the "recently used" section entirely. */
  const countOf = (value, fallback, min) => {
    if (value == null) return fallback
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(50, Math.max(min, Math.trunc(parsed)))
  }
  config.recentCount = countOf(config.recentCount, DEFAULTS.recentCount, 0)
  config.maxLights = countOf(config.maxLights, DEFAULTS.maxLights, 1)
  /* Milliseconds: same forgiving parse, but the ceiling is minutes, not 50. */
  const millisOf = (value, fallback, max) => {
    if (value == null) return fallback
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(0, Math.trunc(parsed)))
  }
  config.answerQuietMs = millisOf(config.answerQuietMs, DEFAULTS.answerQuietMs, 300_000)
  const windowConfig = { ...DEFAULTS.desktopWindow, ...((rawConfig ?? {}).desktopWindow ?? {}) }
  const lights = new Map()
  const titles = new Map()
  const titleInflight = new Set()
  const questionCalls = new Map()
  const planCalls = new Map()
  const idleTimers = new Map()
  const focusRequests = []
const clientReports = []
  /* Last few raw event/request shapes (key names only, never values) so an undocumented
     event schema can be inspected from /state without a debugger attached. */
  const probe = []
  const recordProbe = (kind, payload) => {
    let sample = ''
    try {
      sample = JSON.stringify(payload) ?? ''
    } catch {
      sample = '[unserializable]'
    }
    probe.push({ at: nowMs(), kind, sample: sample.slice(0, 600) })
    /* rolling window: keep the newest entries, drop the oldest (a frozen buffer hid the
       latest question entirely while debugging) */
    while (probe.length > 60) probe.shift()
  }
  /* Synthetic rows injected by POST /debug/anomaly, so the orange "anomaly" lamp can be
     inspected on the real card without waiting for a turn that actually gets truncated.
     Each row removes itself after `seconds`; nothing else in the plugin reads this list. */
  const debugLights = []
  const readStore = new ReadStore(dataDir())
  const prefs = new PrefStore(prefDir())
  /* The screen-edge glow is on by default; the config can forbid it outright, and the user
     can switch it off from the UI. Both must agree before a process is spawned. */
  const edgeAllowed = () => windowConfig.edgeGlow !== false && prefs.get('edgeGlow', true) !== false
  /* How many more blinks the glow shows after the first mouse/keyboard input. The menus in the
     card and in the tray write the same preference; the config value is only the fallback. */
  const edgeFlashes = () => {
    const clamp = (value) => Math.min(10, Math.max(1, Math.trunc(value)))
    const fallback = Number(windowConfig.edgeFlashes)
    const fallbackOk = Number.isFinite(fallback) ? clamp(fallback) : DEFAULTS.desktopWindow.edgeFlashes
    const chosen = Number(prefs.get('edgeFlashes', fallbackOk))
    if (!Number.isFinite(chosen)) return fallbackOk
    return clamp(chosen)
  }
  const startedAt = nowMs()
  const companion = {
    handle: null,
    launched: false,
    attempts: 0,
    lastLaunchAt: 0,
    startedAt: 0,
    closingUntil: 0,
    /* When the user closed the card on purpose. The supervisor below skips relaunching for a
       while after that, so "hide the window" stays honoured. */
    closedAt: 0,
    /* Last time someone asked to see the card; the card polls this to know it must redraw
       itself even though its process never exited. */
    reveal: 0,
    lastExit: null,
    lastOutput: null,
    error: null,
  }

  /* Windows notification-area lamp. Independent of `companion`, so closing the card leaves the
     tray icon alive and the user keeps a status surface. */
  const tray = {
    handle: null,
    launched: false,
    attempts: 0,
    lastLaunchAt: 0,
    startedAt: 0,
    closedAt: 0,
    lastExit: null,
    error: null,
  }
  /* Screen-edge alert: four click-through gradient strips that breathe green on a fresh
     completion and red while a session waits on the user. A separate process, for the same
     reason as the tray lamp — and because it must never intercept a click. */
  const edge = {
    handle: null,
    launched: false,
    attempts: 0,
    lastLaunchAt: 0,
    startedAt: 0,
    closedAt: 0,
    lastExit: null,
    error: null,
    /* Set when the glow is being restarted on purpose, so the exit is not treated as a crash. */
    relaunch: false,
  }
  const focusLog = []

  const logFocus = (stage, message = null) => {
    focusLog.push({ at: nowMs(), stage, message })
    while (focusLog.length > 8) focusLog.shift()
  }

  ctx.effect(() => () => readStore.dispose())

  const lightFor = (sessionId) => {
    const id = String(sessionId ?? '')
    if (!id) return undefined
    let light = lights.get(id)
    if (!light) {
      const at = nowMs()
      light = {
        sessionId: id,
        title: '',
        cwd: '',
        origin: undefined,
        parentSessionId: undefined,
        blank: false,
        state: STATE.IDLE,
        stateSince: at,
        running: false,
        turn: null,
        step: null,
        tool: null,
        toolSince: null,
        waiting: null,
        /* A tool refused by the sandbox / permission policy. Cleared by the user clicking the
           lamp (that *is* the acknowledgement) or by the session getting past the denial. */
        permission: null,
        error: null,
        warning: null,
        startedAt: null,
        startedAtExact: false,
        completedAt: null,
        lastActivityAt: at,
        /* When the plugin first saw this session. Used as the recency floor for the
           "recently used" list: sessions that never emit an activity event (idle ones
           restored from disk) would otherwise sort at the very bottom forever. */
        discoveredAt: at,
        /* True once a live session/event reached this light; boot-time reconcile can then
           trust the historical timestamps over the discovery stamp. */
        sawEvent: false,
        /* True once this light's own log has been read at least once, i.e. its recency and
           running state are historical facts rather than guesses. */
        scanned: false,
        endedReason: null,
        /* When a human settled a question or a plan review, and in which Turn. A Turn that
           ends soon afterwards is that same asking Turn finishing, not fresh work. */
        answeredAt: null,
        answeredTurn: null,
        /* Tool calls seen after that answer: a Turn that ran tools after your answer did real
           work even when it ends quickly, so it keeps its green completion. */
        workAfterAnswer: 0,
      }
      lights.set(id, light)
    }
    return light
  }

  const setState = (light, state) => {
    if (!light || light.state === state) return
    light.state = state
    light.stateSince = nowMs()
  }

  /* Reading a failure is acknowledging it. The read marker alone only greys out DONE
     and ANOMALY lights, so an ERROR light used to stay red forever — clicking the row
     looked like a no-op and the session never left the list. The light is demoted to
     IDLE (not DONE) so a later failure can raise a fresh red lamp from a clean state.
     A permission refusal is acknowledged by the same click: it is a "come and look at
     this session" lamp, not a state the plugin can resolve on its own. */
  const acknowledge = (light) => {
    if (!light) return
    if (light.permission) light.permission = null
    if (light.running || light.waiting) return
    if (light.state === STATE.ERROR) setState(light, STATE.IDLE)
  }

  const refreshTitle = (light) => {
    if (!light) return
    const cached = titles.get(light.sessionId)
    if (cached && nowMs() - cached.at < config.titleTtlMs) {
      light.title = cached.title
      return
    }
    if (titleInflight.has(light.sessionId)) return
    const query = ctx.get('sessionQuery')
    if (typeof query?.readTitle !== 'function') return
    titleInflight.add(light.sessionId)
    Promise.resolve(query.readTitle(light.sessionId))
      .then((snapshot) => {
        const title = typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
        if (!title) return
        titles.set(light.sessionId, { title, at: nowMs() })
        const current = lights.get(light.sessionId)
        if (current) current.title = title
      })
      .catch(() => {})
      .finally(() => titleInflight.delete(light.sessionId))
  }

  const colorOf = (light, unread) => {
    /* A refusal the user has not looked at yet is as blocking as a pending question: it is
       the one thing standing between the session and its next step. */
    if (light.waiting || light.permission) return 'red-blink'
    if (light.state === STATE.ERROR) return 'red'
    if (light.state === STATE.ANOMALY) return unread ? 'orange' : 'grey'
    if (light.state === STATE.RUNNING) return 'yellow'
    if (light.state === STATE.DONE) return unread ? 'green' : 'grey'
    return 'grey'
  }

  /* ---------------------------------------------------------------- events */

  ctx.on('api-session/added', (summary) => {
    if (!summary?.sessionId) return
    const light = lightFor(summary.sessionId)
    if (summary.cwd) light.cwd = summary.cwd
    light.origin = summary.origin ?? light.origin
    light.parentSessionId = summary.parentSessionId ?? light.parentSessionId
    light.blank = Boolean(summary.blank)
    light.running = Boolean(summary.running)
    if (typeof summary.updatedAt === 'number') light.lastActivityAt = Math.max(light.lastActivityAt, summary.updatedAt)
    const projected = summary.projections?.values?.title
    if (typeof projected === 'string' && projected.trim()) {
      light.title = projected.trim()
      titles.set(light.sessionId, { title: light.title, at: nowMs() })
    } else {
      refreshTitle(light)
    }
    if (light.running && (light.state === STATE.IDLE || light.state === STATE.DONE)) {
      if (light.completedAt != null || light.startedAt == null) {
        light.startedAt = nowMs()
        light.startedAtExact = false
      }
      light.completedAt = null
      if (!light.waiting) setState(light, STATE.RUNNING)
    }
  })

  ctx.on('api-session/status', (sessionId, running) => {
    if (!sessionId) return
    const light = lightFor(sessionId)
    light.running = Boolean(running)
    light.lastActivityAt = nowMs()
    if (running) {
      light.error = null
      light.tool = null
      light.toolSince = null
      /* A new Turn that we did not see start (plugin loaded late, or the event bridge dropped
         it) begins a fresh clock only when the previous Turn is known to have ended. */
      if (light.completedAt != null || light.startedAt == null) {
        light.startedAt = nowMs()
        light.startedAtExact = false
      }
      light.completedAt = null
      if (!light.waiting) setState(light, STATE.RUNNING)
      refreshTitle(light)
      return
    }
    if (light.state === STATE.RUNNING || light.state === STATE.WAITING || light.waiting) {
      /* A stop from the UI does not always end the Turn with a `turn/end` event, so the
         running flag dropping is the reliable "it stopped" signal. A dismissed question
         also leaves no `tool/result`, hence the waiting flag is dropped here too.
         A question the app still shows (`projected`) outranks this: the turn can look
         stopped while the answer is pending, and that lamp must stay red. */
      if (light.waiting?.projected) {
        light.completedAt = nowMs()
        return
      }
      clearWaiting(light, 'status-false')
      light.completedAt = nowMs()
      if (!light.endedReason) light.endedReason = endedLabel('stopped')
      setState(light, light.error ? STATE.ERROR : STATE.IDLE)
    }
  })

  ctx.on('agent/status', (payload) => {
    const id = payload?.agent?.id
    if (!id) return
    const light = lights.get(String(id))
    if (!light) return
    const status = payload?.status
    if (status === 'running') {
      light.running = true
      if (!light.waiting && light.state !== STATE.RUNNING) {
        light.error = null
        setState(light, STATE.RUNNING)
      }
      return
    }
    if (status !== 'idle') return
    light.running = false
    if (light.state !== STATE.RUNNING || light.waiting) return
    /* `agent/status` can flip to idle between steps, so wait for a quiet gap before
       declaring the Turn stopped - a follow-up event cancels this. */
    const stamp = light.lastActivityAt
    const key = String(id)
    const pending = idleTimers.get(key)
    if (pending) clearTimeout(pending)
    idleTimers.set(
      key,
      setTimeout(() => {
        idleTimers.delete(key)
        if (light.state !== STATE.RUNNING || light.waiting) return
        if (light.lastActivityAt > stamp) return
        light.completedAt = nowMs()
        if (!light.endedReason) light.endedReason = endedLabel('stopped')
        light.tool = null
        light.toolSince = null
        setState(light, light.error ? STATE.ERROR : STATE.IDLE)
      }, 1500),
    )
  })

  ctx.on('api-session/removed', (sessionId) => {
    if (!sessionId) return
    lights.delete(String(sessionId))
  })

  ctx.on('api-session/error', (sessionId, message) => {
    if (!sessionId) return
    const light = lightFor(sessionId)
    light.error = clip(message || 'error', 80)
    setState(light, STATE.ERROR)
  })

  ctx.on('api-session/activity', (sessionId, updatedAt) => {
    if (!sessionId) return
    const light = lightFor(sessionId)
    if (typeof updatedAt === 'number') light.lastActivityAt = Math.max(light.lastActivityAt, updatedAt)
  })

  ctx.on('session/event', (session, event) => {
    const id = session?.id ?? session?.header?.id
    if (!id || !event) return
    const light = lightFor(id)
    const data = event.data ?? {}
    /* Titles are durable log-only state: a forked/seeded session starts with the source
       title and only owns its own one after this event lands. Without this the card kept
       the pre-fork name until the 60s TTL happened to expire. */
    if (event.type === 'session/title') {
      const next = typeof data?.title === 'string' ? data.title.trim() : ''
      recordProbe('title-event', { id: String(id).slice(-8), title: next || null })
      if (next) {
        titles.set(String(id), { title: next, at: nowMs() })
        light.title = next
      }
      return
    }
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      recordProbe(event.type, {
        keys: Object.keys(data),
        callId: data.callId ?? null,
        resolved: toolResultCallId(data),
        pending: event.type === 'tool/result' ? isPendingToolResult(data) : null,
        name: data.name ?? null,
        toolName: data.toolName ?? null,
      })
    } else if (event.type === 'user/message') {
      recordProbe('user/message', { keys: Object.keys(data), source: data.source ?? null })
      /* An approval answer shows up as a user message before the retried call returns.
         The permission question has been answered at that point, so the red "you have to
         grant this" lamp is stale: drop it now instead of waiting for the Turn to end. */
      if (data?.source?.kind === 'user-approval' && light.permission) {
        light.permission = null
        recordProbe('permission-clear', { id: String(id).slice(-8), why: 'approval-answered' })
        if (light.state === STATE.WAITING) setState(light, light.running ? STATE.RUNNING : STATE.IDLE)
      }
    }
    light.lastActivityAt = nowMs()
    light.sawEvent = true
    if (!light.cwd && session?.header?.cwd) light.cwd = session.header.cwd
    if (!light.parentSessionId && session?.header?.parentSession) light.parentSessionId = session.header.parentSession

    /* A dismissed question emits no `tool/result`, so the fallback waiting state would
       stick forever. A model reply or any *other* tool call proves the question is gone.
       The same holds for a plan review: once the model speaks again or moves on to another
       tool, the plan has been answered (or the session stopped waiting on it). */
    if (light.waiting?.kind === 'question' && light.waiting.tool && !light.waiting.projected) {
      const isQuestionCall =
        event.type === 'tool/call' && QUESTION_TOOLS.has(String(data.name ?? '').toLowerCase())
      if (event.type === 'assistant/message' || (event.type === 'tool/call' && !isQuestionCall)) {
        clearWaiting(light, 'activity')
        if (light.state === STATE.WAITING) setState(light, light.running ? STATE.RUNNING : STATE.IDLE)
      }
    }
    if (light.waiting?.kind === 'plan') {
      const isPlanCall = event.type === 'tool/call' && PLAN_TOOLS.has(String(data.name ?? '').toLowerCase())
      if (event.type === 'assistant/message' || (event.type === 'tool/call' && !isPlanCall)) {
        clearWaiting(light, 'activity')
        if (light.state === STATE.WAITING) setState(light, light.running ? STATE.RUNNING : STATE.IDLE)
      }
    }

    /* The definitive "the human acted on the card" signal: an answer is admitted as a
       `user/message` whose source names the question call. It lands the moment the answer is
       clicked, without waiting for the model's next message — which is what made the lamp look
       stuck on red for tens of seconds. */
    if (event.type === 'user/message' && light.waiting && !light.waiting.projected) {
      const source = data.source ?? {}
      if (source.kind === 'user-question-reply') {
        if (source.callId != null) questionCalls.delete(String(source.callId))
        clearWaiting(light, 'answered')
        if (light.state === STATE.WAITING) setState(light, light.running ? STATE.RUNNING : STATE.IDLE)
      }
    }

    switch (event.type) {
      case 'turn/start':
        /* a fresh Turn means whatever was pending belongs to a finished Turn — unless the
           projection still shows the question open (it would be re-added a tick later anyway) */
        if (!light.waiting?.projected) clearWaiting(light, 'turn-start')
        light.running = true
        light.turn = data.turn ?? light.turn
        light.step = null
        light.tool = null
        light.toolSince = null
        light.error = null
        light.warning = null
        light.endedReason = null
        light.answeredAt = null
        light.answeredTurn = null
        light.workAfterAnswer = 0
        /* A new Turn means whatever permission refusal the user was looking at has been
           dealt with (a fresh message cannot start while the session is blocked on one). */
        light.permission = null
        /* The app clocks a running Turn from `turn.start.time`, so the light has to do the
           same: every Turn resets the clock, otherwise "已跑" drifts into session age. */
        light.startedAt = typeof event.time === 'number' ? event.time : nowMs()
        light.startedAtExact = typeof event.time === 'number'
        light.completedAt = null
        setState(light, STATE.RUNNING)
        refreshTitle(light)
        break
      case 'tool/call':
        light.running = true
        if (light.answeredAt != null) light.workAfterAnswer += 1
        light.tool = data.name ?? null
        light.toolSince = nowMs()
        /* `user-questions/request` sometimes arrives without an `agent`, so the waiting
           lamp has to be derived from the tool call as well. */
        if (QUESTION_TOOLS.has(String(data.name ?? '').toLowerCase()) && data.callId) {
          questionCalls.set(String(data.callId), id)
          waitingOn(light, {
            kind: 'question',
            since: typeof event.time === 'number' ? event.time : nowMs(),
            tool: data.name ?? null,
            reason: null,
            /* The seq of the ask itself. The only thing that can end this wait is a
               `tool/result` written after it, which the reconcile pass can verify from the
               session log even if this process missed the live event. */
            waitSeq: typeof event.seq === 'number' ? event.seq : null,
          })
        }
        /* `exit_plan_mode` does not emit a question event we can see, but its tool call
           stays open until the user answers the plan review — so the call itself is the
           waiting signal. The plan's first heading makes the row self-explanatory. */
        if (PLAN_TOOLS.has(String(data.name ?? '').toLowerCase()) && data.callId) {
          planCalls.set(String(data.callId), id)
          waitingOn(light, {
            kind: 'plan',
            since: typeof event.time === 'number' ? event.time : nowMs(),
            tool: data.name ?? null,
            reason: planTitleOf(data.arguments),
            turn: data.turn ?? null,
            step: data.step ?? null,
            waitSeq: typeof event.seq === 'number' ? event.seq : null,
          })
        }
        light.step = data.step ?? light.step
        light.turn = data.turn ?? light.turn
        light.error = null
        light.completedAt = null
        if (light.startedAt == null) {
          light.startedAt = nowMs()
          light.startedAtExact = false
        }
        if (!light.waiting) setState(light, STATE.RUNNING)
        break
      case 'assistant/message':
        if (light.startedAt == null) {
          light.startedAt = nowMs()
          light.startedAtExact = false
        }
        light.completedAt = null
        if (!light.waiting) setState(light, STATE.RUNNING)
        break
      case 'tool/result': {
        const refusedTool = light.tool ?? null
        /* The denial marker is the earliest proof that a human has to answer a permission
           question for this session: `approval/request` only fires if the model takes the
           sanctioned retry, and it vanishes the moment that card is dismissed. */
        if (isPermissionResult(data)) {
          light.permission = {
            since: typeof event.time === 'number' ? event.time : nowMs(),
            tool: refusedTool,
          }
          recordProbe('permission-denied', {
            id: String(id).slice(-8),
            tool: refusedTool,
            code: data?.error?.code ?? null,
          })
        } else if (light.permission && light.permission.tool != null && light.permission.tool === refusedTool) {
          /* The approved retry returns as an ordinary result for the same tool. */
          light.permission = null
          recordProbe('permission-clear', {
            id: String(id).slice(-8),
            why: 'retry-ok',
            tool: refusedTool,
          })
        } /* A result for some *other* tool does NOT clear the refusal: the model routinely
             answers a denial by trying yet another blocked route, and the sandbox reports that
             failure as ordinary result text without an `error`, so "this one worked" is not
             knowable from a different call. The lamp clears when the approval is answered, the
             refused tool is retried successfully, the Turn ends, or the user acknowledges it.
             trying yet another blocked route, and the sandbox reports that failure as ordinary
             result text without an `error`, so "this one worked" is not knowable here. The lamp
             stays red until the Turn ends, the user acknowledges it, or an approval request
             replaces it — which is the truth: this Turn had to have a permission question. */
        light.tool = null
        light.toolSince = null
        const callId = toolResultCallId(data)
        const pending = isPendingToolResult(data)
        if (callId && questionCalls.get(callId) === id && !pending) {
          questionCalls.delete(callId)
          /* A `pending` result for the timed variant arrives *before* the user answered, so
             only a settled one closes the lamp. */
          if (light.waiting?.kind === 'question' && light.waiting.tool && !light.waiting.projected) {
            waitingOff(light)
          }
        }
        if (callId && planCalls.get(callId) === id) {
          planCalls.delete(callId)
          if (light.waiting?.kind === 'plan') waitingOff(light)
        }
        /* Fallback for a result whose identity we could not read: a plan review is also
           closed by a result in the same Turn at or after the plan call's step. */
        if (
          light.waiting?.kind === 'plan' &&
          light.waiting.step != null &&
          data.turn === light.waiting.turn &&
          (data.step ?? 0) >= light.waiting.step
        ) {
          waitingOff(light)
        }
        break
      }
      case 'turn/end': {
        const reason = data.reason ?? {}
        /* A pending question/approval the projection still reports outranks the Turn ending:
           `ask_user_question` can end its Turn while the card sits there waiting for the
           answer, and dropping the lamp here made the red light fall back to yellow. */
        if (!light.waiting?.projected) clearWaiting(light, 'turn-end')
        /* A Turn that ended on its own is not "stuck": nobody is holding the session back, so
           a refusal inside it is history. It is kept only while the Turn is still running —
           that is the state the user must be told about. */
        if (light.permission) {
          light.permission = null
          recordProbe('permission-clear', { id: String(id).slice(-8), why: 'turn-end' })
        }
        light.endedReason = endedLabel(reason.kind)
        /* A forked session inherits the source title through its seeded log; its own title
           event usually lands during this turn. Drop the cached value so the next sweep
           re-reads it instead of serving the pre-fork name for another full TTL. */
        titles.delete(String(id))
        light.running = false
        light.tool = null
        light.toolSince = null
        const endedAt = typeof event.time === 'number' ? event.time : nowMs()
        if (reason.kind === 'completed') {
          light.completedAt = endedAt
          light.warning = null
          /* `ask_user_question` usually keeps its Turn alive: the answer resumes that same
             Turn, the model wraps up in a few seconds and the Turn completes. Painting that
             green made every answered question end in a "done" flash. Healthier: a Turn whose
             only remaining work was to acknowledge the answer slips straight to idle. */
          const quietTail =
            config.answerQuietMs > 0 &&
            light.answeredAt != null &&
            light.workAfterAnswer === 0 &&
            (light.answeredTurn == null || data.turn == null || Number(light.answeredTurn) === Number(data.turn)) &&
            endedAt - light.answeredAt <= config.answerQuietMs
          recordProbe('turn-end', {
            id: String(id).slice(-8),
            turn: data.turn ?? null,
            answeredTurn: light.answeredTurn ?? null,
            answeredMs: light.answeredAt == null ? null : endedAt - light.answeredAt,
            workAfterAnswer: light.workAfterAnswer,
            quiet: quietTail,
          })
          if (!light.waiting && quietTail) {
            recordProbe('answer-quiet', { id: String(id).slice(-8), ms: endedAt - light.answeredAt })
            setState(light, STATE.IDLE)
          } else if (!light.waiting) {
            setState(light, STATE.DONE)
          }
        } else if (reason.kind === 'error') {
          light.completedAt = endedAt
          light.error = errorText(reason.error)
          setState(light, STATE.ERROR)
        } else if (reason.kind === 'blocked') {
          light.completedAt = endedAt
          light.error = 'blocked'
          setState(light, STATE.ERROR)
        } else if (reason.kind === 'max-tokens') {
          /* answered, but the answer was cut off: keep it visible as 异常 instead of
             letting it pass as a clean completion */
          light.completedAt = endedAt
          light.warning = '输出被截断'
          setState(light, STATE.ANOMALY)
        } else {
          light.completedAt = endedAt
          setState(light, STATE.IDLE)
        }
        light.answeredAt = null
        light.answeredTurn = null
        light.workAfterAnswer = 0
        break
      }
      default:
        break
    }
  })

  ctx.on('agent/error', (payload) => {
    const id = payload?.agent?.id
    if (!id) return
    const light = lightFor(id)
    light.error = errorText(payload.error)
    setState(light, STATE.ERROR)
  })

  /* -------------------------------------------------- waiting for a human */

  /* Assigned below once the projection reader exists; declared here so `waitingOn` can call
     it without tripping over the temporal dead zone. */
  let requestProjectionRefresh = () => {}

  const waitingOn = (light, waiting) => {
    if (!light) return
    light.waiting = waiting
    light.stateSince = nowMs()
    /* A question inferred from events is exact (it carries the session id), and the
       `userQuestions` projection does not track this harness's blocking asks, so nothing
       here is confirmed against it. */
    if (waiting?.kind === 'question' && !waiting.projected) requestProjectionRefresh(light.sessionId)
  }

  const clearWaiting = (light, why = '?') => {
    if (!light) return
    if (why === 'answered' && light.waiting) {
      light.answeredAt = nowMs()
      light.answeredTurn = light.turn ?? null
      light.workAfterAnswer = 0
    }
    if (light.waiting) {
      recordProbe('clear', {
        id: String(light.sessionId).slice(-8),
        why,
        kind: light.waiting.kind,
        proj: Boolean(light.waiting.projected),
      })
    }
    light.waiting = null
    for (const [callId, owner] of questionCalls) {
      if (owner === light.sessionId) questionCalls.delete(callId)
    }
    for (const [callId, owner] of planCalls) {
      if (owner === light.sessionId) planCalls.delete(callId)
    }
  }

  /* Closing a wait must also leave the WAITING state: `colorOf` paints a waiting light red only
     while `waiting` is set, so a lamp left in WAITING after its answer would fall through to
     grey — the row would go from "needs you" to "not running" without ever being yellow. */
  const waitingOff = (light) => {
    if (!light) return
    /* Closing a wait because its call returned settles a human question, so the same
       "this Turn only asked" stamp applies as on the explicit answer path. */
    if (light.waiting && (light.waiting.kind === 'question' || light.waiting.kind === 'plan')) {
      light.answeredAt = nowMs()
      light.answeredTurn = light.turn ?? null
      light.workAfterAnswer = 0
    }
    light.waiting = null
    if (light.state === STATE.WAITING) {
      setState(light, light.running ? STATE.RUNNING : light.error ? STATE.ERROR : STATE.IDLE)
    } else if (light.state === STATE.RUNNING && !light.running) {
      setState(light, light.error ? STATE.ERROR : STATE.IDLE)
    }
  }

  /* The `userQuestions` session projection is the authoritative list of questions the app
     is still waiting on. It outlives a plugin reload (the waterfall request can fire before
     this half loads) and it clears itself when the answer settles, so the lamp follows it. */
  const QUESTION_PROJECTION = 'userQuestions'

  const questionOfProjection = (view) => {
    const active = Array.isArray(view?.active) ? view.active : []
    for (const item of active) {
      if (!item || (item.state !== 'open' && item.state !== 'continued')) continue
      const first = Array.isArray(item.questions) ? item.questions[0] : null
      const label = first?.header ?? first?.question ?? null
      return {
        callId: item.callId ? String(item.callId) : null,
        reason: typeof label === 'string' && label.trim() ? clip(label.trim(), 40) : null,
      }
    }
    return null
  }

  const applyQuestionProjection = (sessionId, view) => {
    if (!sessionId) return
    const id = String(sessionId)
    const pending = questionOfProjection(view)
    const signature = `${Array.isArray(view?.active) ? view.active.length : -1}:${Array.isArray(view?.settled) ? view.settled.length : -1}`
    /* An empty view is the normal state of most sessions; recording it on every sweep
       would push the interesting events out of the probe ring. */
    const interesting = Boolean(pending) || (Array.isArray(view?.active) && view.active.length > 0)
    if (interesting && projSeen.get(id) !== signature) {
      projSeen.set(id, signature)
      recordProbe('proj', {
        id: id.slice(-8),
        active: Array.isArray(view?.active) ? view.active.length : -1,
        settled: Array.isArray(view?.settled) ? view.settled.length : -1,
        states: (Array.isArray(view?.active) ? view.active : []).map((item) => item?.state ?? null),
        pending: Boolean(pending),
      })
    }
    if (!pending) {
      /* The projection only tracks the *timed* ask_user_question schema; this harness asks
         with the blocking schema, so an empty view proves nothing. It may only cancel a
         waiting this projection itself created — never one inferred from tool events. */
      const known = lights.get(id)
      if (known?.waiting?.projected) {
        clearWaiting(known, 'projection-empty')
        if (known.state === STATE.WAITING) setState(known, known.running ? STATE.RUNNING : STATE.IDLE)
      }
      return
    }
    const light = lights.get(id) ?? lightFor(id)
    if (light.waiting) {
      if (light.waiting.kind === 'question') {
        light.waiting.projected = true
        light.waiting.reason = pending.reason ?? light.waiting.reason
      }
      return
    }
    waitingOn(light, {
      kind: 'question',
      since: nowMs(),
      tool: 'ask_user_question',
      reason: pending.reason,
      projected: true,
    })
  }

  const projections = ctx.get('sessionProjections')
  if (projections && typeof projections.onChanged === 'function') {
    ctx.effect(() =>
      projections.onChanged((session, key, value) => {
        if (key !== QUESTION_PROJECTION) return
        const id = session?.id ?? session?.header?.id
        if (!id) return
        try {
          applyQuestionProjection(id, value)
        } catch {
          /* a projection change must never break the feed */
        }
      }),
    )
  }

  /* Read the projection for one session and let it decide the lamp's waiting state. */
  const refreshQuestionProjectionOne = async (sessionId) => {
    const query = ctx.get('sessionQuery')
    if (typeof query?.observeSession !== 'function') return
    let observation = null
    try {
      observation = await query.observeSession(String(sessionId), { projectionMode: 'all' })
      const view = observation?.projections?.values?.[QUESTION_PROJECTION]
      applyQuestionProjection(sessionId, view ?? null)
    } catch {
      /* best effort: the lamp keeps whatever state it has */
    } finally {
      try {
        observation?.dispose?.()
      } catch {
        /* already released */
      }
    }
  }

  /* A question first seen through events is re-read once after a short delay, so the lamp
     stops being clearable by the very events that follow (Turn end, status flip, tool result). */
  const pendingProjectionRefreshes = new Map()
  /* Only record projection transitions: every tick reads every hot light, so logging each
     identical empty view would flush the probe buffer within seconds. */
  const projSeen = new Map()
  requestProjectionRefresh = (sessionId) => {
    if (!sessionId) return
    const id = String(sessionId)
    if (pendingProjectionRefreshes.has(id)) return
    pendingProjectionRefreshes.set(
      id,
      setTimeout(() => {
        pendingProjectionRefreshes.delete(id)
        refreshQuestionProjectionOne(id).catch(() => {})
      }, 400),
    )
  }

  /* Catch-up read for questions that were already pending when this half loaded: the change
     feed only reports future commits, and the app keeps showing such a card until answered.
     Running/waiting lights are read every tick; the rest rotate a few per tick so a question
     that arrived while the turn looked stopped is still found within a few ticks. */
  let probeCursor = 0
  const refreshQuestionProjections = async () => {
    const query = ctx.get('sessionQuery')
    if (typeof query?.observeSession !== 'function') return
    const all = [...lights.values()]
    const hot = all.filter((light) => light.running || light.state === STATE.RUNNING || light.waiting)
    const rest = all.filter((light) => !hot.includes(light))
    const batch = []
    if (rest.length > 0) {
      const take = Math.min(rest.length, 6)
      for (let i = 0; i < take; i += 1) batch.push(rest[(probeCursor + i) % rest.length])
      probeCursor = (probeCursor + take) % rest.length
    }
    for (const light of [...hot, ...batch]) {
      await refreshQuestionProjectionOne(light.sessionId)
    }
  }

  ctx.on('approval/request', async (request, next) => {
    const agentId = request?.agent?.id ?? null
    recordProbe('approval/request', {
      keys: Object.keys(request ?? {}),
      agentId,
      toolName: request?.toolName ?? null,
      reason: request?.displayReason?.zh ?? request?.displayReason?.en ?? request?.reason ?? null,
    })
    /* An approval without an owning agent would otherwise create a phantom light keyed
       `undefined` while the real session kept looking merely busy. */
    let light = agentId ? lightFor(agentId) : null
    if (!light) {
      const running = [...lights.values()].filter((entry) => entry.state === STATE.RUNNING && !entry.waiting)
      if (running.length === 1) light = running[0]
    }
    if (light) {
      recordProbe('wait-on', { id: String(light.sessionId).slice(-8), from: 'approval' })
      /* The escalation path is the precise form of a permission wait: it supersedes the
         coarse "a tool was refused" lamp. */
      light.permission = null
      waitingOn(light, {
        kind: 'approval',
        since: nowMs(),
        tool: request?.toolName ?? null,
        reason: clip(request?.displayReason?.zh ?? request?.displayReason?.en ?? request?.reason ?? '', 60),
      })
    }
    try {
      return typeof next === 'function' ? await next() : 'cancelled'
    } finally {
      if (light) waitingOff(light)
    }
  })

  ctx.on('user-questions/request', async (request, next) => {
    const agentId = request?.agent?.id ?? request?.sessionId ?? null
    recordProbe('user-questions/request', {
      keys: Object.keys(request ?? {}),
      agentKeys: request?.agent ? Object.keys(request.agent) : null,
      agentId,
      sessionId: request?.sessionId ?? null,
      hasSignal: Boolean(request?.signal),
      wait: request?.wait ?? null,
      questionCount: Array.isArray(request?.questions) ? request.questions.length : null,
    })
    /* A missing `agent` used to create a phantom light keyed `undefined`, so the real
       session stayed yellow forever. Attribute it by fallback instead. */
    let light = agentId ? lightFor(agentId) : null
    if (!light) {
      const running = [...lights.values()].filter((entry) => entry.state === STATE.RUNNING && !entry.waiting)
      if (running.length === 1) light = running[0]
    }
    if (light) {
      recordProbe('wait-on', { id: String(light.sessionId).slice(-8), from: 'request' })
      waitingOn(light, {
        kind: 'question',
        since: nowMs(),
        tool: null,
        reason: clip(request?.questions?.[0]?.header ?? request?.questions?.[0]?.question ?? '', 60),
      })
    }
    try {
      return typeof next === 'function' ? await next() : { answers: [] }
    } finally {
      if (light) {
        clearWaiting(light)
        if (light.state === STATE.WAITING) setState(light, light.running ? STATE.RUNNING : STATE.IDLE)
      } else {
        /* the request carried no agent: clear every fallback question light, since the
           matching `tool/result` never arrives when the dialog is dismissed */
        for (const other of lights.values()) {
          if (other.waiting?.kind === 'question' && other.waiting.tool) {
            clearWaiting(other)
            if (other.state === STATE.WAITING) setState(other, other.running ? STATE.RUNNING : STATE.IDLE)
          }
        }
      }
    }
  })

  /* ------------------------------------------------------------- snapshots */

  /* A sub-agent session is a *part* of its parent turn, so it is drawn as a badge on the
     parent lamp. A forked session is the opposite: its own conversation, same cwd, no
     `origin`, `delegationDepth` 0 — it must get its own light even though it carries
     `parentSession`. Classifying by "has a parent" merged a fork into the old session,
     which is why the card kept showing the pre-fork title. */
  const isSubAgentLight = (light) => light.origin === 'subagent'

  const childrenOf = () => {
    const counts = new Map()
    for (const light of lights.values()) {
      if (!isSubAgentLight(light)) continue
      if (!light.parentSessionId) continue
      if (!lights.has(light.parentSessionId)) continue
      counts.set(light.parentSessionId, (counts.get(light.parentSessionId) ?? 0) + 1)
    }
    return counts
  }

  const rankOf = (light) => {
    if (light.waiting) return 0
    if (light.state === STATE.ERROR) return 1
    if (light.state === STATE.ANOMALY) return 2
    if (light.state === STATE.RUNNING) return 3
    if (light.state === STATE.DONE) return 4
    return 5
  }

  /* The approval seam dispatches `approval/request` into the agent scope and the only
     listener that answers it lives in the open page, so a Host plugin never sees the
     waterfall body. The gateway that forwards those requests to the page still knows which
     sessions have one in flight, and that is exactly the "someone is waiting on you" state
     the window has to show. Same source the session controller uses for its own
     `pendingInput` sample. */
  const remotePendingBySession = () => {
    const kinds = new Map()
    try {
      const gateway = ctx.get('typertGateway') ?? ctx.typertGateway
      if (!remoteChecked) {
        remoteChecked = true
        recordProbe('remote-source', {
          gateway: Boolean(gateway),
          list: typeof gateway?.getPendingRemoteEvents === 'function',
          live: gateway?.hasLiveClient?.() ?? null,
        })
      }
      const pending = gateway?.getPendingRemoteEvents?.() ?? []
      for (const item of pending) {
        const id = String(item?.agentId ?? '')
        if (!id) continue
        const kind =
          item.event === 'approval/request'
            ? 'approval'
            : item.event === 'user-questions/request'
              ? 'question'
              : null
        if (kind && !kinds.has(id)) kinds.set(id, kind)
      }
    } catch (error) {
      /* Without an open page the gateway is absent; that is not an error, but say once
         which of the two happened so the surfaces can be debugged. */
      if (!remoteChecked) {
        remoteChecked = true
        recordProbe('remote-source', { error: String(error?.message ?? error).slice(0, 120) })
      }
    }
    return kinds
  }

  let remoteChecked = false

  /* First moment each remote wait was seen, so the surfaces can show how long it has been
     blocked instead of restarting the timer on every build. */
  const remoteSeen = new Map()
  const build = () => {
    const at = nowMs()
    const counts = childrenOf()
    const summary = { running: 0, waiting: 0, error: 0, anomaly: 0, done: 0, unread: 0, idle: 0, total: 0 }
    const sessions = []
    const remote = remotePendingBySession()
    /* A fork starts from a copy of the source log, so two lamps can legitimately carry the
       exact same title and workspace. Count the collisions first: the second and later
       lamps get a short id suffix so "which one is the new session" stops being a guess. */
    const labelKeys = new Map()
    for (const light of lights.values()) {
      const space = workspaceName(light.cwd)
      const text = light.title || space || shortId(light.sessionId)
      const key = space && light.title ? `${text} · ${space}` : text
      labelKeys.set(key, (labelKeys.get(key) ?? 0) + 1)
    }

    for (const light of lights.values()) {
      const key = String(light.sessionId)
      const remoteKind = remote.get(key)
      if (remoteKind) {
        if (remoteSeen.get(key)?.kind !== remoteKind) {
          remoteSeen.set(key, { kind: remoteKind, since: at })
          recordProbe('remote-pending', { id: shortId(key), kind: remoteKind })
        }
      } else if (remoteSeen.has(key)) {
        remoteSeen.delete(key)
        recordProbe('remote-clear', { id: shortId(key) })
      }
      const readAt = readStore.readAt(light.sessionId)
      const unread = (light.state === STATE.DONE || light.state === STATE.ANOMALY) && (light.completedAt ?? 0) > readAt
      /* A sandbox refusal is reported through the same `waiting` channel every surface
         already renders (red blink, "等你处理" group, stable sort position). The extra
         `kind: 'permission'` is what lets the surfaces name it 需要授权 instead of a wait. */
      const pending = light.waiting
        ? light.waiting
        : light.permission
          ? {
              kind: 'permission',
              since: light.permission.since,
              tool: light.permission.tool,
              reason: null,
            }
          : remoteKind
            ? {
                kind: remoteKind,
                since: remoteSeen.get(key)?.since ?? light.lastActivityAt ?? at,
                tool: light.tool,
                reason: null,
              }
            : null
      const color = pending ? 'red-blink' : colorOf(light, unread)
      const children = counts.get(light.sessionId) ?? 0
      const isChild = Boolean(isSubAgentLight(light) && light.parentSessionId && lights.has(light.parentSessionId))
      const forkOf = !isChild && light.parentSessionId ? light.parentSessionId : null

      if (!isChild) {
        if (pending) summary.waiting += 1
        else if (light.state === STATE.ERROR) summary.error += 1
        else if (light.state === STATE.ANOMALY) summary.anomaly += 1
        else if (light.state === STATE.RUNNING) summary.running += 1
        else if (light.state === STATE.DONE) summary.done += 1
        else summary.idle += 1
        if (unread) summary.unread += 1
      }

      const workspace = workspaceName(light.cwd)
      const base = light.title || workspace || shortId(light.sessionId)
      /* No data-level truncation: both surfaces ellipsize to whatever width they
         actually have, so a wide card can show the whole title. */
      const plainLabel = workspace && light.title ? `${base} · ${workspace}` : base
      const label = (labelKeys.get(plainLabel) ?? 0) > 1 ? `${plainLabel} · ${shortId(light.sessionId)}` : plainLabel
      const elapsedMs = light.startedAt ? Math.max(0, (light.completedAt ?? at) - light.startedAt) : 0

      sessions.push({
        id: light.sessionId,
        short: shortId(light.sessionId),
        title: light.title,
        label,
        workspace,
        cwd: light.cwd,
        origin: light.origin ?? null,
        parentId: isChild ? light.parentSessionId : null,
        forkOf,
        children,
        state: pending ? STATE.WAITING : light.state,
        color,
        unread,
        waiting: pending
          ? { kind: pending.kind, since: pending.since, tool: pending.tool, reason: pending.reason }
          : null,
        tool: light.tool,
        turn: light.turn,
        error: light.error,
        warning: light.warning,
        endedReason: light.endedReason,
        running: light.state === STATE.RUNNING,
        startedAt: light.startedAt,
        completedAt: light.completedAt,
        stateSince: light.stateSince,
        lastActivityAt: light.lastActivityAt,
        /* Single number for "how recently was this session touched", so clients do not
           have to combine four timestamps themselves. Only a light whose history we have
           actually read may claim recency: right after install every light would otherwise
           share the discovery stamp and the "recent" list order would be meaningless. */
        recentAt: light.sawEvent || light.scanned
          ? Math.max(
              light.lastActivityAt ?? 0,
              light.completedAt ?? 0,
              light.startedAt ?? 0,
              light.discoveredAt ?? 0,
            )
          : 0,
        elapsedMs,
        /* false = the start time is an estimate (plugin just (re)loaded and has not
           seen this Turn's own turn/start yet). Surfaces render it with a ≈ prefix. */
        exactStart: light.running ? Boolean(light.startedAtExact) : true,
      })
    }

    for (const item of debugLights) {
      if ((item.expiresAt ?? 0) <= at) continue
      /* Synthetic rows double as a test hook for the waiting lamps: a `waiting` kind makes
         the row behave exactly like a real blocked session (red blink + its label). */
      const waiting = item.waiting ?? null
      sessions.push({
        id: item.id,
        short: 'debug',
        title: item.title,
        label: item.label,
        workspace: item.workspace,
        cwd: null,
        origin: null,
        parentId: null,
        children: 0,
        state: waiting ? STATE.WAITING : STATE.ANOMALY,
        color: waiting ? 'red-blink' : 'orange',
        unread: true,
        waiting,
        tool: waiting?.tool ?? null,
        turn: null,
        error: null,
        warning: item.warning,
        endedReason: null,
        running: false,
        startedAt: at - item.elapsedMs,
        completedAt: at - 1000,
        stateSince: item.createdAt,
        lastActivityAt: at - 1000,
        recentAt: at - 1000,
        elapsedMs: item.elapsedMs,
        exactStart: true,
        debug: true,
      })
      if (waiting) summary.waiting += 1
      else summary.anomaly += 1
      summary.unread += 1
    }

    summary.total = summary.running + summary.waiting + summary.error + summary.anomaly + summary.done + summary.idle

    const parents = sessions.filter((entry) => !entry.parentId)
    const order = config.sortOrder === 'desc' ? -1 : 1
    const ageOf = (entry) =>
      entry.waiting
        ? Math.max(0, at - (entry.waiting.since ?? at))
        : Math.max(0, entry.elapsedMs ?? 0)
    parents.sort((a, b) => {
      const rankA = rankOf({ waiting: a.waiting, state: a.state })
      const rankB = rankOf({ waiting: b.waiting, state: b.state })
      if (rankA !== rankB) return rankA - rankB
      const ageA = ageOf(a)
      const ageB = ageOf(b)
      if (ageA !== ageB) return order * (ageA - ageB)
      return String(a.label).localeCompare(String(b.label))
    })

    return {
      v: 1,
      pid: process.pid,
      now: at,
      startedAt,
      maxLights: config.maxLights,
      recentCount: config.recentCount,
      summary,
      sessions: parents.slice(0, config.maxEntries),
      focus: focusRequests.slice(0, 20),
      reports: clientReports.slice(-12),
      probe: probe.slice(-12),
      /* What the page currently has open as a request: the diagnostic for approved waits. */
      remote: [...remote.entries()].map(([id, kind]) => ({ id: shortId(id), kind })),
      focusLog: focusLog.slice(-8),
      desktop: {
        enabled: windowConfig.enabled !== false,
        /* The always-on-top card is a PowerShell + WPF window, so it only exists on Windows.
           Elsewhere the plugin still serves the in-app overlay — say so up front instead of
           letting the spawn attempt fail every startup. */
        supported: IS_WINDOWS,
        platform: process.platform,
        launched: companion.launched,
        running: Boolean(companion.handle),
        /* The OS pid, so /state can be checked against the task list while debugging. */
        pid: Number(companion.pid) || null,
        /* How long ago the card last asked for state: a dead poller shows up here. */
        seenAgoMs: companion.seenAt ? nowMs() - companion.seenAt : null,
        /* The resident foreground helper: writes count clicks it served without a spawn. */
        focus: { daemon: Boolean(focusDaemon.handle), writes: focusDaemon.writes, error: focusDaemon.error },
        exits: companion.exits ?? 0,
        reveal: companion.reveal,
        lastExit: companion.lastExit,
        error: companion.error,
        /* What the hidden PowerShell window printed, kept for diagnosing launch failures. */
        output: companion.handle?.collected ?? companion.lastOutput ?? null,
        /* Notification-area lamp: runs on its own, so the card can be closed and the user
           still has a status surface. */
        tray: {
          enabled: windowConfig.tray !== false,
          launched: tray.launched,
          running: Boolean(tray.handle),
          exits: tray.exits ?? 0,
          lastExit: tray.lastExit,
          error: tray.error,
        },
        /* Screen-edge glow: a second, independent process so it keeps working while the card
           is closed, and never takes focus or clicks (the strips are click-through). */
        edge: {
          enabled: windowConfig.edgeGlow !== false,
          /* The user's own switch, independent of the config default. */
          pref: prefs.get('edgeGlow', true) !== false,
          /* Blinks still shown after the first input; the menus in the card and tray set it. */
          flashes: edgeFlashes(),
          launched: edge.launched,
          running: Boolean(edge.handle),
          lastExit: edge.lastExit,
          error: edge.error,
        },
      },
    }
  }

  /* ---------------------------------------------------------------- routes */

  const sendJson = (res, status, body) => {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    res.end(payload)
  }

  const readBody = (req) =>
    new Promise((resolve) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
        if (raw.length > 64 * 1024) req.destroy()
      })
      req.on('end', () => resolve(raw))
      req.on('error', () => resolve(''))
    })

  const statePath = config.endpoint.startsWith('/') ? config.endpoint : `/${config.endpoint}`
  const readPath = `${statePath}/read`
  const focusPath = `${statePath}/focus`
  const ackPath = `${statePath}/focus/ack`
  const reportPath = `${statePath}/report`
  const desktopPath = `${statePath}/desktop`

  const jsonBody = async (req) => {
    try {
      const raw = await readBody(req)
      return raw ? JSON.parse(raw) : {}
    } catch {
      return {}
    }
  }

  /* DSH 0.3 gates every named route behind 'required' authentication unless the route declares
     otherwise: a request with no admitted peer is answered 401 before the handler runs. Browser
     callers (the in-app overlay, served by this same web server) already carry the host's cookie,
     but the desktop surfaces are PowerShell processes with no cookie jar — they present a shared
     token instead. The token lives beside the read state so it survives reloads and restarts. */
  const accessTokenPath = join(dataDir(), 'access-token')
  const accessToken = (() => {
    try {
      const stored = readFileSync(accessTokenPath, 'utf8').trim()
      if (stored.length >= 32) return stored
    } catch {
      /* first run after the upgrade: mint one below */
    }
    const fresh = randomBytes(24).toString('hex')
    try {
      mkdirSync(dirname(accessTokenPath), { recursive: true })
      writeFileSync(accessTokenPath, fresh, { mode: 0o600 })
    } catch {
      /* an unwritable profile still works for this process's lifetime */
    }
    return fresh
  })()

  const headerOf = (request, name) => {
    try {
      const headers = request?.headers
      if (!headers) return ''
      if (typeof headers.get === 'function') return String(headers.get(name) ?? '')
      const wanted = String(name).toLowerCase()
      for (const [key, value] of Object.entries(headers)) {
        if (String(key).toLowerCase() !== wanted) continue
        if (Array.isArray(value)) return String(value[0] ?? '')
        return String(value ?? '')
      }
    } catch {
      /* a malformed header object must never fail a request */
    }
    return ''
  }

  /* Runs inline while the request is admitted, so it must never throw. No token means "fall
     back to the normal rule": the overlay's cookie keeps working, and an anonymous caller is
     still refused by the web server itself. */
  const routeAuth = (request) => {
    try {
      if (accessToken && headerOf(request, 'x-traffic-light-token') === accessToken) return 'anonymous'
    } catch {
      /* fall through to the cookie path */
    }
    return 'required'
  }

  /* Each desktop surface polls with ?who=card|tray|edge&pid=<pid>. That both proves the child
     is alive (its process may be gone while we still hold a handle) and lets /state show the
     real pid instead of guessing. */
  const touchSurface = (req) => {
    try {
      const who = new URL(String(req.url ?? ""), "http://127.0.0.1").searchParams.get("who")
      if (!who) return
      const pid = Number(new URL(String(req.url ?? ""), "http://127.0.0.1").searchParams.get("pid"))
      const target = who === "card" ? companion : who === "tray" ? tray : who === "edge" ? edge : null
      if (!target) return
      target.seenAt = nowMs()
      if (Number.isFinite(pid) && pid > 0) target.pid = pid
    } catch {
      /* a malformed query string must never break the state endpoint */
    }
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: statePath,
      handler: (req, res) => {
        touchSurface(req)
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          sendJson(res, 200, build())
        } catch (error) {
          sendJson(res, 500, { error: errorText(error) })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: readPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        let body = {}
        try {
          const raw = await readBody(req)
          body = raw ? JSON.parse(raw) : {}
        } catch {
          body = {}
        }
        if (body?.all === true) {
          const ids = []
          for (const light of lights.values()) {
            const isChild = isSubAgentLight(light) && light.parentSessionId && lights.has(light.parentSessionId)
            if (light.state === STATE.DONE && !isChild) ids.push(light.sessionId)
            acknowledge(light)
          }
          readStore.markAll(ids)
        } else if (body?.sessionId) {
          const id = String(body.sessionId)
          if (!lights.has(id)) {
            sendJson(res, 404, { error: 'unknown session' })
            return
          }
          readStore.mark(id)
          acknowledge(lights.get(id))
        } else {
          sendJson(res, 400, { error: 'sessionId or all required' })
          return
        }
        sendJson(res, 200, { ok: true, summary: build().summary })
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: focusPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await jsonBody(req)
        const id = body?.sessionId ? String(body.sessionId) : ''
        if (!id) {
          sendJson(res, 400, { error: 'sessionId required' })
          return
        }
        if (!lights.has(id)) {
          sendJson(res, 404, { error: 'unknown session' })
          return
        }
        focusRequests.push({ id, at: nowMs() })
        while (focusRequests.length > 20) focusRequests.shift()
        readStore.mark(id)
        acknowledge(lights.get(id))
        bringAppToFront()
        sendJson(res, 200, { ok: true, pending: focusRequests.length })
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: ackPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await jsonBody(req)
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : []
        if (ids.length === 0) {
          focusRequests.length = 0
        } else {
          for (const id of ids) {
            const at = focusRequests.findIndex((entry) => entry.id === id)
            if (at >= 0) focusRequests.splice(at, 1)
          }
        }
        sendJson(res, 200, { ok: true, pending: focusRequests.length })
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: reportPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await jsonBody(req)
        clientReports.push({
          at: nowMs(),
          kind: String(body?.kind ?? 'info').slice(0, 48),
          message: String(body?.message ?? '').slice(0, 400),
          sessionId: body?.sessionId ? String(body.sessionId) : null,
        })
        while (clientReports.length > 20) clientReports.shift()
        sendJson(res, 200, { ok: true })
      },
    }),
  )

  /* Open or close the always-on-top card from elsewhere (the in-app overlay's panel). Closing
     it from its own menu used to be one-way: the host launched it once at boot and quitting was
     final until the app restarted. */
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: desktopPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await jsonBody(req)
        const action = String(body?.action ?? 'open')
        if (action === 'tray') {
          tray.closedAt = 0
          tray.attempts = 0
          launchTray()
          sendJson(res, 200, { ok: true, tray: Boolean(tray.handle), error: tray.error })
          return
        }
        if (action === 'tray-close') {
          try {
            tray.handle?.terminate?.()
          } catch {
            /* already gone */
          }
          tray.closedAt = nowMs()
          sendJson(res, 200, { ok: true, running: Boolean(tray.handle) })
          return
        }
        if (action === 'edge-flashes') {
          /* Change how many blinks the glow shows after input. The script only reads it at
             start, so an already running glow is restarted to pick the new value up. */
          const raw = Number(body?.flashes)
          if (!Number.isFinite(raw)) {
            sendJson(res, 400, { error: 'flashes must be a number' })
            return
          }
          const flashes = Math.min(10, Math.max(1, Math.trunc(raw)))
          prefs.set('edgeFlashes', flashes)
          if (edge.handle) {
            edge.relaunch = true
            try {
              edge.handle?.terminate?.()
            } catch {
              /* already gone */
            }
          } else {
            edge.attempts = 0
            edge.lastLaunchAt = 0
            launchEdge()
          }
          sendJson(res, 200, { ok: true, flashes, running: edgeAllowed() })
          return
        }
        if (action === 'edge') {
          prefs.set('edgeGlow', true)
          edge.closedAt = 0
          edge.attempts = 0
          launchEdge()
          sendJson(res, 200, { ok: true, edge: Boolean(edge.handle), error: edge.error })
          return
        }
        if (action === 'edge-close') {
          prefs.set('edgeGlow', false)
          try {
            edge.handle?.terminate?.()
          } catch {
            /* already gone */
          }
          edge.closedAt = nowMs()
          sendJson(res, 200, { ok: true, running: Boolean(edge.handle) })
          return
        }
        if (action === 'close') {
          try {
            companion.handle?.terminate?.()
          } catch {
            /* already gone */
          }
          companion.closingUntil = nowMs() + 3000
          /* Deliberate close: the supervisor must not fight the user by popping it back. */
          companion.closedAt = nowMs()
          sendJson(res, 200, { ok: true, running: Boolean(companion.handle) })
          return
        }
        if (action !== 'open') {
          sendJson(res, 400, { error: 'action must be open or close' })
          return
        }
        if (!IS_WINDOWS) {
          sendJson(res, 409, { error: `desktop window is Windows-only (this host is ${process.platform})` })
          return
        }
        if (windowConfig.enabled === false) {
          sendJson(res, 409, { error: 'desktop window is disabled by config (desktopWindow.enabled)' })
          return
        }
        companion.attempts = 0
        companion.closedAt = 0
        /* A live process is not the same as a window you can see: after a display sleep the
           layered surface can come back blank. Bump `reveal` so the card rebuilds itself. */
        companion.reveal = nowMs()
        for (let i = 0; i < 6 && companion.handle; i += 1) {
          await waitForCompanionExit(500)
        }
        launchCompanion()
        sendJson(res, 200, { ok: true, running: Boolean(companion.handle), reveal: companion.reveal, error: companion.error })
      },
    }),
  )


  /* Test hook for the orange lamp: POST {title?,workspace?,warning?,seconds?} adds a
     synthetic anomaly row to /state for a while; POST {} to the /clear sibling drops them. */
  const debugPath = `${statePath}/debug/anomaly`
  const debugClearPath = `${statePath}/debug/clear`
  let debugSeq = 0
  const dropExpiredDebug = () => {
    const at = nowMs()
    for (let i = debugLights.length - 1; i >= 0; i -= 1) {
      if ((debugLights[i].expiresAt ?? 0) <= at) debugLights.splice(i, 1)
    }
  }
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: debugPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await jsonBody(req)
        dropExpiredDebug()
        const seconds = Math.min(600, Math.max(5, Number(body?.seconds ?? 90) || 90))
        const title = String(body?.title ?? '测试会话（异常示例）').slice(0, 120)
        const workspace = String(body?.workspace ?? 'Debug').slice(0, 60)
        const warning = String(body?.warning ?? '输出被截断').slice(0, 60)
        /* `waiting: 'plan' | 'question' | 'approval' | 'permission'` turns the synthetic row
           into a blocked session instead of an anomaly, so the red lamps can be seen without
           waiting for a real plan review or a real sandbox refusal. */
        const waitingKind = ['plan', 'question', 'approval', 'permission'].includes(String(body?.waiting ?? ''))
          ? String(body.waiting)
          : null
        debugSeq += 1
        debugLights.push({
          id: `debug-anomaly-${debugSeq}`,
          title,
          label: `${title} · ${workspace}`,
          workspace,
          warning,
          waiting: waitingKind
            ? {
                kind: waitingKind,
                since: nowMs() - Math.max(0, Number(body?.waitedMs ?? 0) || 0),
                tool: waitingKind === 'plan' ? 'exit_plan_mode' : null,
                reason: String(body?.reason ?? '接口性能提升').slice(0, 60),
              }
            : null,
          elapsedMs: 67_000,
          createdAt: nowMs(),
          expiresAt: nowMs() + seconds * 1000,
        })
        while (debugLights.length > 5) debugLights.shift()
        sendJson(res, 200, { ok: true, count: debugLights.length, seconds })
      },
    }),
  )
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: debugClearPath,
      handler: (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        debugLights.length = 0
        for (const light of lights.values()) {
          if (light.permission) {
            light.permission = null
            recordProbe('permission-clear', { id: String(light.sessionId).slice(-8), why: 'debug-clear' })
          }
        }
        sendJson(res, 200, { ok: true })
      },
    }),
  )

  /* Set a REAL `light.permission` on an existing session, so the sandbox-refusal path can be
     exercised without a confined session: it goes through the same `pending` merge that a
     real denial uses, and stays until the Turn ends or the user acknowledges it. */
  const permissionPath = `${statePath}/debug/permission`
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: permissionPath,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const body = await jsonBody(req)
        const id = body?.sessionId ? String(body.sessionId) : ''
        if (!id || !lights.has(id)) {
          sendJson(res, 404, { error: 'known sessionId required' })
          return
        }
        const light = lights.get(id)
        light.permission = {
          since: nowMs() - Math.max(0, Number(body?.waitedMs ?? 0) || 0),
          tool: body?.tool ? String(body.tool).slice(0, 40) : null,
        }
        recordProbe('permission-denied', { id: id.slice(-8), tool: light.permission.tool, why: 'debug' })
        sendJson(res, 200, { ok: true, pending: Boolean(light.permission) })
      },
    }),
  )


/* Read-only diagnostics: what the `userQuestions` projection currently says for one
     session, so a lamp that stays yellow while the app shows a question can be explained. */
  const questionPath = `${statePath}/debug/question`
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: questionPath,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sessionId = url.searchParams.get('sessionId')
        const query = ctx.get('sessionQuery')
        if (!sessionId || typeof query?.observeSession !== 'function') {
          sendJson(res, 400, { error: 'sessionId and sessionQuery.observeSession required' })
          return
        }
        let observation = null
        try {
          observation = await query.observeSession(sessionId, { projectionMode: 'all' })
          const values = observation?.projections?.values ?? {}
          const view = values[QUESTION_PROJECTION] ?? null
          sendJson(res, 200, {
            ok: true,
            sessionId,
            projectionKeys: Object.keys(values),
            view,
            derived: questionOfProjection(view),
            light: lights.get(String(sessionId))?.waiting ?? null,
          })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: errorText(error) })
        } finally {
          try {
            observation?.dispose?.()
          } catch {
            /* already released */
          }
        }
      },
    }),
  )

  /* Read-only diagnostics: last N session events (type/seq/time only, no tool arguments),
     so the light's timing can be compared against the Chat panel's own clock. */
  const eventsPath = `${statePath}/events`
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      auth: routeAuth,
      path: eventsPath,
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const id = url.searchParams.get('sessionId') ?? ''
        if (!id) {
          sendJson(res, 400, { error: 'sessionId required' })
          return
        }
        const query = ctx.get('sessionQuery')
        if (typeof query?.listEvents !== 'function') {
          sendJson(res, 501, { error: 'listEvents unavailable' })
          return
        }
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 40) || 40))
        const only = url.searchParams.get('only') ?? ''
        let records = []
        try {
          records = await query.listEvents(id)
        } catch (error) {
          sendJson(res, 500, { error: errorText(error) })
          return
        }
        if (only === 'turns') {
          records = records.filter((record) => record?.type === 'turn/start' || record?.type === 'turn/end')
        }
        const shape = url.searchParams.get('shape') === '1'
        const events = [...records].slice(-limit).map((record) => {
          const data = record?.data ?? {}
          /* shape=1: key names and value types only (never values), so an unknown event
             schema can be inspected without exposing tool arguments. */
          if (shape) {
            const dataKeys = {}
            for (const key of Object.keys(data)) {
              const value = data[key]
              if (Array.isArray(value)) dataKeys[key] = `array(${value.length})`
              else if (value === null || value === undefined) dataKeys[key] = String(value)
              else if (typeof value === 'object') dataKeys[key] = `object{${Object.keys(value).slice(0, 10).join(',')}}`
              else dataKeys[key] = typeof value
            }
            const topKeys = {}
            for (const key of Object.keys(record ?? {})) topKeys[key] = typeof record[key]
            return { type: record?.type, seq: record?.seq, time: record?.time, topKeys, dataKeys }
          }
          const row = { type: record?.type, seq: record?.seq, time: record?.time }
          if (record?.type === 'turn/start' || record?.type === 'turn/end') {
            row.turn = data.turn
            if (record?.type === 'turn/end') row.reason = data.reason?.kind ?? null
          }
          if (record?.type === 'tool/call' || record?.type === 'tool/result') row.tool = data.name ?? null
          return row
        })
        sendJson(res, 200, { sessionId: id, count: records.length, events })
      },
    }),
  )

  /* ------------------------------------------------------- desktop window */

  const companionScript = () => {
    try {
      return join(dirname(fileURLToPath(import.meta.url)), 'companion', 'traffic-light.ps1')
    } catch {
      return null
    }
  }

  /* The tray lamp is a separate, independent process: closing the card must not take the
     status icon with it, and the icon must survive being the only surface left. */
  const trayScript = () => {
    try {
      return join(dirname(fileURLToPath(import.meta.url)), 'companion', 'tray-light.ps1')
    } catch {
      return null
    }
  }

  /* The screen-edge alert: four click-through gradient strips, one per screen edge. */
  const edgeScript = () => {
    try {
      return join(dirname(fileURLToPath(import.meta.url)), 'companion', 'edge-glow.ps1')
    } catch {
      return null
    }
  }

  /* Bring the Harness window forward so a click on the card lands somewhere the user can
     see: the Client half switches sessions only while its page is alive, and a minimized
     window also throttles its 1s poll. */
  const focusDaemonScript = () => {
    try {
      return join(dirname(fileURLToPath(import.meta.url)), 'companion', 'focus-daemon.ps1')
    } catch {
      return null
    }
  }

  /* Starting PowerShell per click cost ~1.3 s before the window even moved. Keep one child
     alive instead and feed it a line per click: measured 0.2 s from write to raised window. */
  const focusDaemon = { handle: null, lastLaunchAt: 0, writes: 0, error: null }

  const launchFocusDaemon = () => {
    if (!IS_WINDOWS) return null
    if (focusDaemon.handle) return focusDaemon.handle
    const subprocess = ctx.get('subprocess')
    if (typeof subprocess?.spawn !== 'function') return null
    const script = focusDaemonScript()
    if (!script) return null
    try {
      const handle = subprocess.spawn({
        argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script],
        cwd: dirname(script),
        stdio: { stdin: 'pipe', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
        graceMs: 3000,
      })
      focusDaemon.handle = handle
      focusDaemon.lastLaunchAt = nowMs()
      focusDaemon.error = null
      Promise.resolve(handle?.done)
        .then(() => {
          if (focusDaemon.handle === handle) focusDaemon.handle = null
        })
        .catch((error) => {
          if (focusDaemon.handle === handle) focusDaemon.handle = null
          focusDaemon.error = errorText(error)
        })
      return handle
    } catch (error) {
      focusDaemon.error = errorText(error)
      logFocus('daemon-spawn-failed', focusDaemon.error)
      return null
    }
  }

  const focusScript = () => {
    try {
      return join(dirname(fileURLToPath(import.meta.url)), 'companion', 'focus-window.ps1')
    } catch {
      return null
    }
  }

  let lastForegroundAt = 0
  const bringAppToFront = () => {
    if (!IS_WINDOWS) return
    if (windowConfig.focusApp === false) return
    const subprocess = ctx.get('subprocess')
    if (typeof subprocess?.spawn !== 'function') return
    const at = nowMs()
    if (at - lastForegroundAt < 700) return
    lastForegroundAt = at
    /* Fast path: a resident helper turns "raise the window" into one line on stdin. */
    const daemon = launchFocusDaemon()
    const stdin = daemon?.stdin
    if (stdin) {
      try {
        stdin.write('focus\n')
        focusDaemon.writes += 1
        logFocus('daemon', 'writes=' + focusDaemon.writes)
        return
      } catch (error) {
        focusDaemon.error = errorText(error)
        focusDaemon.handle = null
        logFocus('daemon-write-failed', focusDaemon.error)
      }
    }
    const script = focusScript()
    if (!script) return
    try {
      const handle = subprocess.spawn({
        argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        cwd: dirname(script),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
        graceMs: 3000,
      })
      logFocus('spawn')
      Promise.resolve(handle?.done)
        .then((outcome) => logFocus('exit', JSON.stringify(outcome ?? null)))
        .catch((error) => logFocus('error', errorText(error)))
    } catch (error) {
      companion.error = String(error?.message ?? error)
      logFocus('spawn-failed', companion.error)
    }
  }

  /* `terminate()` is asynchronous: for a moment the old card is still a live handle while its
     window is already gone. Waiting on `done` (with a bound) lets "close then immediately
     reopen" actually start a new process instead of silently doing nothing. */
  const waitForCompanionExit = async (ms) => {
    const handle = companion.handle
    if (!handle) return
    await Promise.race([
      Promise.resolve(handle.done).then(
        () => undefined,
        () => undefined,
      ),
      new Promise((resolve) => {
        setTimeout(resolve, ms)
      }),
    ])
  }

  const launchCompanion = () => {
    /* Guard on the live handle, not on `launched`: closing the card from its own right-click
       menu leaves `launched` true but `handle` null, and the user must be able to bring it
       back from the in-app overlay without restarting the app. */
    if (companion.handle) return
    if (windowConfig.enabled === false) return
    const at = nowMs()
    if (at - companion.lastLaunchAt < 1500) return
    companion.lastLaunchAt = at
    if (!IS_WINDOWS) {
      companion.error = `desktop window is Windows-only (this host is ${process.platform})`
      return
    }
    const subprocess = ctx.get('subprocess')
    const server = ctx.get('webServer')
    if (typeof subprocess?.spawn !== 'function' || typeof server?.getOrigin !== 'function') return
    const script = companionScript()
    if (!script) return
    const origin = server.getOrigin()
    if (!origin) return
    const url = `${String(origin).replace(/\/$/, '')}${statePath}`
    const argv = [
      'powershell.exe',
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-BaseUrl',
      url,
      '-Token',
      accessToken,
      '-RefreshMs',
      String(Number(windowConfig.refreshMs) || 1000),
      '-Opacity',
      String(Number(windowConfig.opacity) || 1),
      '-Width',
      String(Number(windowConfig.width) || 300),
      '-MaxHeight',
      String(Math.max(0, Number(windowConfig.maxHeight) || 0)),
    ]
    try {
      const handle = subprocess.spawn({
        argv,
        cwd: dirname(script),
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 32 * 1024, spill: { maxBytes: 256 * 1024 } },
          stderr: { maxBytes: 32 * 1024, spill: { maxBytes: 256 * 1024 } },
        },
        graceMs: 3000,
      })
      companion.handle = handle
      companion.launched = true
      companion.error = null
      companion.startedAt = nowMs()
      /* A previous exit (often a kill from a plugin reload) is no longer interesting once a
         fresh process is up — otherwise /state keeps reporting a dead exit forever. */
      companion.lastExit = null
      Promise.resolve(handle.done)
        .then((outcome) => {
          /* A stale exit (the old window dying while a new one was already spawned) must not
             clobber the live handle — otherwise /state reports `running:false` for a window
             that is on screen, and the next open becomes a no-op. */
          if (companion.handle !== handle) return
          companion.handle = null
          companion.lastExit = outcome ?? null
          try {
            companion.lastOutput = handle.collected ?? null
          } catch {
            companion.lastOutput = null
          }
          /* Exit code 3 = the single-instance mutex was still owned by a card that was
             shutting down, and code 1 shortly after start usually means the same race lost
             in a different way. Retrying beats leaving the user with no window at all. */
          const code = Number(outcome?.exitCode)
          const lived = nowMs() - (companion.startedAt ?? 0)
          companion.exits = (companion.exits ?? 0) + 1
          /* 4 = the desktop half stepped aside because this host stopped answering for a
             long stretch. That is an expected hand-off, not a broken script: it gets its own
             (larger) retry budget, because a burst of slow polls must not leave the user with
             no window at all. */
          const transient = code === 4 ? companion.attempts < 8 : companion.attempts < 2
          const retryable = code === 4 || code === 3 || (code === 1 && lived < 5000)
          if (retryable && transient && windowConfig.enabled !== false) {
            companion.attempts += 1
            companion.lastLaunchAt = 0
            setTimeout(() => {
              launchCompanion()
            }, code === 4 ? 800 : 1200)
          }
        })
        .catch((error) => {
          if (companion.handle !== handle) return
          companion.handle = null
          companion.error = errorText(error)
        })
    } catch (error) {
      companion.error = errorText(error)
    }
  }

  const launchTray = () => {
    if (tray.handle) return
    if (windowConfig.tray === false) return
    const at = nowMs()
    if (at - tray.lastLaunchAt < 1500) return
    tray.lastLaunchAt = at
    if (!IS_WINDOWS) {
      tray.error = `tray icon is Windows-only (this host is ${process.platform})`
      return
    }
    const subprocess = ctx.get('subprocess')
    const server = ctx.get('webServer')
    if (typeof subprocess?.spawn !== 'function' || typeof server?.getOrigin !== 'function') return
    const script = trayScript()
    if (!script) return
    const origin = server.getOrigin()
    if (!origin) return
    const url = `${String(origin).replace(/\/$/, '')}${statePath}`
    try {
      const handle = subprocess.spawn({
        argv: [
          'powershell.exe',
          '-NoProfile',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-BaseUrl',
          url,
          '-Token',
          accessToken,
          '-RefreshMs',
          String(Number(windowConfig.refreshMs) || 1000),
        ],
        cwd: dirname(script),
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 16 * 1024, spill: { maxBytes: 128 * 1024 } },
          stderr: { maxBytes: 16 * 1024, spill: { maxBytes: 128 * 1024 } },
        },
        graceMs: 3000,
      })
      tray.handle = handle
      tray.launched = true
      tray.error = null
      tray.lastExit = null
      tray.startedAt = nowMs()
      Promise.resolve(handle.done)
        .then((outcome) => {
          if (tray.handle !== handle) return
          tray.handle = null
          tray.lastExit = outcome ?? null
          /* Same single-instance race as the card: exit code 3 means another lamp still owns
             the notification area, so try again shortly instead of going dark. */
          const code = Number(outcome?.exitCode)
          const lived = nowMs() - (tray.startedAt ?? 0)
          tray.exits = (tray.exits ?? 0) + 1
          /* 4 = the desktop half stepped aside because this host stopped answering for a
             long stretch. That is an expected hand-off, not a broken script: it gets its own
             (larger) retry budget, because a burst of slow polls must not leave the user with
             no window at all. */
          const transient = code === 4 ? tray.attempts < 8 : tray.attempts < 2
          const retryable = code === 4 || code === 3 || (code === 1 && lived < 5000)
          if (retryable && transient && windowConfig.tray !== false) {
            tray.attempts += 1
            tray.lastLaunchAt = 0
            setTimeout(() => {
              launchTray()
            }, code === 4 ? 800 : 1200)
          }
        })
        .catch((error) => {
          if (tray.handle !== handle) return
          tray.handle = null
          tray.error = errorText(error)
        })
    } catch (error) {
      tray.error = errorText(error)
    }
  }

  /* Same shape as the tray lamp: a click-through glow that outlives the card, because "the
     task finished" is exactly the moment the user is looking somewhere else. */
  const launchEdge = () => {
    if (edge.handle) return
    if (!edgeAllowed()) return
    const at = nowMs()
    if (at - edge.lastLaunchAt < 1500) return
    edge.lastLaunchAt = at
    if (!IS_WINDOWS) {
      edge.error = `screen-edge glow is Windows-only (this host is ${process.platform})`
      return
    }
    const subprocess = ctx.get('subprocess')
    const server = ctx.get('webServer')
    if (typeof subprocess?.spawn !== 'function' || typeof server?.getOrigin !== 'function') return
    const script = edgeScript()
    if (!script) return
    const origin = server.getOrigin()
    if (!origin) return
    const url = `${String(origin).replace(/\/$/, '')}${statePath}`
    const thickness = Math.min(400, Math.max(40, Math.trunc(Number(windowConfig.edgeThickness) || DEFAULTS.desktopWindow.edgeThickness)))
    try {
      const handle = subprocess.spawn({
        argv: [
          'powershell.exe',
          '-NoProfile',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-BaseUrl',
          url,
          '-Token',
          accessToken,
          '-RefreshMs',
          String(Number(windowConfig.refreshMs) || 1000),
          '-Thickness',
          String(thickness),
          '-Flashes',
          String(edgeFlashes()),
        ],
        cwd: dirname(script),
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 16 * 1024, spill: { maxBytes: 128 * 1024 } },
          stderr: { maxBytes: 16 * 1024, spill: { maxBytes: 128 * 1024 } },
        },
        graceMs: 3000,
      })
      edge.handle = handle
      edge.launched = true
      edge.error = null
      edge.lastExit = null
      edge.startedAt = nowMs()
      Promise.resolve(handle.done)
        .then((outcome) => {
          if (edge.handle !== handle) return
          edge.handle = null
          edge.lastExit = outcome ?? null
          if (edge.relaunch) {
            /* The glow was restarted on purpose (a new dismiss delay), not lost. */
            edge.relaunch = false
            edge.attempts = 0
            edge.lastLaunchAt = 0
            setTimeout(() => {
              launchEdge()
            }, 400)
            return
          }
          const code = Number(outcome?.exitCode)
          const lived = nowMs() - (edge.startedAt ?? 0)
          edge.exits = (edge.exits ?? 0) + 1
          /* 4 = the desktop half stepped aside because this host stopped answering for a
             long stretch. That is an expected hand-off, not a broken script: it gets its own
             (larger) retry budget, because a burst of slow polls must not leave the user with
             no window at all. */
          const transient = code === 4 ? edge.attempts < 8 : edge.attempts < 2
          const retryable = code === 4 || code === 3 || (code === 1 && lived < 5000)
          if (retryable && transient && edgeAllowed()) {
            edge.attempts += 1
            edge.lastLaunchAt = 0
            setTimeout(() => {
              launchEdge()
            }, code === 4 ? 800 : 1200)
          }
        })
        .catch((error) => {
          if (edge.handle !== handle) return
          edge.handle = null
          edge.error = errorText(error)
        })
    } catch (error) {
      edge.error = errorText(error)
    }
  }

  ctx.effect(() => () => {
    for (const timer of idleTimers.values()) clearTimeout(timer)
    idleTimers.clear()
    for (const timer of pendingProjectionRefreshes.values()) clearTimeout(timer)
    pendingProjectionRefreshes.clear()
    try {
      companion.handle?.terminate?.()
    } catch {
      /* already gone */
    }
    try {
      tray.handle?.terminate?.()
    } catch {
      /* already gone */
    }
    try {
      edge.handle?.terminate?.()
    } catch {
      /* already gone */
    }
    /* The focus helper is a long-lived child: ask it to quit, then make sure it is gone,
       otherwise every plugin reload would leave another idle PowerShell behind. */
    try {
      focusDaemon.handle?.stdin?.write('quit\n')
    } catch {
      /* stdin may already be closed */
    }
    try {
      focusDaemon.handle?.terminate?.()
    } catch {
      /* already gone */
    }
    focusDaemon.handle = null
    readStore.dispose()
    prefs.dispose()
  })

  ctx.effect(() => {
    const boot = setTimeout(() => {
      launchCompanion()
      launchTray()
      launchEdge()
      launchFocusDaemon()
    }, 2500)
    if (typeof boot.unref === 'function') boot.unref()
    return () => clearTimeout(boot)
  })

  /* ------------------------------------------------------------ reconcile */

  /* Read one session's log once and keep only what the lamps need: whether its last Turn is
     still open, when that Turn started, and when anything last happened. */
  const scanSessionLight = async (id) => {
    const query = ctx.get('sessionQuery')
    if (typeof query?.listEvents !== 'function') return
    const light = lightFor(id)
    try {
      const records = await query.listEvents(id)
      const all = Array.isArray(records) ? records : []
      let lastStart = -1
      let lastEnd = -1
      let startTime = null
      let endTime = null
      let lastTime = null
      for (const record of all) {
        const seq = typeof record?.seq === 'number' ? record.seq : -1
        const at = typeof record?.time === 'number' ? record.time : null
        if (at != null) lastTime = Math.max(lastTime ?? 0, at)
        if (record?.type === 'turn/start' && seq > lastStart) {
          lastStart = seq
          startTime = at
        }
        if (record?.type === 'turn/end' && seq > lastEnd) {
          lastEnd = seq
          endTime = at
        }
      }
      /* Real recency for the "recently used" list. Without this, every session the
         plugin meets at boot would carry the same timestamp and the list order would
         be arbitrary. A light that never saw a live event keeps the historical value
         outright — the discovery stamp only exists as a floor for event-less lights. */
      if (lastTime != null) {
        if (!light.sawEvent) {
          light.lastActivityAt = lastTime
          light.discoveredAt = 0
        } else {
          light.lastActivityAt = Math.max(light.lastActivityAt ?? 0, lastTime)
        }
      }
      const running = lastStart > lastEnd
      if (running) {
        light.running = true
        /* Same clock as the app: the start of the Turn that is actually open. A guessed
           timestamp (plugin loaded late, missed the event) is replaced by the real one. */
        if (startTime != null && (!light.startedAtExact || (light.completedAt ?? 0) > startTime)) {
          light.startedAt = startTime
          light.startedAtExact = true
        } else if (light.startedAt == null) {
          light.startedAt = nowMs()
          light.startedAtExact = false
        }
        light.completedAt = null
        if (!light.waiting) setState(light, STATE.RUNNING)
      } else if (light.state === STATE.IDLE && endTime != null) {
        light.completedAt = light.completedAt ?? endTime
      }
      light.scanned = true
    } catch {
      /* best effort: keep the light as it is */
    }
    refreshTitle(light)
  }

  let swept = false
  const sweep = async () => {
    if (swept) return
    const agents = ctx.get('agents')
    const query = ctx.get('sessionQuery')
    if (typeof agents?.list !== 'function' || typeof query?.listEvents !== 'function') return

    const liveIds = new Set()
    for (const agent of agents.list()) {
      if (agent?.id) liveIds.add(String(agent.id))
    }
    /* Boot can run before any Agent is registered. Bail out *without* latching, so the
       periodic tick tries again once the live sessions exist. */
    if (liveIds.size === 0) return
    swept = true

    if (typeof query.listSessions === 'function') {
      try {
        const records = await query.listSessions()
        for (const record of Array.isArray(records) ? records : []) {
          const header = record?.header
          if (!header?.id || !liveIds.has(String(header.id))) continue
          const light = lightFor(header.id)
          if (header.cwd) light.cwd = header.cwd
          if (header.parentSession) light.parentSessionId = header.parentSession
          if (header.origin) light.origin = header.origin
        }
      } catch {
        /* cwd is cosmetic */
      }
    }

    for (const id of liveIds) await scanSessionLight(id)
  }

  /* Persisted-but-not-live sessions: the "recently used" list should survive a restart, so
     the inventory fills in a few sessions per tick instead of reading every log at boot. */
  let sessionCache = null
  let sessionCacheAt = 0
  const seedPending = async () => {
    const query = ctx.get('sessionQuery')
    if (typeof query?.listSessions !== 'function' || typeof query.listEvents !== 'function') return
    if (sessionCache == null || nowMs() - sessionCacheAt > 60_000) {
      try {
        const records = await query.listSessions()
        sessionCache = (Array.isArray(records) ? records : []).filter((record) => record?.header?.id)
        sessionCacheAt = nowMs()
      } catch {
        sessionCache = null
        return
      }
    }
    const pending = []
    for (const record of sessionCache) {
      const header = record.header
      if (header.origin === 'subagent') continue
      const known = lights.get(String(header.id))
      if (known?.scanned || known?.sawEvent) continue
      pending.push(header)
    }
    if (pending.length === 0) return
    /* newest sessions first: those are the ones a "recent" list would show */
    pending.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    for (const header of pending.slice(0, 4)) {
      const light = lightFor(header.id)
      if (header.cwd) light.cwd = header.cwd
      if (header.parentSession) light.parentSessionId = header.parentSession
      if (header.origin) light.origin = header.origin
      await scanSessionLight(header.id)
    }
  }

  const reconcile = () => {
    const agents = ctx.get('agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    const live = new Set()
    for (const agent of Array.isArray(list) ? list : []) {
      if (!agent?.id) continue
      live.add(String(agent.id))
      const light = lightFor(agent.id)
      /* TTL-guarded: cheap when the title is fresh, a real read when it expires. Also covers
         sessions whose title changed without a live event reaching us (restored, forked). */
      refreshTitle(light)
    }
    for (const [id, light] of lights) {
      if (light.running && !live.has(id)) {
        light.running = false
        if (light.state === STATE.RUNNING) setState(light, light.error ? STATE.ERROR : STATE.IDLE)
      }
      /* Only drop lights for sessions that are no longer live. A live-but-quiet session
         must stay: it is exactly what the "recently used" list surfaces. */
      if (
        !light.running &&
        light.state === STATE.IDLE &&
        !live.has(id) &&
        nowMs() - light.lastActivityAt > config.staleIdleMs
      ) {
        lights.delete(id)
      }
    }
  }

  /* A wait that was inferred from an event can only be ended by a later event, and a
     blocked question produces no further events until the human acts. So instead of a
     wall-clock guess, check the session log: a `tool/result` written after the ask means
     the card was answered, dismissed or timed out. Cheap because only waiting lights are
     checked, at most a few per pass. */
  const verifyWaiting = async () => {
    const query = ctx.get('sessionQuery')
    if (typeof query?.listEvents !== 'function') return
    const at = nowMs()
    const candidates = []
    for (const light of lights.values()) {
      const waiting = light.waiting
      if (!waiting || waiting.projected) continue
      if (typeof waiting.waitSeq !== 'number') continue
      /* Give the live path a moment first: it is instantaneous when the event arrives. */
      if (at - (waiting.since ?? at) < 15_000) continue
      if (at - (waiting.verifiedAt ?? 0) < 30_000) continue
      candidates.push(light)
      if (candidates.length >= 4) break
    }
    for (const light of candidates) {
      const waiting = light.waiting
      if (!waiting) continue
      waiting.verifiedAt = at
      try {
        const records = await query.listEvents(light.sessionId)
        let lastResult = -1
        for (const record of Array.isArray(records) ? records : []) {
          if (record?.type !== 'tool/result') continue
          const seq = typeof record.seq === 'number' ? record.seq : -1
          if (seq > lastResult) lastResult = seq
        }
        if (lastResult > waiting.waitSeq) {
          clearWaiting(light, 'result-seq')
          if (light.state === STATE.WAITING) setState(light, light.running ? STATE.RUNNING : STATE.IDLE)
        }
      } catch {
        /* best effort: keep the lamp red until another signal arrives */
      }
    }
  }

  /* The card and the tray lamp are child processes, so they can die on their own (a Windows
     sleep/resume, an Explorer restart, a start-up race with the web server). They used to be
     launched exactly once per plugin load, which means the user lost every status surface until
     the app restarted. This supervisor brings them back, but respects a deliberate dismissal. */
  const supervisor = { cardAt: 0, trayAt: 0, edgeAt: 0 }
  /* A handle can outlive its process when the exit notification never arrives (the child was
     killed from outside, or the runtime missed the reap). /state then keeps saying "running"
     while no window exists - and worse, the supervisor never relaunches anything. Ask the OS. */
  const handleAlive = (handle) => {
    const pid = Number(handle?.pid)
    if (!Number.isFinite(pid) || pid <= 0) return true
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  const ensureDesktopProcesses = () => {
    const at = nowMs()
    if (companion.handle && !handleAlive(companion.handle)) {
      try { companion.handle.terminate?.() } catch { /* already gone */ }
      companion.handle = null
      companion.error = 'the window process disappeared (supervisor will relaunch it)'
      companion.lastLaunchAt = 0
    }
    if (tray.handle && !handleAlive(tray.handle)) {
      try { tray.handle.terminate?.() } catch { /* already gone */ }
      tray.handle = null
      tray.lastLaunchAt = 0
    }
    if (edge.handle && !handleAlive(edge.handle)) {
      try { edge.handle.terminate?.() } catch { /* already gone */ }
      edge.handle = null
      edge.lastLaunchAt = 0
    }
    /* A child that stopped polling its own state endpoint is no longer useful even when the
       process is still around (a wedged UI thread paints nothing). 120 s of silence is far
       beyond a healthy card (it polls every second), so treating it as gone is safe. */
    for (const target of [companion, tray, edge]) {
      if (!target.handle || !target.seenAt) continue
      if (at - target.seenAt <= 120_000) continue
      try { target.handle.terminate?.() } catch { /* already gone */ }
      target.handle = null
      target.lastLaunchAt = 0
      target.error = 'the window stopped answering its state poll (supervisor will relaunch it)'
    }
    if (windowConfig.enabled !== false && !companion.handle && at - companion.closedAt > 10 * 60_000 && at >= supervisor.cardAt) {
      /* At most one attempt every 8s: a genuinely broken script must not spawn a process
         every tick, but a transient failure still recovers on its own. */
      supervisor.cardAt = at + 20_000
      companion.attempts = 0
      launchCompanion()
    }
    if (windowConfig.tray !== false && !tray.handle && at - tray.closedAt > 10 * 60_000 && at >= supervisor.trayAt) {
      supervisor.trayAt = at + 20_000
      tray.attempts = 0
      launchTray()
    }
    if (edgeAllowed() && !edge.handle && at - edge.closedAt > 10 * 60_000 && at >= supervisor.edgeAt) {
      supervisor.edgeAt = at + 20_000
      edge.attempts = 0
      launchEdge()
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        ensureDesktopProcesses()
        sweep()
          .then(() => seedPending())
          .catch(() => {})
        reconcile()
        refreshQuestionProjections().catch(() => {})
        verifyWaiting().catch(() => {})
      } catch {
        /* keep the timer alive */
      }
    }, config.reconcileMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  ctx.effect(() => {
    const boot = setTimeout(() => {
      sweep()
        .then(() => seedPending())
        .then(() => refreshQuestionProjections())
        .catch(() => {})
    }, 1500)
    if (typeof boot.unref === 'function') boot.unref()
    return () => clearTimeout(boot)
  })
}
