/**
 * The TUI application: owns one live Agent, folds its durable Session events
 * and transient assistant-stream frames into a transcript, and drives the
 * terminal through a prompt / modal loop.
 *
 * Everything the UI shows comes from the runtime, never from a parallel model:
 * `session/event` is the durable record (user turn, committed assistant message,
 * tool call and result), `agent/assistant-stream` is the live token feed, and
 * `agent/status` is the whole-agent lifecycle.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { describeToolCall, needsGap, renderItems, resultText } from './render.js'
import { stringWidth, truncate, wrapText } from './ansi.js'
import { compactTokens, cursorPosition, layoutInput, padTo } from './text.js'
import { exportFilename, exportMarkdown } from './export.js'

/** Diagnostics worth surfacing in the transcript rather than only the log. */
const NOTEWORTHY = /(error|warn|fatal|denied|failed|failure|cannot|unable|timeout)/i

/** A turn shorter than this finished while the user was still watching. */
const NOTIFY_AFTER_SECONDS = 10

/** Rows the input box may grow to before it scrolls internally. */
const MAX_INPUT_ROWS = 10

/** Pastes larger than this are confirmed before they land in the prompt. */
const PASTE_CONFIRM_CHARS = 4000

/** How many prompts the history keeps on disk. */
const HISTORY_LIMIT = 200

/** Where the prompt history lives between runs. */
function historyPath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'tui', 'history.json')
}

/** Prompt history from the last run, oldest first. */
function readHistory() {
  try {
    const parsed = JSON.parse(readFileSync(historyPath(), 'utf8'))
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string').slice(-HISTORY_LIMIT) : []
  } catch {
    return []
  }
}

/** Persist the history; a failure here must never disturb the session. */
function writeHistory(entries) {
  try {
    const file = historyPath()
    mkdirSync(dirname(file), { recursive: true })
    // Commands and repeats are noise when recalling a prompt next session.
    const kept = []
    for (const entry of entries) {
      if (entry.startsWith('/')) continue
      if (kept[kept.length - 1] === entry) continue
      kept.push(entry)
    }
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(kept.slice(-HISTORY_LIMIT)))
    renameSync(temporary, file)
  } catch {
    // History is a convenience, not state worth failing over.
  }
}

/** Moon-phase activity frames — quiet, single-cell, and distinct from the
 * spinner glyph most TUIs use. */
const MOON_FRAMES = ['◐', '◓', '◑', '◒']

/** Verbs the working line rotates through, by turn stage. */
const WORKING_VERBS = ['Thinking', 'Reasoning', 'Working', 'Checking', 'Reading']

import { toolCategory } from './theme.js'
import { PALETTE } from './theme.js'
import { installStderrRouter } from './diagnostics.js'

/** Slash commands the TUI implements itself, before delegating to the runtime. */
const LOCAL_COMMANDS = new Set(['help', 'quit', 'exit', 'new', 'model', 'resume', 'sessions', 'clear', 'thinking', 'cwd', 'cd', 'permission', 'export', 'notify'])

/** One-line help for each local command, shown in the `/` palette. */
const LOCAL_COMMAND_HELP = {
  help: 'show this help',
  new: 'start a fresh session',
  resume: 'pick a saved session',
  sessions: 'list saved sessions',
  model: 'pick a model, or set one explicitly',
  thinking: 'toggle full thinking output',
  cwd: 'print the working directory',
  cd: 'change the working directory',
  permission: 'switch the permission preset (sandbox + approval)',
  export: 'write this session to a Markdown file',
  notify: 'toggle the turn-end notification (bell / OSC 9)',
  clear: 'clear the transcript',
  quit: 'leave the TUI',
}

/** Presets the permission layer may define, in escalation order. */
const PERMISSION_PRESETS = ['read-only', 'workspace-write', 'danger-full-access']

/** One-line notes for each preset. */
const PRESET_NOTES = {
  'read-only': 'no writes; every escalation asks',
  'workspace-write': 'writes inside the workspace; outside asks',
  'danger-full-access': 'no sandbox; approval only where a tool insists',
}

/** Rows the `/` palette may occupy above the prompt. */
const PALETTE_ROWS = 8

/** Spinner frames for the running status line. */
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/** Status-line refresh period while a turn is running. */
const TICK_MS = 120

/**
 * One interactive terminal session over one Agent.
 */
