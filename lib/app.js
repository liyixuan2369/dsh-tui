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
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { describeToolCall, needsGap, renderItems, resultText } from './render.js'
import { truncate, wrapText } from './ansi.js'

/** Slash commands the TUI implements itself, before delegating to the runtime. */
const LOCAL_COMMANDS = new Set(['help', 'quit', 'exit', 'new', 'model', 'resume', 'sessions', 'clear', 'thinking', 'cwd', 'cd'])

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
  constructor({ ctx, terminal, style, startup, err }) {
    this.ctx = ctx
    this.term = terminal
    this.style = style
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
    this.history = []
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

    this.sessionId = this.startup.resume ?? `session-${randomUUID()}`
    this.push({ kind: 'notice', tone: 'info', text: `${this.startup.resume !== undefined ? 'resume' : 'session'} ${this.sessionId}` })
    this.push({ kind: 'notice', tone: 'info', text: `${this.selection.model} · ${this.cwd} · /help for commands` })
    await this.openSession({ sessionId: this.sessionId, resume: this.startup.resume })
    this.render(true)
    this.installProcessHandlers()
    this.ready = true
    const queued = this.queuedKeys
    this.queuedKeys = []
    for (const event of queued) this.onKey(event)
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
  }

  /** Leave the terminal and release the runtime handle. */
  async shutdown(code = 0) {
    if (this.closed) return
    this.closed = true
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
   * Track token accounting. Input tokens describe one request's context, so the
   * latest value is the live context size; output tokens are per response and
   * accumulate across the session.
   * @param {object} usage
   */
  addUsage(usage) {
    if (typeof usage?.inputTokens === 'number') this.usage.input = usage.inputTokens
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
   * Paint the screen.
   * @param {boolean} [reset] - reprint the whole transcript
   */
  render(reset = false) {
    const width = this.term.columns
    if (reset || this.needsReset) {
      this.needsReset = false
      const lines = renderItems(this.items, width, this.style)
      this.term.reset(lines)
      this.printed = this.items.length
    } else if (this.items.length > this.printed) {
      const fresh = this.items.slice(this.printed)
      const lines = []
      let previous = this.printed > 0 ? this.items[this.printed - 1] : undefined
      for (const item of fresh) {
        const block = renderItems([item], width, this.style)
        if (block.length > 0) {
          if (previous !== undefined && needsGap(previous, item)) lines.push('')
          lines.push(...block)
        }
        if (block.length > 0) previous = item
      }
      this.term.commit(lines)
      this.printed = this.items.length
    }
    const { lines, cursor } = this.liveRegion(width)
    this.term.flush(lines, cursor)
  }

  /**
   * Compose the live region: streaming output, pending tools, status, prompt.
   * @param {number} width
   * @returns {{lines: string[], cursor: {row: number, col: number}}}
   */
  liveRegion(width) {
    const style = this.style
    const maxRows = this.term.rows - 1
    const prompt = this.modal === null ? this.renderInput(width) : this.renderModal(width)
    const prefix = []

    if (this.liveReasoning !== '') {
      const rows = wrapText(this.liveReasoning.trimEnd(), Math.max(8, width - 2))
      const tail = rows.slice(-6)
      tail.forEach((row, index) => {
        prefix.push(index === 0 ? `${style.fg.magenta('✻')} ${style.dim(truncate(row, width - 2))}` : `  ${style.dim(truncate(row, width - 2))}`)
      })
    }
    if (this.liveText !== '') {
      const rows = wrapText(this.liveText.trimEnd(), width)
      const tail = rows.slice(-(Math.max(4, Math.floor(maxRows / 2))))
      for (const row of tail) prefix.push(row)
    }
    for (const tool of this.pendingTools) {
      const glyph = style.fg.yellow('⏺')
      prefix.push(`${glyph} ${style.bold(tool.name)} ${style.dim(truncate(tool.summary ?? '', Math.max(8, width - 12)))}`)
    }
    prefix.push(this.renderStatus(width))

    // Keep the prompt visible; older live lines fall off the top.
    const budget = Math.max(1, maxRows - prompt.lines.length)
    let trimmed = prefix
    if (prefix.length > budget) {
      const dropped = prefix.length - budget + 1
      trimmed = [`${style.dim(`… ${dropped} lines above`)}`, ...prefix.slice(dropped)]
    }
    const lines = [...trimmed, ...prompt.lines]
    // Hard clamp: the region may never exceed the screen.
    const overflow = lines.length - maxRows
    const final = overflow > 0 ? lines.slice(overflow) : lines
    const cursorRow = final.length - prompt.lines.length + prompt.cursorRow
    return { lines: final.map((line) => line), cursor: { row: Math.max(0, Math.min(cursorRow, final.length - 1)), col: prompt.cursorCol } }
  }

  /** Render the status line. */
  renderStatus(width) {
    const style = this.style
    const model = this.currentModel?.model ?? this.selection?.model ?? 'model'
    const effort = this.currentModel?.reasoningEffort
    const parts = []
    if (this.running) {
      const elapsed = this.turnStartedAt === null ? 0 : Math.max(0, Math.round((Date.now() - this.turnStartedAt) / 1000))
      parts.push(`${style.fg.yellow(SPINNER[this.spinner])} ${style.dim(`working ${elapsed}s`)}`)
    } else {
      parts.push(`${style.fg.green('●')} ${style.dim('ready')}`)
    }
    parts.push(style.dim(`${model}${effort ? ` · ${effort}` : ''}`))
    if (this.usage.input + this.usage.output > 0) {
      parts.push(style.dim(`ctx ${compact(this.usage.input)} · ↓${compact(this.usage.output)}`))
    }
    parts.push(style.dim(truncate(this.cwd, Math.max(12, Math.floor(width / 3)))))
    return truncate(parts.join(style.dim('  ·  ')), width)
  }

  /**
   * Render the prompt line(s) and the cursor position inside them.
   * @param {number} width
   */
  renderInput(width) {
    const style = this.style
    const prompt = this.running ? style.fg.blue('…') : style.fg.cyan('❯')
    const prefix = `${prompt} `
    const columns = Math.max(8, width - 2)
    const rows = layoutInput(this.input.buffer, columns)
    const lines = rows.map((row, index) => index === 0 ? `${prefix}${row.text}` : `  ${row.text}`)
    if (this.input.buffer === '' && !this.running) {
      lines[0] = `${prefix}${style.dim('ask anything · /help for commands')}`
    }
    const position = cursorPosition(rows, this.input.cursor)
    return {
      lines,
      cursorRow: position.row,
      cursorCol: Math.min(width - 1, 2 + position.col),
    }
  }

  /**
   * Render the active modal.
   * @param {number} width
   */
  renderModal(width) {
    const style = this.style
    const modal = this.modal
    const lines = []
    if (modal.kind === 'text') {
      lines.push(`${style.fg.magenta('?')} ${style.bold(modal.title)}`)
      if (modal.detail) for (const row of wrapText(modal.detail, width - 2)) lines.push(`  ${style.dim(row)}`)
      const value = modal.value
      const columns = Math.max(8, width - 4)
      const rows = layoutInput(value, columns)
      rows.forEach((row, index) => lines.push(index === 0 ? `  ${row.text}` : `    ${row.text}`))
      const position = cursorPosition(rows, modal.cursor)
      return { lines, cursorRow: 1 + (modal.detail ? wrapText(modal.detail, width - 2).length : 0) + position.row, cursorCol: Math.min(width - 1, 4 + position.col) }
    }
    lines.push(`${style.fg.magenta('?')} ${style.bold(modal.title)}`)
    if (modal.detail) for (const row of wrapText(modal.detail, width - 2)) lines.push(`  ${style.dim(row)}`)
    modal.options.forEach((option, index) => {
      const active = index === modal.index
      const marker = active ? style.fg.cyan('❯') : ' '
      const chosen = modal.selected?.has(index) === true ? style.fg.green('◉') : ' '
      const checkbox = modal.multiSelect === true ? `${chosen} ` : ''
      const label = active ? style.bold(option.label) : option.label
      const description = option.description ? ` ${style.dim(truncate(option.description, Math.max(8, width - option.label.length - 8)))}` : ''
      lines.push(`${marker} ${checkbox}${index + 1}. ${label}${description}`)
    })
    lines.push(style.dim(`  ${modal.multiSelect === true ? '↑/↓ move · space toggle · enter confirm · esc cancel' : '↑/↓ move · enter select · esc cancel'}`))
    return { lines, cursorRow: lines.length - 1, cursorCol: 0 }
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
    if (event.type === 'paste') {
      this.insertText(this.cleanPaste(event.text))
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
  insertText(text) {
    const { buffer, cursor } = this.input
    this.input.buffer = buffer.slice(0, cursor) + text + buffer.slice(cursor)
    this.input.cursor = cursor + text.length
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
    const text = this.input.buffer.trim()
    if (text === '') return
    this.lastInterrupt = 0
    this.input.buffer = ''
    this.input.cursor = 0
    this.historyIndex = -1
    this.history.push(text)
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
    const style = this.style
    void style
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
        if (argument === '') {
          const current = this.currentModel ?? this.selection
          this.push({ kind: 'notice', tone: 'info', text: `model: ${current.model}${current.reasoningEffort ? ` (${current.reasoningEffort})` : ''} on ${current.provider}` })
          const models = await this.listModels(current.provider)
          if (models.length > 0) {
            for (const model of models) this.push({ kind: 'notice', tone: 'info', text: `  ${model.id}${model.name && model.name !== model.id ? `  ${model.name}` : ''}` })
          }
          this.push({ kind: 'notice', tone: 'info', text: 'usage: /model <model-id> [reasoning-effort]' })
          this.scheduleRender()
          return
        }
        const [modelId, effort] = argument.split(/\s+/)
        const next = { provider: this.currentModel?.provider ?? this.selection.provider, model: modelId, ...(effort ? { reasoningEffort: effort } : {}) }
        this.agent.model.select(next)
        this.currentModel = next
        this.push({ kind: 'notice', tone: 'success', text: `model set to ${modelId}${effort ? ` (${effort})` : ''}` })
        this.scheduleRender()
        return
      }
      case 'thinking':
        this.showThinking = !this.showThinking
        this.push({ kind: 'notice', tone: 'info', text: `thinking output ${this.showThinking ? 'expanded' : 'collapsed'}` })
        this.scheduleRender()
        return
      case 'cwd':
        this.push({ kind: 'notice', tone: 'info', text: this.cwd })
        this.scheduleRender()
        return
      case 'cd': {
        if (argument === '') { this.push({ kind: 'notice', tone: 'error', text: 'usage: /cd <path>' }); this.scheduleRender(); return }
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
    this.agent = null
    this.detach()
    try {
      await previous?.dispose()
    } catch { /* the old handle may already be gone */ }
    this.items = []
    this.printed = 0
    this.pendingTools = []
    this.liveText = ''
    this.liveReasoning = ''
    this.optimisticUsers = 0
    this.usage = { input: 0, output: 0, cached: 0 }
    this.sessionId = options.resume ?? `session-${randomUUID()}`
    try {
      this.push({ kind: 'notice', tone: 'info', text: `${options.resume !== undefined ? 'resume' : 'session'} ${this.sessionId}` })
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

/**
 * Lay out an input buffer into rows at most `width` columns wide.
 * @param {string} buffer
 * @param {number} width
 * @returns {{text: string, start: number, end: number, width: number}[]}
 */
export function layoutInput(buffer, width) {
  const rows = []
  let row = { text: '', width: 0, start: 0 }
  for (let index = 0; index < buffer.length; index += 1) {
    const ch = buffer[index]
    if (ch === '\n') {
      rows.push({ ...row, end: index })
      row = { text: '', width: 0, start: index + 1 }
      continue
    }
    const cp = ch.codePointAt(0)
    const w = cp !== undefined && (cp > 0x2e7f) ? 2 : 1
    if (row.width + w > width && row.text !== '') {
      rows.push({ ...row, end: index })
      row = { text: '', width: 0, start: index }
    }
    row.text += ch
    row.width += w
  }
  rows.push({ ...row, end: buffer.length })
  return rows
}

/**
 * Map a buffer offset onto row/column coordinates.
 * @param {{text: string, start: number, end: number, width: number}[]} rows
 * @param {number} cursor
 */
export function cursorPosition(rows, cursor) {
  let chosen = rows[0]
  for (const row of rows) if (row.start <= cursor) chosen = row
  const offset = Math.max(0, cursor - chosen.start)
  const text = chosen.text.slice(0, offset)
  let col = 0
  for (const ch of text) col += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1
  return { row: rows.indexOf(chosen), col }
}
