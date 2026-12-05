/**
 * Terminal ownership: raw input, the committed transcript, and the redrawn
 * "live" region pinned to the bottom of the screen.
 *
 * The design is append-only on purpose. Finished content is written to the
 * terminal once and then belongs to the terminal's own scrollback, so native
 * scrolling, search, and copy keep working and no cursor maths can corrupt it.
 * Only the live region (streaming text, pending tool cards, the prompt) is
 * erased and repainted, and it is repainted in a single write so it never
 * flickers.
 */

import { StringDecoder } from 'node:string_decoder'
import { decodeKeys } from './keys.js'

/** Escape sequences this module owns. */
const ESC = {
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  bracketOn: '\x1b[?2004h',
  bracketOff: '\x1b[?2004l',
  clearToEnd: '\x1b[0J',
  clearScreen: '\x1b[2J',
  home: '\x1b[H',
  reset: '\x1b[0m',
}

export class Terminal {
  /**
   * @param {object} options
   * @param {NodeJS.WriteStream} options.out
   * @param {NodeJS.ReadStream} options.input
   * @param {object} options.style - palette from `createStyle`
   */
  constructor({ out, input, style }) {
    this.out = out
    this.input = input
    this.style = style
    this.decoder = new StringDecoder('utf8')
    this.buffer = ''
    /** Rows currently occupied by the live region. */
    this.liveRows = 0
    /** Row offset of the cursor inside the live region. */
    this.cursorRow = 0
    this.keyHandler = () => {}
    this.resizeHandler = () => {}
    this.escapeTimer = null
    this.started = false
    this.onData = this.handleData.bind(this)
    this.onResize = this.handleResize.bind(this)
    this.disposed = false
  }

  /** Terminal width in columns, falling back to the environment then 80. */
  get columns() {
    const width = this.out.columns !== undefined && this.out.columns > 0
      ? this.out.columns
      : Number(process.env.COLUMNS) || 80
    return Math.max(20, width)
  }

  /** Terminal height in rows, falling back to the environment then 24. */
  get rows() {
    const height = this.out.rows !== undefined && this.out.rows > 0
      ? this.out.rows
      : Number(process.env.LINES) || 24
    return Math.max(8, height)
  }

  /**
   * Take over the terminal.
   * @param {{onKey: (event: object) => void, onResize: () => void}} handlers
   */
  start({ onKey, onResize }) {
    this.keyHandler = onKey
    this.resizeHandler = onResize
    this.started = true
    if (this.input.isTTY) this.input.setRawMode(true)
    this.input.resume?.()
    this.input.on('data', this.onData)
    this.out.on('resize', this.onResize)
    this.write(`${ESC.bracketOn}${ESC.hideCursor}`)
  }

  /** Restore the terminal and stop listening. */
  close() {
    if (this.disposed) return
    if (this.escapeTimer !== null) clearTimeout(this.escapeTimer)
    this.input.removeListener('data', this.onData)
    this.out.removeListener('resize', this.onResize)
    // Restore the terminal BEFORE flipping `disposed`: write() is a no-op once
    // the surface is dead, and a hidden cursor or stuck bracketed paste would
    // otherwise leak into the user's shell.
    const tail = this.liveRows > 0 ? '\r\n' : ''
    this.out.write(`${ESC.reset}${ESC.bracketOff}${ESC.showCursor}${tail}`)
    this.liveRows = 0
    this.disposed = true
    if (this.started && this.input.isTTY) this.input.setRawMode(false)
    this.input.pause?.()
  }

  /** @param {string} chunk */
  write(chunk) {
    if (chunk === '' || this.disposed) return
    this.out.write(chunk)
  }

  /** @param {Buffer|string} chunk */
  handleData(chunk) {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    const { events, rest } = decodeKeys(this.buffer)
    this.buffer = rest
    for (const event of events) this.keyHandler(event)
    if (this.escapeTimer !== null) {
      clearTimeout(this.escapeTimer)
      this.escapeTimer = null
    }
    if (this.buffer === '\x1b') {
      // A lone Escape byte may be the whole key or the head of a sequence that
      // a slow terminal has not finished sending; wait briefly, then commit.
      this.escapeTimer = setTimeout(() => {
        this.escapeTimer = null
        const pending = this.buffer
        this.buffer = ''
        if (pending === '\x1b') this.keyHandler({ type: 'key', name: 'escape', alt: false, ctrl: false, shift: false })
        else this.handleData(pending)
      }, 25)
      this.escapeTimer.unref?.()
    }
  }

  handleResize() {
    this.resizeHandler()
  }

  /**
   * Erase the live region: from the cursor to the bottom of the screen, back up
   * to the first live row, clear downward.
   * @returns {string} the erase sequence
   */
  eraseSequence() {
    if (this.liveRows === 0) return ''
    const down = this.liveRows - 1 - this.cursorRow
    let out = '\r'
    if (down > 0) out += `\x1b[${down}B`
    if (this.liveRows > 1) out += `\x1b[${this.liveRows - 1}A`
    out += ESC.clearToEnd
    this.liveRows = 0
    this.cursorRow = 0
    return out
  }

  /**
   * Append finished lines above the live region.
   * @param {string[]} lines - pre-wrapped lines, one terminal row each
   */
  commit(lines) {
    if (lines.length === 0) return
    const erase = this.eraseSequence()
    this.write(`${erase}${lines.map((line) => `${line}\r\n`).join('')}`)
  }

  /**
   * Clear the visible screen and reprint everything; used on resize and ^L.
   * @param {string[]} lines
   */
  reset(lines) {
    this.liveRows = 0
    this.cursorRow = 0
    this.write(`${ESC.clearScreen}${ESC.home}`)
    if (lines.length > 0) this.write(`${lines.map((line) => `${line}\r\n`).join('')}`)
  }

  /**
   * Repaint the live region and place the cursor inside it.
   * @param {string[]} lines - pre-wrapped lines, at most `rows - 1`
   * @param {{row: number, col: number}} cursor - 0-based row inside `lines`
   */
  flush(lines, cursor = { row: 0, col: 0 }) {
    const erase = this.eraseSequence()
    // No trailing newline: on the last screen row it would scroll the whole
    // screen by one and leave the erase arithmetic off by a row.
    const body = lines.join('\r\n')
    this.liveRows = lines.length
    this.cursorRow = Math.max(0, Math.min(cursor.row, Math.max(0, lines.length - 1)))
    let move = ''
    if (lines.length > 0) {
      // The cursor sits at the end of the final line; return to column 0 and
      // walk up to the caret row.
      move = '\r'
      const up = this.liveRows - 1 - this.cursorRow
      if (up > 0) move += `\x1b[${up}A`
      if (cursor.col > 0) move += `\x1b[${cursor.col}C`
    }
    this.write(`${erase}${body}${move}`)
  }
}
