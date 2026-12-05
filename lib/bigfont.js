/**
 * The 5-row dot-matrix wordmark, ported from dsh-TUI's `splashFonts.ts`
 * (github.com/ccch1mneyyy/dsh-TUI, MIT). Two faces are kept: the current
 * six-column `bold` and the older five-column `classic`.
 *
 * Glyphs are fixed width, so a word is just glyphs joined by one space and
 * every row measures the same — no layout solver needed for a single line.
 */

/** Six-column bold face (upstream default). */
const BOLD = {
  D: ['██▀▀▄▄', '██··██', '██··██', '██··██', '██▄▄▀▀'],
  E: ['██▀▀▀▀', '██····', '██▀▀▀·', '██····', '██▄▄▄▄'],
  P: ['██▀▀▄▄', '██··██', '██▄▄▀▀', '██····', '██····'],
  S: ['██▀▀▀▀', '██····', '·▀▀▀▀▄', '····██', '██▄▄▄▀'],
  K: ['██··██', '██·██·', '███···', '██·██·', '██··██'],
  H: ['██··██', '██··██', '██▀▀██', '██··██', '██··██'],
  A: ['·▄▀▀▄·', '██··██', '██▀▀██', '██··██', '██··██'],
  R: ['██▀▀▄▄', '██··██', '██▄▄▀▀', '██·██·', '██··██'],
  N: ['██··██', '███·██', '██·███', '██··██', '██··██'],
  I: ['▀▀██▀▀', '··██··', '··██··', '··██··', '▄▄██▄▄'],
  M: ['██··██', '██████', '██▀▀██', '██··██', '██··██'],
  Y: ['██··██', '██··██', '▀▀██▀▀', '··██··', '··██··'],
  W: ['██··██', '██··██', '██▄▄██', '██████', '██··██'],
  C: ['·▄▀▀▄▄', '██··▀▀', '██····', '██··▄▄', '·▀▄▄▀▀'],
  L: ['██····', '██····', '██····', '██····', '██▄▄▄▄'],
  U: ['██··██', '██··██', '██··██', '██··██', '·▀▄▄▀·'],
  O: ['·▄▀▀▄·', '██··██', '██··██', '██··██', '·▀▄▄▀·'],
  X: ['██··██', '·████·', '··██··', '·████·', '██··██'],
  T: ['▀▀██▀▀', '··██··', '··██··', '··██··', '··██··'],
}

/** Five-column classic face (pre-0.11 splash). */
const CLASSIC = {
  D: ['█▀▀▀▄', '█···█', '█···█', '█···█', '█▄▄▄▀'],
  E: ['█▀▀▀▀', '█····', '█▀▀▀·', '█····', '█▄▄▄▄'],
  P: ['█▀▀▀▄', '█···█', '█▄▄▄▀', '█····', '█····'],
  S: ['█▀▀▀▀', '█····', '·▀▀▀▄', '····█', '█▄▄▄▀'],
  K: ['█···█', '█·█··', '██···', '█·█··', '█···█'],
  H: ['█···█', '█···█', '█▀▀▀█', '█···█', '█···█'],
  A: ['·▄▀▄·', '█···█', '█▀▀▀█', '█···█', '█···█'],
  R: ['█▀▀▀▄', '█···█', '█▄▄▄▀', '█·█··', '█···█'],
  N: ['█···█', '██··█', '█·█·█', '█··██', '█···█'],
  I: ['▀▀█▀▀', '··█··', '··█··', '··█··', '▄▄█▄▄'],
  M: ['█···█', '██·██', '█·█·█', '█···█', '█···█'],
  Y: ['█···█', '█···█', '·█·█·', '··█··', '··█··'],
  W: ['█···█', '█···█', '█·█·█', '██·██', '█···█'],
  C: ['█▀▀▀▄', '█····', '█····', '█····', '█▄▄▄▀'],
  L: ['█····', '█····', '█····', '█····', '█▄▄▄▄'],
  U: ['█···█', '█···█', '█···█', '█···█', '·▀▄▀·'],
  O: ['·▄▀▄·', '█···█', '█···█', '█···█', '·▀▄▀·'],
  X: ['█···█', '·█·█·', '··█··', '·█·█·', '█···█'],
  T: ['▀▀█▀▀', '··█··', '··█··', '··█··', '··█··'],
}

const FACES = {
  bold: { glyphs: BOLD, width: 6, fallback: ['▄▄▄▄▄▄', '██··██', '██··██', '██··██', '▀▀▀▀▀▀'] },
  classic: { glyphs: CLASSIC, width: 5, fallback: ['▄▄▄▄▄', '█···█', '█···█', '█···█', '▀▀▀▀▀'] },
}

/**
 * Rows of one word in the chosen face.
 * @param {string} word
 * @param {'bold' | 'classic'} face
 * @param {number} [kerning] - blank columns between glyphs (upstream solves 1/2
 *   so two stacked words paint the same width)
 * @returns {string[]} five rows
 */
export function wordRows(word, face = 'bold', kerning = 1) {
  const font = FACES[face] ?? FACES.bold
  const rows = ['', '', '', '', '']
  const gap = ' '.repeat(Math.max(0, kerning))
  const letters = [...word.toUpperCase()]
  letters.forEach((letter, index) => {
    const glyph = font.glyphs[letter] ?? font.fallback
    for (let row = 0; row < 5; row += 1) {
      rows[row] += (index === 0 ? '' : gap) + glyph[row]
    }
  })
  return rows
}

/**
 * Width in columns of one word in the chosen face.
 * @param {string} word
 * @param {'bold' | 'classic'} face
 */
export function wordWidth(word, face = 'bold', kerning = 1) {
  const font = FACES[face] ?? FACES.bold
  const count = [...word].length
  return count === 0 ? 0 : count * font.width + (count - 1) * Math.max(0, kerning)
}

/**
 * Paint one word with the upstream gradient: a horizontal sweep across each
 * row, `from` at the left edge and `to` at the right.
 * @param {string} word
 * @param {object} theme
 * @param {{from: string, to: string, face?: 'bold' | 'classic', kerning?: number, width?: number}} options
 * @returns {string[]} five styled rows
 */
export function paintWord(word, theme, { from, to, face = 'bold', kerning = 1, width }) {
  const rows = wordRows(word, face, kerning).map((row) => row.replaceAll('·', ' '))
  const target = Math.max(...rows.map((row) => row.length), width ?? 0)
  const start = hexToRgb(from)
  const end = hexToRgb(to)
  return rows.map((row) => {
    const padded = row.padEnd(target)
    let out = ''
    let run = ''
    let runColour = ''
    for (let column = 0; column < padded.length; column += 1) {
      const t = target <= 1 ? 0 : column / (target - 1)
      const rgb = start.map((channel, i) => Math.round(channel + (end[i] - channel) * t))
      const hex = `#${rgb.map((value) => value.toString(16).padStart(2, '0')).join('')}`
      if (hex !== runColour) {
        if (run !== '') out += theme.fg(runColour)(run)
        run = ''
        runColour = hex
      }
      run += padded[column]
    }
    if (run !== '') out += theme.fg(runColour)(run)
    return out
  })
}

/** `#rrggbb` → [r, g, b]. */
function hexToRgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
}
