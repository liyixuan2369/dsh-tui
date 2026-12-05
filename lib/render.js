/**
 * Conversation items and their terminal rendering, following the visual
 * language of dsh-TUI (github.com/ccch1mneyyy/dsh-TUI, MIT): category-coloured
 * tool dots and names, `⎿` result gutters, dim thinking under `✻`, and a
 * centred dot-matrix wordmark on a fresh session.
 *
 * Rendering is a pure function of (item, width, theme) so a reprint is
 * byte-identical to the live transcript.
 */

import { sanitize, stringWidth, truncate, wrapText } from './ansi.js'
import { paintWord, wordWidth } from './bigfont.js'
import { PALETTE, toolCategory } from './theme.js'

/** Blank row between two top-level items. */
const GAP = ''
/** Result lines a tool card shows before eliding, by tool. */
const RESULT_BUDGET = { read: 4, bash: 12, grep: 8, glob: 8, edit: 6, write: 6 }

/**
 * Build the display string for a tool call's arguments.
 * @param {string} name
 * @param {string} rawArguments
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
  switch (name) {
    case 'bash':
    case 'pwsh':
      return { summary: truncate(String(args.command ?? ''), 160), detail: args.description ? String(args.description) : '' }
    case 'read':
    case 'write':
    case 'edit':
    case 'apply_patch':
    case 'read_image':
      return { summary: truncate(String(args.path ?? args.file_path ?? ''), 160), detail: '' }
    case 'grep':
      return { summary: truncate(`${args.pattern ?? ''}${args.path ? `  ${args.path}` : ''}`, 160), detail: '' }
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
      const text = ['description', 'path', 'query', 'command', 'prompt', 'name', 'url', 'pattern']
        .map((key) => args[key])
        .find((value) => typeof value === 'string' && value !== '')
      return { summary: truncate(text ?? JSON.stringify(args), 160), detail: '' }
    }
  }
}

/**
 * Display text for a tool result's content blocks.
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
 * Apply the inline Markdown that survives a terminal: bold and inline code.
 * Styling happens after wrapping so it can never change the measured width.
 * @param {string} row
 * @param {object} theme
 */
export function styleInline(row, theme) {
  return row
    .replace(/\*\*([^*]+)\*\*/g, (_, text) => theme.bold(text))
    .replace(/`([^`]+)`/g, (_, text) => theme.fg(PALETTE.toolNameMutate)(text))
}

/**
 * Assistant prose: fenced code gets a gutter, headings lose their hashes,
 * inline bold/code keep their emphasis.
 * @param {string} text
 * @param {number} width
 * @param {object} theme
 * @returns {string[]}
 */
export function renderProse(text, width, theme) {
  const lines = []
  let fence = null
  for (const raw of sanitize(text).split('\n')) {
    const trimmed = raw.trimEnd()
    const open = /^\s*```+\s*(.*)$/.exec(trimmed)
    if (open !== null) {
      if (fence === null) {
        fence = open[1]
        lines.push(theme.fg(PALETTE.subtle)(`┌─${fence === '' ? '' : ` ${fence}`}`))
        continue
      }
      fence = null
      lines.push(theme.fg(PALETTE.subtle)('└─'))
      continue
    }
    if (fence !== null) {
      for (const row of wrapText(trimmed, Math.max(8, width - 2))) {
        lines.push(`${theme.fg(PALETTE.subtle)('│')} ${theme.fg(PALETTE.inactive)(truncate(row, Math.max(8, width - 2)))}`)
      }
      continue
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading !== null) {
      for (const row of wrapText(heading[2], width)) lines.push(theme.bold(row))
      continue
    }
    for (const row of wrapText(trimmed, width)) lines.push(styleInline(row, theme))
  }
  return lines
}

/**
 * One tool card: `● name title` with the result under a ` ⎿ ` gutter.
 * @param {object} item
 * @param {number} width
 * @param {object} theme
 * @returns {string[]}
 */
export function renderTool(item, width, theme) {
  const category = toolCategory(item.name)
  const dot = item.status === 'running'
    ? theme.fg(PALETTE.warning)('●')
    : item.status === 'error'
      ? theme.fg(PALETTE.error)('✗')
      : theme.fg(category.dot)('•')
  const name = theme.fg(category.name)(theme.bold(item.name))
  const room = Math.max(8, width - 6 - stringWidth(item.name))
  const summary = item.summary === '' ? '' : ` ${theme.fg(PALETTE.text)(truncate(item.summary, room))}`
  const lines = [`${dot} ${name}${summary}`]
  if (item.detail) {
    for (const line of wrapText(item.detail, width - 4)) lines.push(`  ${theme.fg(PALETTE.subtle)(line)}`)
  }
  const text = sanitize(prettyResult(item)).trimEnd()
  if (text !== '') {
    const all = text.split('\n')
    const budget = RESULT_BUDGET[item.name] ?? 8
    const shown = all.slice(0, budget)
    shown.forEach((line, index) => {
      const gutter = index === 0 ? ' ⎿ ' : '   '
      lines.push(`${theme.fg(PALETTE.subtle)(gutter)}${theme.fg(PALETTE.inactive)(truncate(line, Math.max(8, width - 4)))}`)
    })
    if (all.length > shown.length) {
      lines.push(`   ${theme.fg(PALETTE.subtle)(`… +${all.length - shown.length} lines`)}`)
    }
  }
  if (item.status === 'error' && item.error) lines.push(`   ${theme.fg(PALETTE.error)(item.error)}`)
  return lines
}

