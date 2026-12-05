/**
 * Conversation items and their terminal rendering.
 *
 * An item is a plain record; rendering is a pure function of the item, the
 * terminal width, and the palette. That keeps re-printing (resize, ^L, resume)
 * byte-identical to the live transcript.
 */

import { sanitize, stringWidth, truncate, wrapText } from './ansi.js'

/** Blank separator row between two top-level items. */
const GAP = ''

/**
 * Build the display string for a tool call's arguments.
 * @param {string} name
 * @param {string} rawArguments - raw JSON string from the model
 * @returns {{summary: string, detail: string}}
 */
export function describeToolCall(name, rawArguments) {
  let args = {}
  if (typeof rawArguments === 'string' && rawArguments.trim() !== '') {
    try {
      const parsed = JSON.parse(rawArguments)
      if (parsed !== null && typeof parsed === 'object') args = parsed
    } catch {
      return { summary: truncate(rawArguments, 120), detail: '' }
    }
  }
  const first = (...keys) => keys.map((key) => args[key]).find((value) => typeof value === 'string' && value !== '')
  switch (name) {
    case 'bash':
      return { summary: truncate(String(args.command ?? ''), 160), detail: args.description ? String(args.description) : '' }
    case 'read':
    case 'write':
    case 'edit':
    case 'read_image':
      return { summary: truncate(String(args.path ?? args.file_path ?? ''), 160), detail: '' }
    case 'grep':
      return { summary: truncate(`${args.pattern ?? ''}${args.path ? `  in ${args.path}` : ''}`, 160), detail: '' }
    case 'glob':
      return { summary: truncate(String(args.pattern ?? ''), 160), detail: '' }
    case 'web_fetch':
      return { summary: truncate(String(args.url ?? ''), 160), detail: '' }
    case 'web_search':
      return { summary: truncate(Array.isArray(args.queries) ? args.queries.join(' · ') : String(args.query ?? ''), 160), detail: '' }
    case 'task':
    case 'subagent':
    case 'agent':
      return { summary: truncate(String(args.description ?? args.prompt ?? ''), 160), detail: '' }
    case 'skill':
      return { summary: truncate(String(args.name ?? ''), 160), detail: '' }
    case 'ask_user_question':
      return { summary: truncate(String(args.questions?.[0]?.question ?? ''), 160), detail: '' }
    default: {
      const text = first('description', 'path', 'query', 'command', 'prompt', 'name', 'url', 'pattern')
      return { summary: truncate(text ?? JSON.stringify(args), 160), detail: '' }
    }
  }
}

/**
 * Extract display text from a tool result's content blocks.
 * @param {unknown} content
 * @returns {string}
 */
export function resultText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push(`[file ${block.name ?? ''}]`)
  }
  return parts.join('\n')
}

/**
 * Count how many result lines a tool card may show before eliding.
 * @param {string} name
 * @returns {number}
 */
function resultBudget(name) {
  if (name === 'read') return 4
  if (name === 'bash') return 12
  return 8
}

/**
 * Present a tool result the way a human reads it. Structured tools get a short
 * summary instead of their raw JSON envelope.
 * @param {object} item
 * @returns {string}
 */
function prettyResult(item) {
  const raw = item.result ?? ''
  if (item.name === 'ask_user_question') {
    try {
      const parsed = JSON.parse(raw)
      const answers = Array.isArray(parsed?.answers) ? parsed.answers : []
      return answers.map((answer) => {
        const parts = [...(answer.selected ?? [])]
        if (typeof answer.custom === 'string' && answer.custom !== '') parts.push(answer.custom)
        return `→ ${parts.join(', ')}`
      }).join('\n')
    } catch {
      return raw
    }
  }
  return raw
}

/**
 * Render a tool card.
 * @param {object} item
 * @param {number} width
 * @param {object} style
 * @returns {string[]}
 */
export function renderTool(item, width, style) {
  const glyph = item.status === 'running' ? style.fg.yellow('⏺') : item.status === 'error' ? style.fg.red('⏺') : style.fg.green('⏺')
  const name = style.bold(item.name)
  const summary = item.summary ? ` ${style.dim(item.summary)}` : ''
  const lines = [`${glyph} ${name}${summary}`]
  if (item.detail) lines.push(...wrapText(item.detail, width - 4).map((line) => `  ${style.dim(line)}`))
  const text = sanitize(prettyResult(item) ?? '').trimEnd()
  if (text !== '') {
    const all = text.split('\n')
    const budget = resultBudget(item.name)
    const shown = all.slice(0, budget)
    shown.forEach((line, index) => {
      const prefix = index === 0 ? '  ⎿ ' : '    '
      const body = truncate(line, Math.max(8, width - 4))
      lines.push(style.dim(`${prefix}${body}`))
    })
    if (all.length > shown.length) lines.push(style.dim(`    … +${all.length - shown.length} lines`))
  }
  if (item.status === 'error' && item.error) lines.push(`  ${style.fg.red(item.error)}`)
  return lines
}