export class TuiApp {
  /**
   * @param {object} options
   * @param {import('@deepseek-ai/cordis').Context} options.ctx
   * @param {object} options.terminal - Terminal instance
   * @param {object} options.style - palette
   * @param {object} options.startup - parsed CLI options
   * @param {NodeJS.WriteStream} options.err - diagnostics stream
   */
  constructor({ ctx, terminal, theme, startup, err, version }) {
    this.ctx = ctx
    this.term = terminal
    this.theme = theme
    this.version = version ?? ''
    this.toolCount = 0
    this.contextLimit = undefined
    this.workingVerb = 'Thinking'
    this.startup = startup
    this.err = err
    /** Committed conversation items. */
    this.items = []
    /** How many items are already on screen. */
    this.printed = 0
    /** Streaming assistant text and reasoning for the current attempt. */
    this.liveText = ''
    this.liveReasoning = ''
    /** Tool calls whose result has not arrived yet. */
    this.pendingTools = []
    /** Whole-agent lifecycle. */
    this.running = false
    this.turnStartedAt = null
    this.spinner = 0
    this.tickTimer = null
    /** Input line state. */
    this.input = { buffer: '', cursor: 0 }
    this.history = readHistory()
    this.historyIndex = -1
    this.historyDraft = ''
    /** Active modal (menu / text prompt), or null. */
    this.modal = null
    /** Last Ctrl+C press timestamp, for the double-press quit. */
    this.lastInterrupt = 0
    /** Token accounting accumulated from stream usage chunks. */
    this.usage = { input: 0, output: 0, cached: 0 }
    /** True while a full-screen reprint is pending. */
    this.needsReset = false
    /** Coalesced render scheduling. */
    this.renderPending = false
    this.closed = false
    this.handle = null
    this.agent = null
    this.unsubscribe = []
    this.showThinking = false
    /** Keys that arrived before the composition finished booting. */
    this.ready = false
    this.queuedKeys = []
    /** User messages this UI already rendered optimistically. */
    this.optimisticUsers = 0
    /** Diagnostics coalesced from stderr before they become a notice. */
    this.pendingDiagnostics = []
    this.seenDiagnostics = new Set()
    /** Highlighted row of the `/` completion palette. */
    this.paletteIndex = 0
    /** Escape hid the palette for the current draft. */
    this.paletteDismissed = false
    /** Announce a finished turn with a bell and an OSC 9 notification. */
    this.notify = true
    /** Wall clock, for the "this turn took a while" heuristic. */
    this.turnEndedAt = null
    /** Models advertised by the current route, for `/model` completion. */
    this.modelCatalog = []
    this.diagnosticTimer = null
    this.restoreStderr = undefined
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** Boot: resolve the composition, open or resume a Session, and start the UI. */
  async start() {
    await this.ctx.get('loader')?.await()
    const agents = this.ctx.get('agents')
    const defaultModel = this.ctx.get('agentDefaultModel')
    if (agents === undefined || defaultModel === undefined) {
      throw new Error('dsh-tui: the profile must compose dsh-base (agents and agentDefaultModel are missing)')
    }
    this.agents = agents
    this.defaultModel = defaultModel
    this.selection = defaultModel.currentSelection()
    if (this.startup.model) this.selection = { ...this.selection, model: this.startup.model }
    if (this.startup.provider) this.selection = { ...this.selection, provider: this.startup.provider }
    if (this.startup.effort) this.selection = { ...this.selection, reasoningEffort: this.startup.effort }
    this.cwd = await this.resolveCwd()

    this.term.start({
      onKey: (event) => this.onKey(event),
      onResize: () => { this.needsReset = true; this.scheduleRender() },
    })
    // From here on the screen belongs to the renderer: plugin logs and
    // warnings become transcript notices instead of corrupting rows.
    this.restoreStderr = installStderrRouter((text) => this.onDiagnostic(text))

    // `--continue` means "the session I was last in, here", so resolve it
    // before deciding whether this is a new or resumed session.
    if (this.startup.continue === true && this.startup.resume === undefined) {
      this.startup.resume = await this.mostRecentSession()
    }
    this.sessionId = this.startup.resume ?? `session-${randomUUID()}`
    this.pushWelcome()
    await this.openSession({ sessionId: this.sessionId, resume: this.startup.resume })
    this.render(true)
    this.installProcessHandlers()
    this.ready = true
    const queued = this.queuedKeys
    this.queuedKeys = []
    for (const event of queued) this.onKey(event)
  }

  /**
   * The newest persisted session recorded for this working directory.
   * @returns {Promise<string | undefined>}
   */
  async mostRecentSession() {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return undefined
    try {
      const records = await query.listSessions()
      const here = records.filter((record) => record.header?.cwd === undefined || record.header.cwd === this.cwd)
      const pool = here.length > 0 ? here : records
      const newest = [...pool].sort((left, right) => (right.header?.createdAt ?? 0) - (left.header?.createdAt ?? 0))[0]
      return newest?.header?.id
    } catch {
      return undefined
    }
  }

  /** The launch hero for a fresh Session, or a one-line marker when resuming. */
  pushWelcome() {
    if (this.sessionId !== undefined && this.ctx.get('sessionQuery') !== undefined && this.startup.resume !== undefined) {
      this.push({ kind: 'notice', tone: 'info', text: `resumed ${this.sessionId}` })
      return
    }
    this.push({
      kind: 'hero',
      version: this.version,
      model: `${this.selection.model}${this.selection.reasoningEffort === undefined ? '' : ` · ${this.selection.reasoningEffort}`}`,
      tagline: '从这里开始 · 直接输入任务，或 /help 看命令',
      tip: `会话 ${this.sessionId}`,
    })
  }

  /**
   * Read the numbers the chrome shows: how many tools this profile offers and
   * how large the selected route's context window is.
   */
  async hydrateContext() {
    try {
      this.toolCount = this.ctx.get('tools')?.getAll(this.agent).length ?? 0
    } catch {
      this.toolCount = 0
    }
    const llm = this.ctx.get('llm')
    const model = this.currentModel ?? this.selection
    const resolve = llm === undefined
      ? undefined
      : (llm.resolveModelInfo ?? llm.resolveModel)
    if (llm !== undefined && typeof resolve === 'function') {
      try {
        const info = await resolve.call(llm, model.provider, model.model)
        this.contextLimit = info?.context?.contextWindow
      } catch {
        // Some adapters resolve any id; the catalog is the second opinion.
        this.contextLimit = undefined
      }
      const advertised = await this.listModels(model.provider)
      if (advertised.length > 0 && !advertised.some((entry) => entry.id === model.model)) {
        this.push({
          kind: 'notice',
          tone: 'error',
          text: `model "${model.model}" is not in the advertised catalog for ${model.provider} — use /model to pick one: ${advertised.map((entry) => entry.id).join(', ')}`,
        })
        this.scheduleRender()
      }
    }
    this.scheduleRender()
  }

  /** Absolute execution-world working directory for a new Session. */
  async resolveCwd() {
    const fs = this.ctx.get('fs')
    if (fs === undefined) return process.cwd()
    try {
      return fs.processPath(await fs.resolve('.'))
    } catch {
      return process.cwd()
    }
  }

  /**
   * Create or resume the Agent this UI drives.
   * @param {{resume?: string}} options
   */
  async openSession({ sessionId, resume }) {
    const agents = this.agents
    const setup = (agentCtx, agent) => {
      installModelSelection(agentCtx)
      if (resume === undefined) return
      const previous = agent.model.current()
      const configured = { ...this.selection }
      if (configured.reasoningEffort === undefined && previous !== undefined
        && previous.provider === configured.provider && previous.model === configured.model
        && previous.reasoningEffort !== undefined) {
        configured.reasoningEffort = previous.reasoningEffort
      }
      agent.model.select(configured)
    }
    if (resume === undefined) {
      this.handle = await agents.create({
        sessionId,
        meta: { cwd: this.cwd },
        agentOptions: { ...this.selection },
        setup,
      })
    } else {
      this.handle = await agents.resume({
        resumeSessionId: resume,
        agentOptions: { ...this.selection },
        setup,
      })
    }
    this.agent = this.handle.agent
    this.attach(this.agent)
    if (resume !== undefined) await this.replayHistory(resume)
    if (process.env.DSH_TUI_DEBUG !== undefined) {
      try {
        const tools = this.ctx.get('tools')?.getAll(this.agent) ?? []
        this.err.write(`[debug] ${tools.length} tools: ${tools.map((tool) => tool.name).join(', ')}\n`)
      } catch (error) {
        this.err.write(`[debug] tool listing failed: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    }
    if (this.startup.permissionMode !== undefined) {
      const presets = this.ctx.get('permissionPresets')
      if (presets === undefined) throw new Error('dsh-tui: --permission-mode requires the permissionPresets service')
      presets.resolve(this.startup.permissionMode)
      presets.set(this.agent.session, this.startup.permissionMode)
    }
    const model = this.agent.model.current() ?? this.selection
    this.currentModel = model
    void this.hydrateContext()
  }

  /**
   * Rebuild the transcript from a resumed session's durable log, so continuing a
   * conversation shows what the model already knows.
   * @param {string} sessionId
   */
  async replayHistory(sessionId) {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return
    let events = []
    try {
      events = (await query.readSession(sessionId)).events
    } catch {
      return
    }
    // Only the newest reasoning block survives replay; older thinking is noise.
    let lastAssistant = -1
    events.forEach((event, index) => { if (event.type === 'assistant/message') lastAssistant = index })
    const pending = []
    const flushTools = () => {
      for (const tool of pending) this.push({ kind: 'tool', name: tool.name, summary: tool.summary, detail: tool.detail, status: 'error', result: '', error: 'no recorded result' })
      pending.length = 0
    }
    for (const [index, event] of events.entries()) {
      switch (event.type) {
        case 'user/message': {
          if (event.data.source?.kind !== 'user') break
          const text = extractTextContent(event.data.content ?? []).trim()
          if (text !== '') this.push({ kind: 'user', text })
          break
        }
        case 'assistant/message': {
          if (index === lastAssistant) {
            const reasoning = reasoningText(event.data.message.content)
            if (reasoning !== '') this.push({ kind: 'reasoning', text: reasoning, expanded: false })
          }
          const text = extractTextContent(event.data.message.content).trim()
          if (text !== '') this.push({ kind: 'assistant', text })
          break
        }
        case 'tool/call': {
          const { summary, detail } = describeToolCall(event.data.name, event.data.arguments)
          pending.push({ callId: event.data.callId, name: event.data.name, summary, detail })
          break
        }
        case 'tool/result': {
          const callId = event.data.message?.toolCallId
          const position = pending.findIndex((tool) => tool.callId === callId)
          const tool = position === -1 ? undefined : pending.splice(position, 1)[0]
          if (tool === undefined) break
          const failed = event.data.message?.isError === true
          this.push({
            kind: 'tool',
            name: tool.name,
            summary: tool.summary,
            detail: tool.detail,
            status: failed ? 'error' : 'ok',
            result: resultText(event.data.message?.content),
            error: failed ? (event.data.error?.reason ?? event.data.error?.code ?? 'failed') : undefined,
          })
          break
        }
        default:
          break
      }
    }
    flushTools()
    this.optimisticUsers = 0
  }

  /** Drop every subscription this UI installed. */
  detach() {
    if (process.env.DSH_TUI_DEBUG !== undefined) {
      this.onDiagnostic(`[leak] detaching subs=${this.unsubscribe.length}\n`)
    }
    for (const off of this.unsubscribe) off()
    this.unsubscribe = []
  }

  /** Subscribe to this Agent's live and durable channels. */
  attach(agent) {
    this.detach()
    this.unsubscribe.push(agent.ctx.on('session/event', (session, event) => {
      if (session === agent.session) this.onSessionEvent(event)
    }))
    this.unsubscribe.push(this.ctx.on('agent/assistant-stream', (payload) => {
      if (process.env.DSH_TUI_DEBUG) this.err.write(`[debug] stream ${payload.frame.type} ${payload.frame.chunk?.type ?? ''}\n`)
      if (payload.agent === agent) this.onStream(payload.frame)
    }))
    this.unsubscribe.push(agent.ctx.on('agent/status', (payload) => {
      if (payload.agent === agent) this.onStatus(payload.status)
    }))
    this.unsubscribe.push(this.ctx.on('agent/error', ({ agent: subject, error }) => {
      if (subject !== agent) return
      this.push({ kind: 'notice', tone: 'error', text: `error: ${error instanceof Error ? error.message : String(error)}` })
      this.scheduleRender()
    }))
    if (process.env.DSH_TUI_DEBUG !== undefined) {
      this.onDiagnostic(`[leak] attached subs=${this.unsubscribe.length}\n`)
    }
  }

  /** Leave the terminal and release the runtime handle. */
  async shutdown(code = 0) {
    if (this.closed) return
    this.closed = true
    this.restoreStderr?.()
    this.restoreStderr = undefined
    if (this.tickTimer !== null) { clearInterval(this.tickTimer); this.tickTimer = null }
    this.detach()
    try {
      if (this.agent !== undefined && this.agent !== null) {
        await this.ctx.get('sessions')?.flush(this.agent.session)
      }
    } catch (error) {
      this.err.write(`dsh-tui: flush failed: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    try {
      await this.handle?.dispose()
    } catch { /* disposal is best-effort on the way out */ }
    this.term.close()
    this.ctx.get('appExit')?.(code)
  }

  /** Restore the terminal on fatal signals, then exit. */
  installProcessHandlers() {
    const bail = (signal) => {
      void this.shutdown(0).finally(() => {
        this.err.write(`\ndsh-tui: ${signal}\n`)
        process.exit(signal === 'SIGINT' ? 130 : 0)
      })
    }
    process.once('SIGINT', () => bail('SIGINT'))
    process.once('SIGTERM', () => bail('SIGTERM'))
    process.once('uncaughtException', (error) => {
      this.term.close()
      this.err.write(`dsh-tui: fatal: ${error?.stack ?? error}\n`)
      process.exit(1)
    })
  }

  // ── runtime events ───────────────────────────────────────────────────────

  /** Fold one durable Session event into the transcript. */
  onSessionEvent(event) {
    switch (event.type) {
      case 'turn/start':
        this.turnStartedAt = Date.now()
        break
      case 'user/message': {
        // Only a real human prompt belongs in the transcript; synthetic context
        // (file-change notices, skill bodies, goal rounds) stays invisible.
        if (event.data.source?.kind !== 'user') break
        const text = extractTextContent(event.data.content ?? []).trim()
        if (text === '') break
        if (this.optimisticUsers > 0) { this.optimisticUsers -= 1; break }
        this.push({ kind: 'user', text })
        break
      }
      case 'assistant/message': {
        const { message, usage } = event.data
        if (usage !== undefined) this.addUsage(usage)
        const reasoning = reasoningText(message.content)
        if (reasoning !== '') this.push({ kind: 'reasoning', text: reasoning, expanded: this.showThinking })
        const text = extractTextContent(message.content).trim()
        if (text !== '') this.push({ kind: 'assistant', text })
        this.liveText = ''
        this.liveReasoning = ''
        break
      }
      case 'tool/call': {
        const { callId, name, arguments: raw } = event.data
        const { summary, detail } = describeToolCall(name, raw)
        this.pendingTools.push({ callId, name, summary, detail, status: 'running' })
        break
      }
      case 'tool/result': {
        const callId = event.data.message?.toolCallId
        const index = this.pendingTools.findIndex((tool) => tool.callId === callId)
        const pending = index === -1 ? undefined : this.pendingTools.splice(index, 1)[0]
        const failed = event.data.message?.isError === true
        this.push({
          kind: 'tool',
          name: pending?.name ?? 'tool',
          summary: pending?.summary ?? '',
          detail: pending?.detail ?? '',
          status: failed ? 'error' : 'ok',
          result: resultText(event.data.message?.content),
          error: failed ? (event.data.error?.reason ?? event.data.error?.code ?? 'failed') : undefined,
        })
        break
      }
      case 'turn/end': {
        const reason = event.data.reason
        if (reason?.kind === 'error') {
          this.push({ kind: 'notice', tone: 'error', text: `${reason.error?.code ?? 'error'}: ${reason.error?.message ?? ''}` })
        } else if (reason?.kind === 'aborted') {
          this.push({ kind: 'notice', tone: 'info', text: 'turn cancelled' })
        } else if (reason?.kind === 'max-tokens') {
          this.push({ kind: 'notice', tone: 'info', text: 'output token limit reached' })
        } else if (reason?.kind === 'blocked') {
          this.push({ kind: 'notice', tone: 'error', text: 'turn blocked' })
        } else if (reason?.kind === 'interrupted') {
          this.push({ kind: 'notice', tone: 'info', text: 'previous turn was interrupted; continuing' })
        }
        // Only a real answer is worth pulling the user back to the terminal; a
        // cancelled or failed turn is something they already know about.
        if (reason?.kind === 'completed') this.announceTurnEnd()
        this.turnStartedAt = null
        this.liveText = ''
        this.liveReasoning = ''
        for (const tool of this.pendingTools) {
          this.push({ kind: 'tool', name: tool.name, summary: tool.summary, detail: tool.detail, status: 'error', result: '', error: 'interrupted before the result' })
        }
        this.pendingTools = []
        break
      }
      default:
        break
    }
    this.scheduleRender()
  }

  /** Fold one transient assistant-stream frame. */
  onStream(frame) {
    if (frame.type === 'start') {
      this.liveText = ''
      this.liveReasoning = ''
      this.scheduleRender()
      return
    }
    if (frame.type === 'end') {
      this.scheduleRender()
      return
    }
    const chunk = frame.chunk
    switch (chunk.type) {
      case 'text-delta':
        this.liveText += chunk.text
        break
      case 'reasoning-delta':
        this.liveReasoning += chunk.text
        break
      case 'block-start':
        if (chunk.blockType === 'text') this.liveText = ''
        if (chunk.blockType === 'reasoning') this.liveReasoning = ''
        break
      case 'usage':
        this.addUsage(chunk.usage)
        break
      default:
        break
    }
    this.scheduleRender()
  }

  /** Track the whole-agent lifecycle. */
  onStatus(status) {
    const wasRunning = this.running
    this.running = status === 'running'
    if (this.running && !wasRunning) {
      this.turnStartedAt = this.turnStartedAt ?? Date.now()
      this.startTicker()
    }
    if (!this.running) {
      this.turnStartedAt = null
      this.stopTicker()
    }
    this.scheduleRender()
  }

  /**
   * A long turn usually means the user looked away: ring the terminal bell and
   * emit an OSC 9 notification that terminal emulators surface natively.
   * @param {number} [now] - injected clock, for tests
   */
  announceTurnEnd(now = Date.now()) {
    const startedAt = this.turnStartedAt
    if (!this.notify || startedAt === null || startedAt === undefined) return false
    const seconds = Math.max(0, Math.round((now - startedAt) / 1000))
    if (seconds < NOTIFY_AFTER_SECONDS) return false
    const text = `dsh-tui: turn finished in ${seconds}s`
    this.term.write(`\x07\x1b]9;${text}\x07`)
    return true
  }

  /**
   * Track token accounting. Input tokens describe one request's context, so the
   * latest value is the live context size; output tokens are per response and
   * accumulate across the session.
   * @param {object} usage
   */
  addUsage(usage) {
    // Requests re-send the whole conversation, so the largest input seen is the
    // session's real context pressure; a provider that reports deltas still
    // yields a sane peak this way.
    if (typeof usage?.inputTokens === 'number') this.usage.input = Math.max(this.usage.input, usage.inputTokens)
    if (typeof usage?.outputTokens === 'number') this.usage.output += usage.outputTokens
  }

  startTicker() {
    if (this.tickTimer !== null) return
    this.tickTimer = setInterval(() => {
      this.spinner = (this.spinner + 1) % SPINNER.length
      this.scheduleRender()
    }, TICK_MS)
    this.tickTimer.unref?.()
  }

  stopTicker() {
    if (this.tickTimer === null) return
    clearInterval(this.tickTimer)
    this.tickTimer = null
  }

  /**
   * A diagnostic written to stderr while the TUI owns the screen: keep the
   * text, but as a transcript line rather than a raw write.
   * @param {string} text
   */
  onDiagnostic(text) {
    const lines = String(text).split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '')
    if (lines.length === 0) return
    // Everything lands in the log; only something that reads like a problem is
    // worth interrupting the transcript for.
    this.appendDiagnosticLog(lines)
    const notable = lines.filter((line) => NOTEWORTHY.test(line) && !this.seenDiagnostics.has(line))
    if (notable.length === 0) return
    for (const line of notable) this.seenDiagnostics.add(line)
    this.push({ kind: 'notice', tone: 'info', text: notable.join('\n') })
    this.scheduleRender()
  }

  /** Append raw diagnostics to the surface's own log file. */
  appendDiagnosticLog(lines) {
    try {
      const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
      const directory = join(home, 'logs')
      mkdirSync(directory, { recursive: true })
      this.logPath = this.logPath ?? join(directory, 'tui.log')
      appendFileSync(this.logPath, lines.map((line) => `${new Date().toISOString()} ${line}`).join('\n') + '\n')
    } catch {
      // Losing a log line must never take the UI down.
    }
  }

  /** Append one committed item. */
  push(item) {
    this.items.push(item)
  }

  // ── rendering ────────────────────────────────────────────────────────────

  scheduleRender() {
    if (this.renderPending || this.closed) return
    this.renderPending = true
    setImmediate(() => {
      this.renderPending = false
      if (!this.closed) this.render()
    })
  }

  /**
   * Paint the screen: committed transcript above, chrome pinned to the bottom.
   * @param {boolean} [reset] - reprint the whole transcript
   */
  render(reset = false) {
    const width = this.term.columns
    if (reset || this.needsReset) {
      this.needsReset = false
      this.term.reset(renderItems(this.items, width, this.theme))
      this.printed = this.items.length
    } else if (this.items.length > this.printed) {
      const fresh = this.items.slice(this.printed)
      const lines = []
      let previous = this.printed > 0 ? this.items[this.printed - 1] : undefined
      for (const item of fresh) {
        const block = renderItems([item], width, this.theme)
        if (block.length === 0) continue
        if (previous !== undefined && needsGap(previous, item)) lines.push('')
        lines.push(...block)
        previous = item
      }
      this.term.commit(lines)
      this.printed = this.items.length
    }
    const { lines, cursor } = this.liveRegion(width)
    this.term.flush(lines, cursor)
  }

  /**
   * The bottom chrome: working line, context bar, then either the prompt box or
   * the active modal. Nothing here is committed, so it repaints every frame.
   * @param {number} width
   * @returns {{lines: string[], cursor: {row: number, col: number}}}
   */
  liveRegion(width) {
    const theme = this.theme
    const maxRows = this.term.rows - 1
    const chrome = this.modal !== null ? this.renderModal(width) : this.renderPromptBlock(width, maxRows)
    const body = []

    if (this.modal === null) {
      // Thinking tail: enough to read the current line of reasoning, not enough
      // to push the prompt off the screen.
      if (this.liveReasoning !== '') {
        const rows = wrapText(this.liveReasoning.trimEnd(), Math.max(8, width - 4))
        const tail = rows.slice(-4)
        tail.forEach((row, index) => {
          const glyph = index === 0 ? theme.fg(PALETTE.merged)('✻') : ' '
          body.push(`  ${glyph} ${theme.fg(PALETTE.inactive)(truncate(row, width - 4))}`)
        })
      }
      // Streaming answer: same flush-left register the committed message will
      // take, so the hand-off does not jump sideways.
      if (this.liveText !== '') {
        const rows = wrapText(this.liveText.trimEnd(), Math.max(8, width - 2))
        for (const row of rows.slice(-10)) body.push(` ${row}`)
      }
      // Tool calls in flight, the way their settled cards will read.
      for (const tool of this.pendingTools) {
        const category = toolCategory(tool.name)
        const head = `${theme.fg(PALETTE.warning)('●')} ${theme.fg(category.name)(theme.bold(tool.name))}`
        const room = Math.max(8, width - 4 - stringWidth(tool.name))
        body.push(`${head} ${theme.fg(PALETTE.text)(truncate(tool.summary ?? '', room))}`)
      }
      const working = this.renderWorking(width)
      if (working !== '') body.push(working)
      const palette = this.renderPalette(width)
      if (palette.length > 0) body.push(...palette)
      body.push(this.renderContextBar(width))
    }

    const budget = Math.max(0, maxRows - chrome.lines.length)
    const trimmed = body.length > budget ? body.slice(body.length - budget) : body
    const lines = [...trimmed, ...chrome.lines]
    const overflow = lines.length - maxRows
    const final = overflow > 0 ? lines.slice(overflow) : lines
    const cursorRow = final.length - chrome.lines.length + chrome.cursorRow
    return {
      lines: final,
      cursor: {
        row: Math.max(0, Math.min(cursorRow, final.length - 1)),
        col: Math.max(0, Math.min(chrome.cursorCol, width - 1)),
      },
    }
  }

  /** `◐ Working · 12s · 1.2k tok` while a turn is in flight, else ''. */
  renderWorking(width) {
    if (!this.running) return ''
    const theme = this.theme
    const elapsed = this.turnStartedAt === null ? 0 : Math.max(0, Math.round((Date.now() - this.turnStartedAt) / 1000))
    const verb = this.workingVerb ?? 'Working'
    const parts = [
      `${theme.fg(PALETTE.warning)(MOON_FRAMES[this.spinner % MOON_FRAMES.length])} ${theme.fg(PALETTE.accent)(verb)}`,
      theme.fg(PALETTE.subtle)(`${elapsed}s`),
    ]
    if (this.usage.output > 0) parts.push(theme.fg(PALETTE.subtle)(`↓${compactTokens(this.usage.output)}`))
    if (this.pendingTools.length > 0) parts.push(theme.fg(PALETTE.subtle)(`${this.pendingTools.length} tool${this.pendingTools.length === 1 ? '' : 's'}`))
    return truncate(parts.join(theme.fg(PALETTE.subtle)(' · ')), width)
  }

  /**
   * The prompt: two rules with the caret line between them, plus a footer.
   * Upstream draws no side rails and no placeholder — the rules alone frame it.
   * @param {number} width
   * @returns {{lines: string[], cursorRow: number, cursorCol: number}}
   */
  renderPromptBlock(width, maxRows) {
    const theme = this.theme
    const border = this.running ? PALETTE.promptBorderShimmer : PALETTE.promptBorder
    const paint = theme.fg(border)
    // Narrow terminals lose the outer margin before they lose the frame.
    const margin = width >= 40 ? 2 : 0
    const boxWidth = Math.max(10, width - margin * 2)
    const textWidth = Math.max(4, boxWidth - 3)
    const all = layoutInput(this.input.buffer, textWidth)
    const position = cursorPosition(all, this.input.cursor)
    // The prompt is the one thing that must stay on screen: when a long draft
    // would overflow, scroll the draft instead of dropping the frame around it.
    // The draft gets its own ceiling: a pasted document must not swallow the
    // transcript and the status bars whole.
    const room = Math.max(1, Math.min((maxRows ?? this.term.rows) - 3, MAX_INPUT_ROWS))
    let visible = all
    let cursorRow = position.row
    if (all.length > room) {
      const first = Math.max(0, Math.min(all.length - room, position.row - room + 1))
      visible = all.slice(first, first + room)
      cursorRow = position.row - first
    }
    const caret = this.running ? '…' : '❯'
    const indent = ' '.repeat(margin)
    const lines = [`${indent}${paint(`╭${'─'.repeat(boxWidth - 2)}╮`)}`]
    visible.forEach((row, index) => {
      const head = index === 0 && cursorRow === 0 ? `${theme.fg(PALETTE.accent)(caret)} ` : '  '
      const last = index === visible.length - 1
      const icon = last ? theme.fg(PALETTE.subtle)('⛶') : ' '
      lines.push(`${indent}${padTo(`${head}${row.text}`, boxWidth - 1)}${icon}`)
    })
    lines.push(`${indent}${paint(`╰${'─'.repeat(boxWidth - 2)}╯`)}`)
    lines.push(this.renderFooter(width))
    return { lines, cursorRow: 1 + cursorRow, cursorCol: margin + 2 + position.col }
  }

  /** `model · effort · directory` under the box, one recessive register. */
  renderFooter(width) {
    const theme = this.theme
    const model = this.currentModel?.model ?? this.selection?.model ?? ''
    const effort = this.currentModel?.reasoningEffort ?? 'auto'
    const where = this.cwd === undefined ? '' : this.cwd.replace(`${process.env.HOME ?? ''}/`, '')
    const value = theme.fg(PALETTE.inactiveShimmer)
    const dot = theme.fg(PALETTE.inactive)(' · ')
    return truncate(`  ${value(model)}${dot}${value(effort)}${dot}${value(where)}`, width)
  }

  /** Every command the prompt can offer, local ones first. */
  commandCatalog() {
    const items = [...LOCAL_COMMANDS]
      .filter((name) => name !== 'exit')
      .map((name) => ({ name, description: LOCAL_COMMAND_HELP[name] ?? '' }))
    const commands = this.ctx.get('commands')
    if (commands !== undefined && this.agent !== undefined && this.agent !== null) {
      try {
        for (const descriptor of commands.list(this.agent)) {
          if (!items.some((item) => item.name === descriptor.name)) {
            items.push({ name: descriptor.name, description: descriptor.description })
          }
        }
      } catch {
        // A command registry that cannot list is not worth failing a keystroke.
      }
    }
    return items
  }

  /**
   * What `/` should offer for the current draft: command names while the line
   * is still a bare prefix, model ids once `/model ` has begun.
   * @returns {{label: string, description: string, insert: string}[]}
   */
  paletteItems() {
    const buffer = this.input.buffer
    if (this.paletteDismissed || !buffer.startsWith('/') || buffer.includes('\n')) return []
    const body = buffer.slice(1)
    const space = body.indexOf(' ')
    if (space === -1) {
      const prefix = body.toLowerCase()
      return this.commandCatalog()
        .filter((item) => item.name.startsWith(prefix))
        .map((item) => ({ label: `/${item.name}`, description: item.description, insert: `/${item.name} ` }))
    }
    const name = body.slice(0, space)
    const argument = body.slice(space + 1)
    if (name === 'model' && !argument.includes(' ')) {
      // A model id is often recognised by a fragment ("v4pro"), not the prefix.
      return this.modelCatalog
        .filter((entry) => entry.id.includes(argument) || entry.name.toLowerCase().includes(argument.toLowerCase()))
        .map((entry) => ({
          label: entry.id,
          description: entry.name === entry.id ? '' : entry.name,
          insert: `/model ${entry.id}`,
        }))
    }
    return []
  }

  /** Draw the palette above the prompt; empty when there is nothing to offer. */
  renderPalette(width) {
    const items = this.paletteItems()
    if (items.length === 0) return []
    const theme = this.theme
    this.paletteIndex = Math.max(0, Math.min(this.paletteIndex ?? 0, items.length - 1))
    // Window around the highlight so a long list still fits.
    const start = Math.max(0, Math.min(this.paletteIndex - Math.floor(PALETTE_ROWS / 2), items.length - PALETTE_ROWS))
    const visible = items.slice(start, start + PALETTE_ROWS)
    const lines = []
    visible.forEach((item, offset) => {
      const index = start + offset
      const active = index === this.paletteIndex
      const mark = active ? theme.fg(PALETTE.accent)('❯') : ' '
      const name = active ? theme.bold(item.label) : item.label
      const room = Math.max(6, width - stringWidth(item.label) - 8)
      const description = item.description === '' ? '' : ` ${theme.fg(PALETTE.subtle)(truncate(item.description, room))}`
      lines.push(`${mark} ${name}${description}`)
    })
    if (items.length > visible.length) {
      lines.push(theme.fg(PALETTE.subtle)(`  ${items.length - visible.length} more — keep typing`))
    }
    return lines
  }

  /** Replace the draft with the highlighted palette entry. */
  acceptPalette() {
    const items = this.paletteItems()
    const index = Math.max(0, Math.min(this.paletteIndex ?? 0, items.length - 1))
    const item = items[index]
    if (item === undefined) return false
    this.input.buffer = item.insert
    this.input.cursor = this.input.buffer.length
    this.paletteIndex = 0
    if (item.insert.startsWith('/model ') && (this.modelCatalog ?? []).length === 0) void this.loadModelCatalog()
    this.scheduleRender()
    return true
  }

  /** Fetch the model catalogue once, for `/model` completion and the picker. */
  async loadModelCatalog() {
    const model = this.currentModel ?? this.selection
    this.modelCatalog = await this.listModels(model?.provider)
    this.scheduleRender()
  }

  /** Context pressure: a filled track plus the numbers, in one row. */
  renderContextBar(width) {
    const theme = this.theme
    const used = this.usage.input
    const limit = this.contextLimit ?? 0
    const cells = 10
    const ratio = limit > 0 ? Math.min(1, used / limit) : 0
    const filled = Math.round(ratio * cells)
    const track = theme.mode === 'none'
      ? `${'▰'.repeat(filled)}${'▱'.repeat(cells - filled)}`
      : `${theme.bg(PALETTE.barFill)(' '.repeat(filled))}${theme.bg(PALETTE.barTrack)(' '.repeat(cells - filled))}`
    const parts = [`  ${track}`, theme.fg(PALETTE.inactiveShimmer)(limit > 0 ? `${compactTokens(used)}/${compactTokens(limit)}` : compactTokens(used))]
    if (limit > 0) parts.push(theme.fg(PALETTE.inactive)(`${(ratio * 100).toFixed(ratio < 0.01 && ratio > 0 ? 1 : 0)}%`))
    if (this.toolCount > 0) parts.push(theme.fg(PALETTE.subtle)(`tools ${this.toolCount}`))
    return truncate(parts.join(theme.fg(PALETTE.subtle)(' · ')), width)
  }

  /**
   * The active modal, also boxed so it reads as a pane over the prompt.
   * @param {number} width
   * @returns {{lines: string[], cursorRow: number, cursorCol: number}}
   */
  renderModal(width) {
    const theme = this.theme
    const modal = this.modal
    const paint = theme.fg(PALETTE.permission)
    const inner = Math.max(10, width - 2)
    const content = []
    if (modal.kind === 'text') {
      content.push(`  ${theme.bold(modal.title)}`)
      if (modal.detail) {
        for (const row of wrapText(modal.detail, inner - 4)) content.push(`  ${theme.fg(PALETTE.inactive)(row)}`)
      }
      for (const row of layoutInput(modal.value, Math.max(8, inner - 4))) content.push(`  ${row.text}`)
      content.push(theme.fg(PALETTE.subtle)('  enter confirm · esc cancel'))
    } else {
      content.push(`  ${theme.bold(modal.title)}`)
      if (modal.detail) {
        for (const row of wrapText(modal.detail, inner - 4)) content.push(`  ${theme.fg(PALETTE.inactive)(row)}`)
      }
      modal.options.forEach((option, index) => {
        const active = index === modal.index
        const line = `${active ? theme.fg(PALETTE.accent)('❯') : ' '} ${theme.fg(PALETTE.subtle)(`${index + 1}.`)} ${active ? theme.bold(option.label) : option.label}${option.description ? ` ${theme.fg(PALETTE.subtle)(truncate(option.description, Math.max(6, inner - option.label.length - 8)))}` : ''}`
        content.push(line)
      })
      content.push(theme.fg(PALETTE.subtle)(`  ${modal.multiSelect === true ? '↑↓ move · space toggle · enter · esc' : '↑↓ move · enter select · esc'}`))
    }
    const lines = [paint(`╭${'─'.repeat(inner)}╮`)]
    // Clamp before padding: a row that wrapped one cell too wide would push the
    // right border onto the next line and smear the whole pane.
    for (const row of content) lines.push(`${paint('│')} ${padTo(truncate(row, inner - 2), inner - 2)} ${paint('│')}`)
    lines.push(paint(`╰${'─'.repeat(inner)}╯`))
    return { lines, cursorRow: lines.length - 2, cursorCol: 2 }
  }

  // ── input ────────────────────────────────────────────────────────────────

  /** Route one decoded key event. */
  onKey(event) {
    if (!this.ready) {
      this.queuedKeys.push(event)
      return
    }
    if (this.modal !== null) {
      this.onModalKey(event)
      return
    }
    // The `/` palette owns the arrows and Tab while it is open, so a command
    // prefix never fights prompt history.
    if (this.paletteItems().length > 0) {
      if (event.type === 'key') {
        if (event.name === 'up' || event.name === 'down') {
          const count = this.paletteItems().length
          const step = event.name === 'up' ? -1 : 1
          this.paletteIndex = (this.paletteIndex + step + count) % count
          this.scheduleRender()
          return
        }
        if (event.name === 'tab') {
          this.acceptPalette()
          return
        }
        if (event.name === 'escape') {
          this.paletteDismissed = true
          this.scheduleRender()
          return
        }
        // Enter on a complete command runs it; on a partial one it completes.
        // Otherwise typing `/quit` and pressing return would never quit.
        if (event.name === 'enter' && event.alt !== true && !this.input.buffer.includes(' ')) {
          const items = this.paletteItems()
          const exact = items.some((item) => item.label === this.input.buffer || item.insert.trimEnd() === this.input.buffer)
          if (!exact) {
            this.acceptPalette()
            return
          }
        }
      }
    }
    if (event.type === 'paste') {
      void this.handlePaste(event.text)
      return
    }
    if (event.type === 'text') {
      this.insertText(event.text)
      return
    }
    switch (event.name) {
      case 'enter':
        if (event.alt === true) { this.insertText('\n'); return }
        void this.submit()
        return
      case 'backspace':
        this.deleteBefore()
        return
      case 'delete':
        this.deleteAfter()
        return
      case 'left':
        this.input.cursor = Math.max(0, this.input.cursor - 1)
        this.scheduleRender()
        return
      case 'right':
        this.input.cursor = Math.min(this.input.buffer.length, this.input.cursor + 1)
        this.scheduleRender()
        return
      case 'home':
      case 'ctrl+a':
        this.input.cursor = 0
        this.scheduleRender()
        return
      case 'end':
      case 'ctrl+e':
        this.input.cursor = this.input.buffer.length
        this.scheduleRender()
        return
      case 'up':
        this.historyStep(-1)
        return
      case 'down':
        this.historyStep(1)
        return
      case 'ctrl+c':
        this.interrupt()
        return
      case 'ctrl+d':
        if (this.input.buffer === '') void this.shutdown(0)
        return
      case 'ctrl+l':
        this.needsReset = true
        this.render(true)
        return
      case 'ctrl+u':
        this.input.buffer = this.input.buffer.slice(this.input.cursor)
        this.input.cursor = 0
        this.scheduleRender()
        return
      case 'ctrl+k':
        this.input.buffer = this.input.buffer.slice(0, this.input.cursor)
        this.scheduleRender()
        return
      case 'ctrl+w':
        this.deleteWord()
        return
      case 'tab':
        return
      default:
        return
    }
  }

  /** @param {string} text */
  /**
   * Insert a paste, asking first when it is big enough to be a misclick.
   * @param {string} raw
   */
  async handlePaste(raw) {
    const text = this.cleanPaste(raw)
    if (process.env.DSH_TUI_DEBUG !== undefined) this.onDiagnostic(`[paste] raw=${raw.length} clean=${text.length}\n`)
    if (text.length < PASTE_CONFIRM_CHARS) {
      this.insertText(text)
      return
    }
    const lines = text.split('\n').length
    const choice = await this.askMenu({
      title: 'paste a large block?',
      detail: `${text.length.toLocaleString()} characters, ${lines.toLocaleString()} ${lines === 1 ? 'line' : 'lines'}`,
      options: [
        { label: 'paste', description: 'insert it into the prompt' },
        { label: 'cancel', description: 'leave the prompt untouched' },
      ],
    })
    if (choice === null || choice[0] !== 'paste') return
    this.insertText(text)
  }

  insertText(text) {
    const { buffer, cursor } = this.input
    this.input.buffer = buffer.slice(0, cursor) + text + buffer.slice(cursor)
    this.input.cursor = cursor + text.length
    this.paletteDismissed = false
    this.paletteIndex = 0
    if (this.input.buffer.startsWith('/model ')) void this.loadModelCatalog()
    this.scheduleRender()
  }

  /** Sanitise pasted text: keep newlines, drop other control bytes. */
  cleanPaste(text) {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  }

  deleteBefore() {
    const { buffer, cursor } = this.input
    if (cursor === 0) return
    const before = [...buffer.slice(0, cursor)]
    const last = before.pop() ?? ''
    const cut = last.length
    this.input.buffer = buffer.slice(0, cursor - cut) + buffer.slice(cursor)
    this.input.cursor = cursor - cut
    this.scheduleRender()
  }

  deleteAfter() {
    const { buffer, cursor } = this.input
    if (cursor >= buffer.length) return
    const rest = [...buffer.slice(cursor)]
    const next = rest.shift() ?? ''
    this.input.buffer = buffer.slice(0, cursor) + buffer.slice(cursor + next.length)
    this.scheduleRender()
  }

  deleteWord() {
    const { buffer, cursor } = this.input
    const head = buffer.slice(0, cursor).replace(/\s*\S*$/, '')
    this.input.buffer = head + buffer.slice(cursor)
    this.input.cursor = head.length
    this.scheduleRender()
  }

  /** Move through submitted prompts. */
  historyStep(direction) {
    if (this.history.length === 0) return
    if (this.historyIndex === -1) {
      this.historyDraft = this.input.buffer
      this.historyIndex = this.history.length
    }
    let next = this.historyIndex + direction
    if (next < 0) next = 0
    if (next > this.history.length) next = this.history.length
    this.historyIndex = next
    this.input.buffer = next === this.history.length ? this.historyDraft : this.history[next]
    this.input.cursor = this.input.buffer.length
    this.scheduleRender()
  }

  /** Ctrl+C: cancel the turn, clear the line, or quit on a second press. */
  interrupt() {
    const now = Date.now()
    if (this.running) {
      this.agent?.cancel({ kind: 'user' })
      this.lastInterrupt = now
      this.push({ kind: 'notice', tone: 'info', text: 'cancelling…' })
      this.scheduleRender()
      return
    }
    if (this.input.buffer !== '') {
      this.input.buffer = ''
      this.input.cursor = 0
      this.lastInterrupt = 0
      this.scheduleRender()
      return
    }
    if (now - this.lastInterrupt < 1500) {
      void this.shutdown(0)
      return
    }
    this.lastInterrupt = now
    this.push({ kind: 'notice', tone: 'info', text: 'press ctrl+c again to quit, or ctrl+d' })
    this.scheduleRender()
  }

  /** Modal key routing. */
  onModalKey(event) {
    const modal = this.modal
    if (event.type === 'paste') {
      if (modal.kind === 'text') { modal.value = modal.value + this.cleanPaste(event.text); modal.cursor = modal.value.length; this.scheduleRender() }
      return
    }
    if (event.type === 'text') {
      if (modal.kind === 'text') {
        modal.value = modal.value.slice(0, modal.cursor) + event.text + modal.value.slice(modal.cursor)
        modal.cursor += event.text.length
        this.scheduleRender()
      }
      return
    }
    if (event.name === 'escape' || event.name === 'ctrl+c') {
      this.closeModal(null)
      return
    }
    if (modal.kind === 'text') {
      switch (event.name) {
        case 'enter': this.closeModal(modal.value); return
        case 'backspace':
          if (modal.cursor > 0) {
            modal.value = modal.value.slice(0, modal.cursor - 1) + modal.value.slice(modal.cursor)
            modal.cursor -= 1
            this.scheduleRender()
          }
          return
        case 'left': modal.cursor = Math.max(0, modal.cursor - 1); this.scheduleRender(); return
        case 'right': modal.cursor = Math.min(modal.value.length, modal.cursor + 1); this.scheduleRender(); return
        case 'ctrl+u': modal.value = modal.value.slice(modal.cursor); modal.cursor = 0; this.scheduleRender(); return
        default: return
      }
    }
    switch (event.name) {
      case 'up':
      case 'ctrl+p':
        modal.index = (modal.index - 1 + modal.options.length) % modal.options.length
        this.scheduleRender()
        return
      case 'down':
      case 'ctrl+n':
        modal.index = (modal.index + 1) % modal.options.length
        this.scheduleRender()
        return
      case 'space':
        if (modal.multiSelect === true) {
          const set = modal.selected
          if (set.has(modal.index)) set.delete(modal.index)
          else set.add(modal.index)
          this.scheduleRender()
        }
        return
      case 'enter':
        if (modal.multiSelect === true) {
          this.closeModal(modal.options.filter((_, index) => modal.selected.has(index)).map((option) => option.label))
        } else {
          this.closeModal([modal.options[modal.index].label])
        }
        return
      default: {
        const match = /^([1-9])$/.exec(event.name)
        if (match !== null) {
          const index = Number(match[1]) - 1
          if (index < modal.options.length) {
            if (modal.multiSelect === true) {
              modal.index = index
              if (modal.selected.has(index)) modal.selected.delete(index)
              else modal.selected.add(index)
              this.scheduleRender()
            } else {
              this.closeModal([modal.options[index].label])
            }
          }
        }
      }
    }
  }

  /** Resolve the pending modal and resume the prompt. */
  closeModal(value) {
    const modal = this.modal
    this.modal = null
    modal?.resolve(value)
    this.scheduleRender()
  }

  /**
   * Show a menu and await the choice.
   * @param {{title: string, detail?: string, options: {label: string, description?: string}[], multiSelect?: boolean}} spec
   * @returns {Promise<string[] | null>}
   */
  askMenu(spec) {
    return new Promise((resolve) => {
      this.modal = {
        kind: 'menu',
        title: spec.title,
        detail: spec.detail,
        options: spec.options,
        multiSelect: spec.multiSelect === true,
        selected: new Set(),
        index: 0,
        resolve,
      }
      this.scheduleRender()
    })
  }

  /**
   * Show a free-text prompt and await the answer.
   * @param {{title: string, detail?: string, initial?: string}} spec
   * @returns {Promise<string | null>}
   */
  askText(spec) {
    return new Promise((resolve) => {
      this.modal = {
        kind: 'text',
        title: spec.title,
        detail: spec.detail,
        value: spec.initial ?? '',
        cursor: (spec.initial ?? '').length,
        resolve,
      }
      this.scheduleRender()
    })
  }

  // ── submission ───────────────────────────────────────────────────────────

  /** Submit the current input line. */
  async submit() {
    try {
      await this.dispatchSubmit()
    } catch (error) {
      // A command or a runtime call that throws is a message, not a reason to
      // lose the session: the surface stays up and the error lands in the log.
      this.push({
        kind: 'notice',
        tone: 'error',
        text: `submit failed: ${error instanceof Error ? error.message : String(error)}`,
      })
      this.scheduleRender()
    }
  }

  /** The real submit path; `submit` owns the failure surface. */
  async dispatchSubmit() {
    const text = this.input.buffer.trim()
    if (text === '') return
    this.lastInterrupt = 0
    this.input.buffer = ''
    this.input.cursor = 0
    this.historyIndex = -1
    this.history.push(text)
    if (this.history.length > HISTORY_LIMIT) this.history.splice(0, this.history.length - HISTORY_LIMIT)
    writeHistory(this.history)
    if (this.history.length > 200) this.history.shift()
    if (text.startsWith('/')) {
      await this.runCommand(text)
      return
    }
    this.push({ kind: 'user', text })
    this.optimisticUsers += 1
    this.liveText = ''
    this.liveReasoning = ''
    this.scheduleRender()
    try {
      this.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    } catch (error) {
      this.push({ kind: 'notice', tone: 'error', text: `submit failed: ${error instanceof Error ? error.message : String(error)}` })
      this.scheduleRender()
    }
  }

  /**
   * Handle a slash command: local ones first, then the runtime's registry.
   * @param {string} line
   */
  async runCommand(line) {
    const [, name = '', rest = ''] = /^\/([^\s]*)\s*([\s\S]*)$/.exec(line)
    this.push({ kind: 'user', text: line })
    if (LOCAL_COMMANDS.has(name)) {
      await this.runLocalCommand(name, rest.trim())
      return
    }
    const commands = this.ctx.get('commands')
    if (commands !== undefined && this.agent !== undefined) {
      const controller = new AbortController()
      try {
        const execution = await commands.execute(this.agent, line, [], controller.signal)
        if (execution !== undefined) {
          this.push({ kind: 'notice', tone: 'info', text: commandSummary(execution) })
          this.scheduleRender()
          return
        }
      } catch (error) {
        this.push({ kind: 'notice', tone: 'error', text: `/${name}: ${error instanceof Error ? error.message : String(error)}` })
        this.scheduleRender()
        return
      }
    }
    this.push({ kind: 'notice', tone: 'error', text: `unknown command: /${name} — try /help` })
    this.scheduleRender()
  }

  /** Commands the terminal surface owns. */
  async runLocalCommand(name, argument) {
    switch (name) {
      case 'quit':
      case 'exit':
        await this.shutdown(0)
        return
      case 'help': {
        const commands = this.ctx.get('commands')
        const descriptors = commands !== undefined && this.agent !== undefined ? commands.list(this.agent) : []
        const local = [
          'help                 show this help',
          'new                  start a fresh session',
          'resume               pick a saved session',
          'sessions             list saved sessions',
          'model [id] [effort] show or change the model',
          'thinking             toggle full thinking output',
          'cwd                  print the working directory',
          'cd <path>            change the working directory',
          'clear                clear the transcript',
          'quit                 leave the TUI',
        ]
        this.push({ kind: 'rule' })
        for (const row of local) this.push({ kind: 'notice', tone: 'info', text: row })
        if (descriptors.length > 0) {
          this.push({ kind: 'rule' })
          for (const descriptor of descriptors) {
            this.push({ kind: 'notice', tone: 'info', text: `${`/${descriptor.name}`.padEnd(21)}${descriptor.description}` })
          }
        }
        this.push({ kind: 'rule' })
        this.scheduleRender()
        return
      }
      case 'new': {
        await this.switchSession({})
        return
      }
      case 'sessions': {
        const records = await this.sessions()
        this.push({ kind: 'rule' })
        if (records.length === 0) this.push({ kind: 'notice', tone: 'info', text: 'no saved sessions yet' })
        for (const record of records.slice(0, 20)) {
          this.push({ kind: 'notice', tone: 'info', text: `${record.header.id}  ${new Date(record.header.createdAt).toLocaleString()}  ${record.header.cwd ?? ''}` })
        }
        this.push({ kind: 'rule' })
        this.scheduleRender()
        return
      }
      case 'resume': {
        const records = await this.sessions()
        if (records.length === 0) {
          this.push({ kind: 'notice', tone: 'info', text: 'no saved sessions yet' })
          this.scheduleRender()
          return
        }
        const choice = await this.askMenu({
          title: 'resume a session',
          options: records.slice(0, 20).map((record) => ({
            label: record.header.id,
            description: `${new Date(record.header.createdAt).toLocaleString()}  ${record.header.cwd ?? ''}`,
          })),
        })
        if (choice === null) return
        await this.switchSession({ resume: choice[0] })
        return
      }
      case 'model': {
        if (argument === '' || argument === 'list') {
          const current = this.currentModel ?? this.selection
          const models = await this.listModels(current.provider)
          this.modelCatalog = models
          if (argument === 'list' || models.length === 0) {
            this.push({ kind: 'notice', tone: 'info', text: `model: ${current.model}${current.reasoningEffort ? ` (${current.reasoningEffort})` : ''} on ${current.provider}` })
            for (const model of models) {
              this.push({ kind: 'notice', tone: 'info', text: `  ${model.id}${model.name && model.name !== model.id ? `  ${model.name}` : ''}` })
            }
            this.push({ kind: 'notice', tone: 'info', text: 'usage: /model <model-id> [reasoning-effort]' })
            this.scheduleRender()
            return
          }
          const choice = await this.askMenu({
            title: `model · ${current.provider}`,
            detail: `current: ${current.model}${current.reasoningEffort ? ` (${current.reasoningEffort})` : ''}`,
            options: models.map((model) => ({
              label: model.id,
              description: model.name !== model.id ? model.name : '',
            })),
          })
          if (choice === null) return
          const next = { provider: current.provider, model: choice[0] }
          this.agent.model.select(next)
          this.currentModel = next
          void this.hydrateContext()
          this.push({ kind: 'notice', tone: 'success', text: `model set to ${choice[0]}` })
          this.scheduleRender()
          return
        }
        const [modelId, effort] = argument.split(/\s+/)
        const next = { provider: this.currentModel?.provider ?? this.selection.provider, model: modelId, ...(effort ? { reasoningEffort: effort } : {}) }
        this.agent.model.select(next)
        this.currentModel = next
        void this.hydrateContext()
        this.push({ kind: 'notice', tone: 'success', text: `model set to ${modelId}${effort ? ` (${effort})` : ''}` })
        this.scheduleRender()
        return
      }
      case 'thinking':
        this.showThinking = !this.showThinking
        this.push({ kind: 'notice', tone: 'info', text: `thinking output ${this.showThinking ? 'expanded' : 'collapsed'}` })
        this.scheduleRender()
        return
      case 'permission': {
        const presets = this.ctx.get('permissionPresets')
        if (presets === undefined) {
          this.push({ kind: 'notice', tone: 'error', text: 'permission presets are not part of this profile' })
          this.scheduleRender()
          return
        }
        const names = PERMISSION_PRESETS.filter((name) => {
          try {
            presets.resolve(name)
            return true
          } catch {
            return false
          }
        })
        if (argument !== '' && names.includes(argument)) {
          presets.set(this.agent.session, argument)
          this.permissionPreset = argument
          this.push({ kind: 'notice', tone: 'success', text: `permission: ${argument}` })
          this.scheduleRender()
          return
        }
        if (names.length === 0) {
          this.push({ kind: 'notice', tone: 'error', text: 'this profile configures no permission presets' })
          this.scheduleRender()
          return
        }
        const choice = await this.askMenu({
          title: 'permission preset',
          detail: `current: ${this.permissionPreset ?? presets.defaultPreset ?? 'unknown'}`,
          options: names.map((name) => ({ label: name, description: PRESET_NOTES[name] ?? '' })),
        })
        if (choice === null) return
        presets.set(this.agent.session, choice[0])
        this.permissionPreset = choice[0]
        this.push({ kind: 'notice', tone: 'success', text: `permission: ${choice[0]}` })
        this.scheduleRender()
        return
      }

      case 'export': {
        const file = argument === ''
          ? join(this.cwd ?? process.cwd(), exportFilename(this.sessionId))
          : resolve(this.cwd ?? process.cwd(), argument)
        const model = this.currentModel ?? this.selection
        const markdown = exportMarkdown({
          title: `dsh-tui · ${this.sessionId ?? 'session'}`,
          sessionId: this.sessionId,
          model: model === undefined ? undefined : `${model.provider}/${model.model}`,
          cwd: this.cwd,
          startedAt: this.startedAt,
        }, this.items)
        try {
          writeFileSync(file, markdown)
          this.push({ kind: 'notice', tone: 'success', text: `exported ${this.items.length} entries to ${file}` })
        } catch (error) {
          this.push({ kind: 'notice', tone: 'error', text: `export failed: ${error instanceof Error ? error.message : String(error)}` })
        }
        this.scheduleRender()
        return
      }

      case 'notify': {
        if (argument === 'on' || argument === 'off') this.notify = argument === 'on'
        else this.notify = !this.notify
        this.push({ kind: 'notice', tone: 'info', text: `turn-end notification ${this.notify ? 'on' : 'off'}` })
        this.scheduleRender()
        return
      }

      case 'cwd':
        this.push({ kind: 'notice', tone: 'info', text: this.cwd })
        this.scheduleRender()
        return
      case 'cd': {
        if (argument === '') {
          const answer = await this.askText({ title: 'change directory', detail: `current: ${this.cwd}`, initial: this.cwd })
          if (answer === null || answer.trim() === '') return
          argument = answer.trim()
        }
        const workingDirectory = this.ctx.get('workingDirectory')
        try {
          if (workingDirectory !== undefined && this.agent !== undefined) {
            this.cwd = await workingDirectory.set(this.agent, argument)
          } else {
            process.chdir(argument)
            this.cwd = process.cwd()
          }
          this.push({ kind: 'notice', tone: 'success', text: `cwd: ${this.cwd}` })
        } catch (error) {
          this.push({ kind: 'notice', tone: 'error', text: String(error instanceof Error ? error.message : error) })
        }
        this.scheduleRender()
        return
      }
      case 'clear':
        this.items = []
        this.printed = 0
        this.needsReset = true
        this.render(true)
        return
      default:
        this.push({ kind: 'notice', tone: 'error', text: `unknown command: /${name}` })
        this.scheduleRender()
    }
  }

  /** Saved sessions, newest first. */
  async sessions() {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return []
    try {
      const records = await query.listSessions()
      return [...records].sort((a, b) => b.header.createdAt - a.header.createdAt)
    } catch {
      return []
    }
  }

  /** Advertised models on one provider route. */
  async listModels(provider) {
    const llm = this.ctx.get('llm')
    if (llm === undefined || provider === undefined) return []
    try {
      const models = await llm.listModels(provider)
      return [...models]
    } catch {
      return []
    }
  }

  /**
   * Swap the Agent under the UI (new or resumed session).
   * @param {{resume?: string}} options
   */
  async switchSession(options) {
    const previous = this.handle
    // A turn left running would keep burning tokens against a session nobody is
    // looking at, and its 'running' status would bleed into the new view.
    if (this.running) {
      try {
        await previous?.agent?.cancel?.({ kind: 'user' })
      } catch { /* the turn may already have settled */ }
    }
    this.agent = null
    this.detach()
    try {
      await previous?.dispose()
    } catch { /* the old handle may already be gone */ }
    this.running = false
    this.turnStartedAt = null
    this.stopTicker()
    this.items = []
    this.printed = 0
    this.pendingTools = []
    this.liveText = ''
    this.liveReasoning = ''
    this.optimisticUsers = 0
    this.usage = { input: 0, output: 0, cached: 0 }
    this.sessionId = options.resume ?? `session-${randomUUID()}`
    try {
      this.pushWelcome()
      await this.openSession({ sessionId: this.sessionId, resume: options.resume })
      this.needsReset = true
    } catch (error) {
      this.push({ kind: 'notice', tone: 'error', text: `session switch failed: ${error instanceof Error ? error.message : String(error)}` })
    }
    this.render(true)
  }
}

/** Pull reasoning block text out of a committed assistant message. */
function reasoningText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** Compact token counts for the status line. */
function compact(value) {
  if (value < 1000) return String(value)
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
  return `${(value / 1_000_000).toFixed(1)}M`
}

/** One-line summary of a runtime command execution. */
function commandSummary(execution) {
  if (execution?.kind === 'text') return String(execution.text ?? '')
  if (typeof execution?.text === 'string' && execution.text !== '') return execution.text
  return `/${execution?.name ?? 'command'} done`
}
