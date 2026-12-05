/**
 * Raw-input decoding: turns stdin byte chunks into discrete key / text / paste
 * events, including partial escape sequences that arrive split across reads.
 *
 * The decoder is pure: feed it bytes, get events back. The 25 ms lone-Escape
 * timeout lives in the terminal layer, which owns the clock.
 */

/** Bracketed-paste delimiters (enabled by the terminal layer). */
const PASTE_OPEN = '\x1b[200~'
const PASTE_CLOSE = '\x1b[201~'

/** Control bytes with a stable meaning. */
const CONTROL = {
  '\x00': 'ctrl+space',
  '\x01': 'ctrl+a',
  '\x02': 'ctrl+b',
  '\x03': 'ctrl+c',
  '\x04': 'ctrl+d',
  '\x05': 'ctrl+e',
  '\x06': 'ctrl+f',
  '\x07': 'ctrl+g',
  '\x08': 'backspace',
  '\x09': 'tab',
  '\x0a': 'enter',
  '\x0b': 'ctrl+k',
  '\x0c': 'ctrl+l',
  '\x0d': 'enter',
  '\x0e': 'ctrl+n',
  '\x0f': 'ctrl+o',
  '\x10': 'ctrl+p',
  '\x11': 'ctrl+q',
  '\x12': 'ctrl+r',
  '\x13': 'ctrl+s',
  '\x14': 'ctrl+t',
  '\x15': 'ctrl+u',
  '\x16': 'ctrl+v',
  '\x17': 'ctrl+w',
  '\x18': 'ctrl+x',
  '\x19': 'ctrl+y',
  '\x1a': 'ctrl+z',
  '\x1c': 'ctrl+\\',
  '\x1d': 'ctrl+]',
  '\x1e': 'ctrl+^',
  '\x1f': 'ctrl+_',
  '\x7f': 'backspace',
}

/** CSI final-byte → logical name. */
const CSI = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'shift+tab',
  '1~': 'home',
  '2~': 'insert',
  '3~': 'delete',
  '4~': 'end',
  '5~': 'pageup',
  '6~': 'pagedown',
  '7~': 'home',
  '8~': 'end',
}

/**
 * Decode complete events from `buffer`.
 * @param {string} buffer - accumulated raw input
 * @returns {{events: Array<object>, rest: string}} decoded events plus the incomplete tail
 */
export function decodeKeys(buffer) {
  const events = []
  let index = 0
  while (index < buffer.length) {
    const rest = buffer.slice(index)
    if (rest.startsWith(PASTE_OPEN)) {
      const end = rest.indexOf(PASTE_CLOSE, PASTE_OPEN.length)
      if (end === -1) break
      events.push({ type: 'paste', text: rest.slice(PASTE_OPEN.length, end) })
      index += end + PASTE_CLOSE.length
      continue
    }
    if (rest.startsWith('\x1b')) {
      // CSI / SS3 sequences.
      const csi = /^\x1b\[([0-9;?]*)([A-Za-z~])/.exec(rest) ?? /^\x1bO([0-9;]*)([A-Za-z])/.exec(rest)
      if (csi !== null) {
        const [, params, final] = csi
        const key = CSI[`${params}${final}`] ?? CSI[final] ?? `csi:${params}${final}`
        // Modified sequences: \x1b[1;5A, \x1b[1;3C, ...
        const modifier = /^([1-9]);([0-9]+)$/.exec(params)
        if (modifier !== null) {
          const mod = Number(modifier[2]) - 1
          const flags = []
          if (mod & 1) flags.push('shift')
          if (mod & 2) flags.push('alt')
          if (mod & 4) flags.push('ctrl')
          const base = CSI[final] ?? `csi:${final}`
          events.push({ type: 'key', name: base, alt: flags.includes('alt'), ctrl: flags.includes('ctrl'), shift: flags.includes('shift') })
        } else {
          events.push({ type: 'key', name: key, alt: false, ctrl: false, shift: false })
        }
        index += csi[0].length
        continue
      }
      // Alt + key, or a lone Escape that another chunk never completed.
      if (rest.length === 1) break
      const next = rest[1]
      if (next === '\x1b') {
        events.push({ type: 'key', name: 'escape', alt: false, ctrl: false, shift: false })
        index += 1
        continue
      }
      // ESC followed by a control byte is Alt+that key: terminals send
      // `\x1b\r` for alt+enter, not Escape then Enter.
      const named = CONTROL[next]
      if (named !== undefined) {
        events.push({ type: 'key', name: named, alt: true, ctrl: false, shift: false })
        index += 2
        continue
      }
      events.push({ type: 'key', name: next, alt: true, ctrl: false, shift: false })
      index += 2
      continue
    }
    const ch = rest[0]
    if (CONTROL[ch] !== undefined) {
      events.push({ type: 'key', name: CONTROL[ch], alt: false, ctrl: ch !== '\x7f' && ch !== '\x08' && ch !== '\x0a' && ch !== '\x0d' && ch !== '\x09', shift: false })
      index += 1
      continue
    }
    // Plain text: consume the run up to the next control byte or escape.
    let end = index
    while (end < buffer.length) {
      const ch2 = buffer[end]
      if (ch2 === '\x1b' || CONTROL[ch2] !== undefined) break
      end += 1
    }
    if (end === index) {
      index += 1
      continue
    }
    events.push({ type: 'text', text: buffer.slice(index, end) })
    index = end
  }
  return { events, rest: buffer.slice(index) }
}
