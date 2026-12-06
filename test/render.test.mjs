import assert from 'node:assert/strict'
import { codePointWidth, stringWidth, truncate } from '../lib/ansi.js'
import { Terminal } from '../lib/screen.js'
import { compactTokens, cursorPosition, layoutInput, padTo } from '../lib/text.js'
import { describeToolCall, renderItems, renderHero, resultText } from '../lib/render.js'
import { decodeKeys } from '../lib/keys.js'
import { createTheme } from '../lib/theme.js'
import { paintWord, wordWidth } from '../lib/bigfont.js'

const theme = createTheme({ mode: 'none' })

function check(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.log(`FAIL ${name}: ${error.message}`)
  }
}

check('input wraps and maps the cursor', () => {
  const rows = layoutInput('hello world', 5)
  assert.deepEqual(rows.map((row) => row.text), ['hello', ' worl', 'd'])
  assert.deepEqual(cursorPosition(rows, 11), { row: 2, col: 1 })
  assert.deepEqual(cursorPosition(rows, 0), { row: 0, col: 0 })
})
check('multiline input keeps an explicit newline', () => {
  const rows = layoutInput('a\nbb', 10)
  assert.deepEqual(rows.map((row) => row.text), ['a', 'bb'])
  assert.deepEqual(cursorPosition(rows, 3), { row: 1, col: 1 })
})
check('tool rendering elides long results and colors the dot', () => {
  const item = {
    kind: 'tool',
    name: 'bash',
    summary: 'seq 1 40',
    status: 'ok',
    result: Array.from({ length: 40 }, (_, index) => String(index + 1)).join('\n'),
  }
  const lines = renderItems([item], 80, theme)
  assert.ok(lines.length < 20, `tool card took ${lines.length} rows`)
  assert.match(lines.join('\n'), /\+28 lines/)
  assert.match(lines[0], /•/)
})
check('tool call summaries are tool-aware', () => {
  assert.equal(describeToolCall('bash', '{"command":"ls -la"}').summary, 'ls -la')
  assert.equal(describeToolCall('read', '{"path":"/etc/hosts"}').summary, '/etc/hosts')
  assert.equal(resultText([{ type: 'text', text: 'hi' }]), 'hi')
})
check('prose renders fenced code with a gutter', () => {
  const lines = renderItems([{ kind: 'assistant', text: 'Run:\n```sh\nls -la\n```' }], 40, theme)
  const text = lines.join('\n')
  assert.match(text, /┌─ sh/)
  assert.match(text, /│ ls -la/)
  assert.match(text, /└─/)
})
check('hero shows the wordmark and fits narrow terminals', () => {
  const wide = renderItems([{ kind: 'hero', version: '0.1.0', model: 'deepseek-flash', tagline: 'hi' }], 100, theme)
  assert.ok(wide.some((line) => line.includes('█')))
  assert.ok(wide[0].includes('dsh-TUI'))
  const narrow = renderItems([{ kind: 'hero', version: '0.1.0', model: 'm' }], 40, theme)
  assert.ok(narrow.every((line) => stringWidth(line) <= 40))
})
check('token counts compact like the status line', () => {
  assert.equal(compactTokens(812), '812')
  assert.equal(compactTokens(8000), '8.0k')
  assert.equal(compactTokens(231_400), '231k')
  assert.equal(compactTokens(1_200_000), '1.2M')
})
check('padding respects display width', () => {
  assert.equal(stringWidth(padTo('会话', 10)), 10)
  assert.equal(stringWidth(padTo('abc', 6)), 6)
})
check('erase sequence walks back to the region top', () => {
  const term = new Terminal({ out: { write() {}, on() {}, removeListener() {}, columns: 80, rows: 24 }, input: {}, style: theme })
  term.liveRows = 3
  term.cursorRow = 2
  assert.equal(term.eraseSequence(), '\r\x1b[2A\x1b[0J')
  term.liveRows = 1
  term.cursorRow = 0
  assert.equal(term.eraseSequence(), '\r\x1b[0J')
  term.liveRows = 0
  assert.equal(term.eraseSequence(), '')
})
check('emoji cost two cells and never split a surrogate pair', () => {
  const rows = layoutInput('a👨‍💻b', 4)
  assert.equal(rows.map((row) => row.text).join(''), 'a👨‍💻b')
  assert.ok(rows.every((row) => stringWidth(row.text) <= 4))
})
check('alt+enter decodes as a newline request, not submit', () => {
  const result = decodeKeys('\x1b\r')
  assert.deepEqual(result.events, [{ type: 'key', name: 'enter', alt: true, ctrl: false, shift: false }])
})
check('close() restores the terminal even for a fresh surface', () => {
  const written = []
  const term = new Terminal({
    out: { write: (chunk) => written.push(chunk), on() {}, removeListener() {}, columns: 80, rows: 24 },
    input: { isTTY: false, on() {}, removeListener() {}, pause() {}, resume() {} },
    style: theme,
  })
  term.start({ onKey: () => {}, onResize: () => {} })
  term.close()
  const tail = written.join('')
  assert.match(tail, /\x1b\[\?2004l/, 'bracketed paste left enabled')
  assert.match(tail, /\x1b\[\?25h/, 'cursor left hidden')
})

console.log(process.exitCode === 1 ? '\nsome checks failed' : '\nall renderer checks passed')
