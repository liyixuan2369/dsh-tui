/**
 * Renderer unit checks that need no model call: modality of the live region,
 * input layout, and the transcript renderers.
 *
 * Run: node test/render.test.mjs
 */
import assert from 'node:assert/strict'
import { createStyle } from '../lib/ansi.js'
import { Terminal } from '../lib/screen.js'
import { TuiApp, cursorPosition, layoutInput } from '../lib/app.js'
import { describeToolCall, renderItems, resultText } from '../lib/render.js'

const style = createStyle(false)

/** Build a TuiApp-shaped object without booting the runtime. */
function fakeApp(rows = 24) {
  const app = Object.create(TuiApp.prototype)
  app.style = style
  app.term = { rows, columns: 80 }
  app.modal = null
  app.input = { buffer: '', cursor: 0 }
  app.running = false
  app.turnStartedAt = null
  app.spinner = 0
  app.usage = { input: 0, output: 0 }
  app.selection = { provider: 'deepseek-official', model: 'deepseek-flash' }
  app.currentModel = { provider: 'deepseek-official', model: 'deepseek-flash' }
  app.cwd = '/home/user'
  app.liveText = ''
  app.liveReasoning = ''
  app.pendingTools = []
  return app
}

function check(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    console.log(`FAIL ${name}: ${error.message}`)
    process.exitCode = 1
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

check('live region never exceeds the screen', () => {
  const app = fakeApp(10)
  app.liveText = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n')
  const { lines, cursor } = app.liveRegion(80)
  assert.ok(lines.length <= 9, `region took ${lines.length} rows of 9`)
  assert.ok(cursor.row >= 0 && cursor.row < lines.length)
})

check('menu modal renders options and hints', () => {
  const app = fakeApp(20)
  app.modal = {
    kind: 'menu',
    title: 'resume a session',
    detail: 'choose one',
    options: [{ label: 'session-a' }, { label: 'session-b', description: 'two hours ago' }],
    multiSelect: false,
    selected: new Set(),
    index: 1,
    resolve: () => {},
  }
  const { lines } = app.liveRegion(80)
  const text = lines.join('\n')
  assert.match(text, /resume a session/)
  assert.match(text, /session-b/)
  assert.match(text, /enter select/)
})

check('text modal places the cursor in its value', () => {
  const app = fakeApp(20)
  app.modal = { kind: 'text', title: 'answer', detail: '', value: 'abc', cursor: 3, resolve: () => {} }
  const { lines, cursor } = app.liveRegion(80)
  assert.match(lines.join('\n'), /abc/)
  assert.equal(cursor.col, 4 + 3)
})

check('status line reports readiness and tokens', () => {
  const app = fakeApp(20)
  app.usage = { input: 8000, output: 170 }
  const line = app.renderStatus(80)
  assert.match(line, /ready/)
  assert.match(line, /ctx 8\.0k/)
})

check('tool rendering elides long results', () => {
  const item = {
    kind: 'tool',
    name: 'bash',
    summary: 'seq 1 40',
    status: 'ok',
    result: Array.from({ length: 40 }, (_, index) => String(index + 1)).join('\n'),
  }
  const lines = renderItems([item], 80, style)
  assert.ok(lines.length < 20, `tool card took ${lines.length} rows`)
  assert.match(lines.join('\n'), /\+28 lines/)
})

check('tool call summaries are tool-aware', () => {
  assert.equal(describeToolCall('bash', '{"command":"ls -la"}').summary, 'ls -la')
  assert.equal(describeToolCall('read', '{"path":"/etc/hosts"}').summary, '/etc/hosts')
  assert.equal(resultText([{ type: 'text', text: 'hi' }]), 'hi')
})

check('prose renders fenced code with a gutter', () => {
  const lines = renderItems([{ kind: 'assistant', text: 'Run:\n```sh\nls -la\n```' }], 40, style)
  assert.match(lines.join('\n'), /┌─ sh/)
  assert.match(lines.join('\n'), /│ ls -la/)
  assert.match(lines.join('\n'), /└─/)
})

check('erase sequence walks back to the region top', () => {
  const term = new Terminal({ out: { write() {}, on() {}, removeListener() {}, columns: 80, rows: 24 }, input: {}, style })
  term.liveRows = 3
  term.cursorRow = 2
  assert.equal(term.eraseSequence(), '\r\x1b[2A\x1b[0J')
  term.liveRows = 1
  term.cursorRow = 0
  assert.equal(term.eraseSequence(), '\r\x1b[0J')
  term.liveRows = 0
  assert.equal(term.eraseSequence(), '')
})

console.log(process.exitCode === 1 ? '\nsome checks failed' : '\nall renderer checks passed')