/**
 * The launch hero: wordmark, model line, and a tip — centred.
 *
 * The two words are painted independently and padded to one shared width, the
 * upstream kerning contract (DEEPSEEK 1, HARNESS 2) that keeps the stack even.
 * @param {object} item
 * @param {number} width
 * @param {object} theme
 * @returns {string[]}
 */
export function renderHero(item, width, theme) {
  // Pick the widest face that fits whole; below the classic face the wordmark
  // would be cut, so fall back to a plain title instead of a broken logo.
  const fitsBold = wordWidth('DEEPSEEK', 'bold', 1) + 2 <= width
  const fitsClassic = wordWidth('DEEPSEEK', 'classic', 1) + 2 <= width
  const face = fitsBold ? 'bold' : fitsClassic ? 'classic' : null
  const painted = face === null ? 0 : Math.max(wordWidth('DEEPSEEK', face, 1), wordWidth('HARNESS', face, 2)) + 1

  const rows = []
  rows.push(theme.fg(PALETTE.accent)(`✦ dsh-TUI ${item.version ?? ''}`.trimEnd()))
  rows.push('')
  if (face !== null) {
    rows.push(...paintWord('DEEPSEEK', theme, {
      from: PALETTE.accent, to: PALETTE.activity, face, kerning: 1, width: painted,
    }))
    rows.push(...paintWord('HARNESS', theme, {
      from: PALETTE.activity, to: PALETTE.pale, face, kerning: 2, width: painted,
    }))
  } else {
    rows.push(theme.bold(theme.fg(PALETTE.accentShimmer)('DEEPSEEK HARNESS')))
  }
  rows.push('')
  rows.push(theme.fg(PALETTE.inactive)(item.model ?? ''))
  if (item.tagline) rows.push(theme.fg(PALETTE.subtle)(item.tagline))
  if (item.tip) rows.push(theme.fg(PALETTE.subtle)(item.tip))

  const logoWidth = face === null ? stringWidth(rows[3] ?? '') : painted
  const pad = logoWidth >= width ? 0 : Math.floor((width - logoWidth) / 2)
  return rows.map((row) => `${' '.repeat(pad)}${row}`)
}

/**
 * Render one conversation item.
 * @param {object} item
 * @param {number} width
 * @param {object} theme
 * @returns {string[]}
 */
export function renderItem(item, width, theme) {
  switch (item.kind) {
    case 'hero':
      return renderHero(item, width, theme)
    case 'user': {
      const body = wrapText(item.text, Math.max(8, width - 2))
      return body.map((line, index) => index === 0
        ? `${theme.fg(PALETTE.accent)('❯')} ${theme.bold(line)}`
        : `  ${theme.bold(line)}`)
    }
    case 'assistant':
      return renderProse(item.text.trimEnd(), width, theme)
    case 'reasoning': {
      const body = wrapText(item.text.trim(), Math.max(8, width - 2))
      const budget = item.expanded === true ? body.length : Math.min(body.length, 6)
      const shown = body.slice(0, budget)
      const lines = shown.map((line, index) => index === 0
        ? `${theme.fg(PALETTE.merged)('✻')} ${theme.fg(PALETTE.inactive)(line)}`
        : `  ${theme.fg(PALETTE.inactive)(line)}`)
      if (body.length > shown.length) {
        lines.push(`  ${theme.fg(PALETTE.subtle)(`… ${body.length - shown.length} more thinking lines`)}`)
      }
      return lines
    }
    case 'tool':
      return renderTool(item, width, theme)
    case 'notice': {
      const color = item.tone === 'error' ? PALETTE.error : item.tone === 'success' ? PALETTE.success : PALETTE.subtle
      return wrapText(item.text, Math.max(8, width - 2)).map((line, index) => index === 0
        ? `${theme.fg(color)('·')} ${theme.fg(color)(line)}`
        : `  ${theme.fg(color)(line)}`)
    }
    case 'rule':
      return [theme.fg(PALETTE.subtle)('─'.repeat(Math.max(8, width)))]
    default:
      return wrapText(String(item.text ?? ''), width)
  }
}

/**
 * Whether two consecutive items deserve a blank separator. Compact records
 * read better as one block.
 * @param {object} previous
 * @param {object} next
 * @returns {boolean}
 */
export function needsGap(previous, next) {
  const compact = (item) => item.kind === 'notice' || item.kind === 'rule'
  if (previous.kind === 'tool' && next.kind === 'tool') return false
  if (previous.kind === 'tool' && next.kind === 'assistant') return true
  return !(compact(previous) && compact(next))
}

/**
 * Render a list of items with blank separators.
 * @param {object[]} items
 * @param {number} width
 * @param {object} theme
 * @returns {string[]}
 */
export function renderItems(items, width, theme) {
  const lines = []
  let previous
  for (const item of items) {
    const block = renderItem(item, width, theme)
    if (block.length === 0) continue
    if (previous !== undefined && needsGap(previous, item)) lines.push(GAP)
    lines.push(...block)
    previous = item
  }
  return lines
}

/** A horizontal rule that adapts to the theme. */
export function divider(width, theme) {
  return theme.fg(PALETTE.subtle)('─'.repeat(Math.max(8, width)))
}
