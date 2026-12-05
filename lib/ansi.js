/**
 * Small ANSI toolkit: colours, display width, and width-aware wrapping.
 *
 * No external dependency: the TUI must boot inside the dsh profile without
 * installing anything, and the only primitives needed are escape sequences and
 * a correct idea of how wide a grapheme is on screen.
 */

const CODES = {
  reset: 0,
  bold: 1,
  dim: 2,
  italic: 3,
  underline: 4,
  inverse: 7,
}

/** Named foreground colours as SGR extended-colour payloads. */
const FG = {
  black: '30',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  white: '37',
  gray: '90',
  brightRed: '91',
  brightGreen: '92',
  brightYellow: '93',
  brightBlue: '94',
  brightMagenta: '95',
  brightCyan: '96',
  brightWhite: '97',
}

/**
 * A palette that degrades to plain text when colour is disabled.
 * @param {boolean} enabled
 * @returns {{fg: Record<string, (s: string) => string>, bold: (s: string) => string, dim: (s: string) => string, italic: (s: string) => string, inverse: (s: string) => string, reset: string}}
 */
export function createStyle(enabled) {
  const wrap = (open, close = '0') => (text) => enabled && text !== '' ? `\x1b[${open}m${text}\x1b[${close}m` : String(text)
  const fg = {}
  for (const [key, code] of Object.entries(FG)) fg[key] = wrap(code, '39')
  return {
    fg,
    bold: wrap(CODES.bold, '22'),
    dim: wrap(CODES.dim, '22'),
    italic: wrap(CODES.italic, '23'),
    underline: wrap(CODES.underline, '24'),
    inverse: wrap(CODES.inverse, '27'),
    reset: enabled ? '\x1b[0m' : '',
  }
}

/** Ranges whose code points occupy two terminal columns (East Asian Wide/Fullwidth). */
const WIDE = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf],
  [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f200, 0x1f2ff], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x3fffd],
]

/** Zero-width code points: combining marks and variation selectors. */
function isZeroWidth(cp) {
  return (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff)
    || cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff
}

/**
 * Display width of one code point.
 * @param {number} cp
 * @returns {number}
 */
export function codePointWidth(cp) {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (isZeroWidth(cp)) return 0
  for (const [lo, hi] of WIDE) if (cp >= lo && cp <= hi) return 2
  return 1
}

/**
 * Display width of a string, ignoring ANSI escapes.
 * @param {string} text
 * @returns {number}
 */
export function stringWidth(text) {
  // eslint-disable-next-line no-control-regex
  const plain = String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  let width = 0
  for (const ch of plain) width += codePointWidth(ch.codePointAt(0))
  return width
}

/** Expand tabs and drop control characters that would corrupt the display. */
export function sanitize(text) {
  return String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\t/g, '  ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n?/g, '\n')
}

/**
 * Wrap one logical line to `width` columns without breaking inside a wide glyph.
 * @param {string} line
 * @param {number} width
 * @returns {string[]}
 */
export function wrapLine(line, width) {
  if (width <= 1) return ['']
  if (line === '') return ['']
  const rows = []
  let current = ''
  let currentWidth = 0
  for (const ch of line) {
    const w = codePointWidth(ch.codePointAt(0))
    if (currentWidth + w > width && current !== '') {
      rows.push(current)
      current = ch
      currentWidth = w
      continue
    }
    current += ch
    currentWidth += w
  }
  rows.push(current)
  return rows
}

/**
 * Wrap multi-line text, preserving explicit newlines.
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
export function wrapText(text, width) {
  const out = []
  for (const line of sanitize(text).split('\n')) out.push(...wrapLine(line, width))
  return out
}

/**
 * Truncate to `width` columns, appending an ellipsis when it does not fit.
 * Styling already in the string survives: escape sequences are copied through
 * while only visible cells count toward the width, so truncating a coloured
 * row never flattens it.
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function truncate(text, width) {
  if (width <= 0) return ''
  const source = String(text)
  if (stringWidth(source) <= width) return source
  let out = ''
  let used = 0
  const limit = width - 1
  let index = 0
  while (index < source.length) {
    if (source[index] === '\x1b') {
      const escape = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(source.slice(index))
      if (escape !== null) {
        out += escape[0]
        index += escape[0].length
        continue
      }
    }
    const codePoint = source.codePointAt(index)
    const ch = String.fromCodePoint(codePoint)
    const w = codePointWidth(codePoint)
    if (used + w > limit) break
    out += ch
    used += w
    index += ch.length
  }
  const reset = out.includes('\u001b') ? '\u001b[0m' : ''
  return `${out}…${reset}`
}