/**
 * Apply the inline Markdown that survives a terminal: bold and inline code.
 * Styling happens after wrapping so it can never change the measured width.
 * @param {string} row
 * @param {object} style
 * @returns {string}
 */
export function styleInline(row, style) {
  return row
    .replace(/\*\*([^*]+)\*\*/g, (_, text) => style.bold(text))
    .replace(/`([^`]+)`/g, (_, text) => style.fg.yellow(text))
}

/**
 * Render assistant prose with light Markdown awareness: fenced code blocks get
 * a gutter, headings lose their hashes, and everything else keeps its text.
 * @param {string} text
 * @param {number} width
 * @param {object} style
 * @returns {string[]}
 */
export function renderProse(text, width, style) {
  const lines = []
  let fence = null
  for (const raw of sanitize(text).split('\n')) {
    const trimmed = raw.trimEnd()
    const open = /^\s*```+\s*(.*)$/.exec(trimmed)
    if (open !== null) {
      if (fence === null) {
        fence = open[1] === '' ? '' : open[1]
        lines.push(style.dim(`┌─${fence === '' ? '' : ` ${fence}`}`))
        continue
      }
      fence = null
      lines.push(style.dim('└─'))
      continue
    }
    if (fence !== null) {
      for (const row of wrapText(trimmed, Math.max(8, width - 2))) lines.push(style.dim(`│ ${truncate(row, Math.max(8, width - 2))}`))
      continue
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      for (const row of wrapText(heading[2], width)) lines.push(style.bold(row))
      continue
    }
    for (const row of wrapText(trimmed, width)) lines.push(styleInline(row, style))
  }
  return lines
}

/**
 * Render one conversation item.
 * @param {object} item
 * @param {number} width
 * @param {object} style
 * @returns {string[]}
 */
export function renderItem(item, width, style) {
  switch (item.kind) {
    case 'user': {
      const body = wrapText(item.text, Math.max(8, width - 2))
      const lines = body.map((line, index) => index === 0
        ? `${style.fg.brightBlue('❯')} ${line}`
        : `  ${line}`)
      return lines
    }
    case 'assistant':
      return renderProse(item.text.trimEnd(), width, style)
    case 'reasoning': {
      const body = wrapText(item.text.trim(), Math.max(8, width - 2))
      const budget = item.expanded === true ? body.length : Math.min(body.length, 6)
      const shown = body.slice(0, budget)
      const lines = shown.map((line, index) => index === 0
        ? `${style.fg.magenta('✻')} ${style.dim(line)}`
        : `  ${style.dim(line)}`)
      if (body.length > shown.length) lines.push(`  ${style.dim(`… ${body.length - shown.length} more thinking lines`)}`)
      return lines
    }
    case 'tool':
      return renderTool(item, width, style)
    case 'notice': {
      const tone = item.tone === 'error' ? style.fg.red : item.tone === 'success' ? style.fg.green : style.dim
      return wrapText(item.text, Math.max(8, width - 2)).map((line, index) => index === 0 ? `${tone('·')} ${tone(line)}` : `  ${tone(line)}`)
    }
    case 'rule':
      return [style.dim('─'.repeat(Math.max(8, width)))]
    default:
      return wrapText(String(item.text ?? ''), width)
  }
}

/**
 * Whether two consecutive items deserve a blank separator. Compact records such
 * as notices, rules, and tool cards read better as one block.
 * @param {object} previous
 * @param {object} next
 * @returns {boolean}
 */
export function needsGap(previous, next) {
  const compact = (item) => item.kind === 'notice' || item.kind === 'rule' || item.kind === 'tool'
  return !(compact(previous) && compact(next))
}

/**
 * Render a list of items, inserting blank separators between them.
 * @param {object[]} items
 * @param {number} width
 * @param {object} style
 * @returns {string[]}
 */
export function renderItems(items, width, style) {
  const lines = []
  let previous
  for (const item of items) {
    const block = renderItem(item, width, style)
    if (block.length === 0) continue
    if (previous !== undefined && needsGap(previous, item)) lines.push(GAP)
    lines.push(...block)
    previous = item
  }
  return lines
}

/** Append a wrapped paragraph with one leading prefix on the first row. */
export function prefixed(text, prefix, width, style) {
  const rows = wrapText(text, Math.max(8, width - stringWidth(prefix)))
  return rows.map((row, index) => index === 0 ? `${prefix}${row}` : `${' '.repeat(stringWidth(prefix))}${row}`)
}
