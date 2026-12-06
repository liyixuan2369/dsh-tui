/**
 * Pure text geometry for the prompt: rows, cursor, padding and token counts.
 * Kept free of runtime imports so it can be exercised without a dsh install.
 */
import { codePointWidth, stringWidth, truncate } from './ansi.js'

/**
 * Lay out an input buffer into rows at most `width` display columns wide.
 * Offsets stay in UTF-16 units (what the terminal gives us), while widths come
 * from the same code-point table the renderer uses, so emoji cost two cells and
 * a surrogate pair is never split across a wrap.
 * @param {string} buffer
 * @param {number} width
 * @returns {{text: string, start: number, end: number, width: number}[]}
 */
export function layoutInput(buffer, width) {
  const rows = []
  let row = { text: '', width: 0, start: 0 }
  let index = 0
  while (index < buffer.length) {
    const codePoint = buffer.codePointAt(index)
    const ch = String.fromCodePoint(codePoint ?? 0)
    if (ch === '\n') {
      rows.push({ ...row, end: index })
      index += 1
      row = { text: '', width: 0, start: index }
      continue
    }
    const w = codePointWidth(codePoint ?? 0)
    if (row.width + w > width && row.text !== '') {
      rows.push({ ...row, end: index })
      row = { text: '', width: 0, start: index }
    }
    row.text += ch
    row.width += w
    index += ch.length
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
  let col = 0
  for (const ch of chosen.text.slice(0, offset)) col += codePointWidth(ch.codePointAt(0) ?? 0)
  return { row: rows.indexOf(chosen), col }
}

/** Pad styled text to `width` display columns. */
export function padTo(text, width) {
  const contentWidth = stringWidth(text)
  if (contentWidth >= width) return truncate(text, width)
  return text + ' '.repeat(width - contentWidth)
}

/** Compact token counts: 812, 8.0k, 1.2M. */
export function compactTokens(value) {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1000) return String(Math.round(value))
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`
  return `${(value / 1_000_000).toFixed(1)}M`
}
