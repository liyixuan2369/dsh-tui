/**
 * Visual system ported from dsh-TUI (github.com/ccch1mneyyy/dsh-TUI, MIT):
 * the "Gentle Mist Blue" dark palette, its tool-category dots, and the
 * chrome colours for the prompt box.
 *
 * The upstream theme is truecolor. This port degrades honestly: truecolor
 * when the terminal advertises it, the nearest xterm-256 entry otherwise,
 * plain text when colour is off.
 */

/** The dark mist palette, by role. */
export const PALETTE = {
  /** Primary brand/focus colour. */
  accent: '#7DA1DE',
  accentShimmer: '#ABC2EC',
  /** Body text — warm off-white. */
  text: '#E8E6E0',
  /** Recessive text (secondary). */
  inactive: '#8D95A6',
  /** The brighter recessive register the footer values use. */
  inactiveShimmer: '#AAB2C2',
  /** Dimmest text (hints, gutters). */
  subtle: '#5E6673',
  /** Prompt box border at rest / while working. */
  promptBorder: '#55606F',
  promptBorderShimmer: '#7DA1DE',
  success: '#82B89D',
  error: '#DA8A93',
  warning: '#D8B270',
  merged: '#B3A0D4',
  /** Tool names. */
  toolNameExec: '#56B6C2',
  toolNameMutate: '#E5C07B',
  /** Tool status dots, by category. */
  toolDotExec: '#7FAE99',
  toolDotRead: '#82B8C7',
  toolDotWrite: '#B3A0D4',
  toolDotWeb: '#7DA1DE',
  toolDotTask: '#D194AE',
  /** Context-bar fill / track. */
  barFill: '#7DA1DE',
  barTrack: '#4A5162',
  /** Suggestion / selection. */
  suggestion: '#ABC2EC',
  /** Pane/dialog accent (modals and permission surfaces). */
  permission: '#ABC2EC',
  /** Working-activity accent (also the wordmark's first-row end colour). */
  activity: '#7DA1DE',
  /** Wordmark's second-row end colour: near-white blue. */
  pale: '#D7E4FF',
}

/** `#rrggbb` → [r, g, b]. */
function parseHex(hex) {
  if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) return [232, 230, 224]
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}

/** xterm 256-colour palette entry for an RGB triple (6×6×6 cube + greys). */
function to256(rgb) {
  const [r, g, b] = rgb
  const level = (value) => value < 48 ? 0 : value < 114 ? 1 : Math.min(5, Math.round((value - 35) / 40))
  const cube = 16 + 36 * level(r) + 6 * level(g) + level(b)
  const greyIndex = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)))
  const grey = 232 + greyIndex
  const greyValue = 8 + greyIndex * 10
  const cubeRgb = [level(r) * 51, level(g) * 51, level(b) * 51]
  const cubeError = Math.abs(cubeRgb[0] - r) + Math.abs(cubeRgb[1] - g) + Math.abs(cubeRgb[2] - b)
  const greyError = Math.abs(greyValue - r) + Math.abs(greyValue - g) + Math.abs(greyValue - b)
  return greyError < cubeError ? grey : cube
}

/**
 * Pick the richest colour mode the terminal admits.
 * @param {NodeJS.WriteStream} stream
 * @returns {'truecolor' | '256' | '16' | 'none'}
 */
export function detectColorMode(stream, forceOff = false) {
  if (forceOff || process.env.NO_COLOR !== undefined) return 'none'
  if (process.env.DSH_TUI_COLOR === 'truecolor' || process.env.DSH_TUI_COLOR === '256') return process.env.DSH_TUI_COLOR
  const colorTerm = (process.env.COLORTERM ?? '').toLowerCase()
  const term = (process.env.TERM ?? '').toLowerCase()
  if (colorTerm.includes('truecolor') || colorTerm.includes('24bit') || term.includes('direct')) return 'truecolor'
  if (term.includes('256') || term.includes('kitty') || term.includes('ghostty')) return '256'
  if (stream.isTTY !== true) return 'none'
  if (term === '' || term === 'dumb') return 'none'
  return '256'
}

/**
 * Build the styling helpers for one run.
 * @param {{mode: 'truecolor' | '256' | '16' | 'none'}} options
 */
export function createTheme({ mode }) {
  const cache = new Map()
  const code = (hex) => {
    if (mode === 'none') return ''
    if (cache.has(hex)) return cache.get(hex)
    const rgb = parseHex(hex)
    const value = mode === 'truecolor'
      ? `38;2;${rgb[0]};${rgb[1]};${rgb[2]}`
      : `38;5;${to256(rgb)}`
    cache.set(hex, value)
    return value
  }
  /** Paint text in a palette colour. */
  const fg = (hex) => (text) => (mode === 'none' || text === '' ? String(text) : `\x1b[${code(hex)}m${text}\x1b[39m`)
  /** Fill cells with a palette colour (context-bar segments). */
  const bg = (hex) => (text) => {
    if (mode === 'none' || text === '') return String(text)
    const rgb = parseHex(hex)
    const value = mode === 'truecolor'
      ? `48;2;${rgb[0]};${rgb[1]};${rgb[2]}`
      : `48;5;${to256(rgb)}`
    return `\x1b[${value}m${text}\x1b[49m`
  }
  const wrap = (open, close) => (text) => (mode === 'none' || text === '' ? String(text) : `\x1b[${open}m${text}\x1b[${close}m`)
  return {
    mode,
    /** Colour by palette key or raw hex. */
    paint: (key) => fg(PALETTE[key] ?? key),
    fg,
    bg,
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    italic: wrap('3', '23'),
    underline: wrap('4', '24'),
    inverse: wrap('7', '27'),
    reset: mode === 'none' ? '' : '\x1b[0m',
  }
}

/** Colour for one tool call, by category — the upstream mapping. */
const TOOL_CATEGORY = {
  bash: 'exec', powershell: 'exec', pwsh: 'exec', shell: 'exec', terminal: 'exec',
  read: 'read', grep: 'read', glob: 'read', search: 'read', file_search: 'read',
  edit: 'write', write: 'write', multiedit: 'write', str_replace_editor: 'write', apply_patch: 'write',
  web_search: 'web', web_fetch: 'web', browser: 'web',
  subagent: 'task', subagent_fork: 'task', task: 'task', job: 'task', workflow: 'task', agent: 'task',
}

/**
 * Tool category → palette keys for its name and its status dot.
 * @param {string} name
 * @returns {{name: string, dot: string}}
 */
export function toolCategory(name) {
  const category = TOOL_CATEGORY[name] ?? 'other'
  switch (category) {
    case 'exec': return { name: PALETTE.toolNameExec, dot: PALETTE.toolDotExec }
    case 'read': return { name: PALETTE.accent, dot: PALETTE.toolDotRead }
    case 'write': return { name: PALETTE.toolNameMutate, dot: PALETTE.toolDotWrite }
    case 'web': return { name: PALETTE.toolDotWeb, dot: PALETTE.toolDotWeb }
    case 'task': return { name: PALETTE.toolDotTask, dot: PALETTE.toolDotTask }
    default: return { name: PALETTE.accent, dot: PALETTE.success }
  }
}
