/**
 * Renderer checks that need no model call: chrome layout, input mapping, tool
 * cards, and the launch hero.
 *
 * Run: node test/render.test.mjs
 */
import assert from 'node:assert/strict'
import { stringWidth } from '../lib/ansi.js'
import { Terminal } from '../lib/screen.js'
import { TuiApp, compactTokens, cursorPosition, layoutInput, padTo } from '../lib/app.js'
import { describeToolCall, renderItems, resultText } from '../lib/render.js'
import { decodeKeys } from '../lib/keys.js'
import { createTheme } from '../lib/theme.js'

const theme = createTheme({ mode: 'none' })

/** Build a TuiApp-shaped object without booting the runtime. */
function fakeApp(rows = 24, columns = 90) {
  const app = Object.create(TuiApp.prototype)
  app.theme = theme
  app.term = { rows, columns }
  app.modal = null
  app.input = { buffer: '', cursor: 0 }
  app.running = false
  app.turnStartedAt = null
  app.spinner = 0
  app.usage = { input: 0, output: 0 }
  app.selection = { provider: 'deepseek-official', model: 'deepseek-flash' }
  app.currentModel = { provider: 'deepseek-official', model: 'deepseek-flash' }
  app.cwd = '/home/user/project'
  app.liveText = ''
  app.liveReasoning = ''
  app.pendingTools = []
  app.toolCount = 309
  app.contextLimit = 128000
  app.workingVerb = 'Thinking'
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

check('prompt box is exactly terminal width', () => {
  const app = fakeApp(24, 90)
  const block = app.renderPromptBlock(90)
  // The box is inset by a 2-column margin on both sides, so every box row is
  // width-2; the footer stays shorter than the screen edge on purpose.
  for (const line of block.lines.slice(0, -1)) {
    assert.equal(stringWidth(line), 88, `row "${line}" is ${stringWidth(line)} wide`)
  }
})

check('prompt box grows with a multiline draft', () => {
  const app = fakeApp(24, 90)
  app.input.buffer = 'line one\nline two\nline three'
  app.input.cursor = app.input.buffer.length
  const block = app.renderPromptBlock(90)
  // top border + three content rows + bottom border + footer
  assert.equal(block.lines.length, 6)
  assert.equal(block.cursorRow, 3)
})

check('live region never exceeds the screen', () => {
  const app = fakeApp(10, 80)
  app.running = true
  app.turnStartedAt = Date.now()
  const { lines } = app.liveRegion(80)
  assert.ok(lines.length <= 9, `region took ${lines.length} rows of 9`)
})

check('working line appears only while running', () => {
  const app = fakeApp(24, 90)
  assert.equal(app.renderWorking(90), '')
  app.running = true
  app.turnStartedAt = Date.now()
  assert.match(app.renderWorking(90), /Thinking/)
})

check('context bar reports the window and tool count', () => {
  const app = fakeApp(24, 90)
  app.usage = { input: 8000, output: 170 }
  const line = app.renderContextBar(90)
  assert.match(line, /8\.0k\/128k/)
  assert.match(line, /6%/)
  assert.match(line, /tools 309/)
  assert.equal(stringWidth(line), stringWidth(line.trimEnd()))
})

check('menu modal renders inside a box', () => {
  const app = fakeApp(24, 90)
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
  const block = app.renderModal(90)
  const text = block.lines.join('\n')
  assert.match(text, /╭/)
  assert.match(text, /resume a session/)
  assert.match(text, /session-b/)
  assert.equal(stringWidth(block.lines[0]), 90)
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

check('the / palette offers commands and model ids', () => {
  const app = fakeApp(30, 90)
  app.agent = { session: {} }
  app.ctx = { get: () => undefined }
  app.input.buffer = '/'
  app.input.cursor = 1
  const all = app.paletteItems()
  assert.ok(all.length >= 8, `only ${all.length} commands offered`)
  assert.ok(all.every((item) => item.label.startsWith('/')))
  app.input.buffer = '/mo'
  app.input.cursor = 3
  assert.deepEqual(app.paletteItems().map((item) => item.label), ['/model'])
  app.modelCatalog = [{ id: 'deepseek-flash', name: 'Flash' }, { id: 'deepseek-v4-pro', name: 'Pro' }]
  app.input.buffer = '/model '
  app.input.cursor = 7
  assert.deepEqual(app.paletteItems().map((item) => item.label), ['deepseek-flash', 'deepseek-v4-pro'])
  app.input.buffer = '/model v4'
  assert.deepEqual(app.paletteItems().map((item) => item.insert), ['/model deepseek-v4-pro'])
  assert.deepEqual(app.paletteItems.call({ ...app, paletteDismissed: true, input: { buffer: '/', cursor: 1 } }), [])
})

check('accepting the palette completes the draft without submitting', () => {
  const app = fakeApp(30, 90)
  app.agent = { session: {} }
  app.ctx = { get: () => undefined }
  app.scheduleRender = () => {}
  app.input.buffer = '/mo'
  app.input.cursor = 3
  assert.equal(app.acceptPalette(), true)
  assert.equal(app.input.buffer, '/model ')
  assert.equal(app.input.cursor, 7)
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

check('coloured themes never throw on a modal (regression: missing token)', () => {
  for (const mode of ['truecolor', '256']) {
    const coloured = createTheme({ mode })
    const app = Object.create(TuiApp.prototype)
    Object.assign(app, fakeApp(24, 90), { theme: coloured })
    app.modal = {
      kind: 'menu', title: 'approve bash?', detail: 'writes outside the workspace',
      options: [{ label: 'allow once' }, { label: 'reject' }],
      multiSelect: false, selected: new Set(), index: 0, resolve: () => {},
    }
    const block = app.renderModal(90)
    assert.ok(block.lines.length > 3)
  }
})

check('streaming text and pending tools reach the live region', () => {
  const app = fakeApp(30, 90)
  app.running = true
  app.turnStartedAt = Date.now()
  app.liveText = 'partial answer so far'
  app.liveReasoning = 'considering the request'
  app.pendingTools = [{ callId: 'c1', name: 'bash', summary: 'ls -la', status: 'running' }]
  const text = app.liveRegion(90).lines.join('\n')
  assert.match(text, /partial answer so far/)
  assert.match(text, /considering the request/)
  assert.match(text, /bash/)
  assert.match(text, /ls -la/)
})

check('a tall draft scrolls instead of dropping the prompt frame', () => {
  const app = fakeApp(24, 90)
  app.input.buffer = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n')
  app.input.cursor = app.input.buffer.length
  const block = app.renderPromptBlock(90, 23)
  const text = block.lines.join('\n')
  assert.match(text, /╭/)
  assert.match(text, /╰/)
  assert.equal(block.lines.length, 23)
  assert.ok(block.cursorRow > 0 && block.cursorRow < block.lines.length - 2)
})

check('the caret column matches the rendered caret cell', () => {
  const app = fakeApp(24, 90)
  app.input.buffer = 'abc'
  app.input.cursor = 0
  const block = app.renderPromptBlock(90)
  const row = block.lines[block.cursorRow]
  assert.equal(row[block.cursorCol], 'a', `column ${block.cursorCol} of "${row}"`)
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
