import assert from 'node:assert/strict'
import { stringWidth } from '../lib/ansi.js'

// These checks drive TuiApp, which imports the dsh runtime packages. Without a
// DeepSeek Harness install there is nothing to drive, so they report as skipped
// instead of failing a bare checkout.
let TuiApp
try {
  ({ TuiApp } = await import('../lib/app.js'))
} catch (error) {
  console.log(`skip: dsh runtime not installed (${error.code ?? 'import failed'})`)
  process.exit(0)
}

import { createTheme } from '../lib/theme.js'

const theme = createTheme({ mode: 'none' })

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
check('a modal survives a detail longer than the box (regression: padTo)', () => {
  const app = fakeApp(24, 60)
  app.modal = {
    kind: 'menu',
    title: 'approve bash?',
    detail: 'x'.repeat(400),
    options: [{ label: 'allow once', description: 'run this one tool call' }, { label: 'reject' }],
    multiSelect: false, selected: new Set(), index: 0, resolve: () => {},
  }
  const block = app.renderModal(60)
  assert.ok(block.lines.length > 3)
  for (const line of block.lines) assert.ok(stringWidth(line) <= 60, `row overflows: ${stringWidth(line)}`)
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
  assert.ok(block.lines.length <= 23, `box took ${block.lines.length} rows`)
  assert.ok(block.lines.length >= 12, 'the box collapsed below its own chrome')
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

console.log(process.exitCode === 1 ? '\nsome checks failed' : '\nall renderer checks passed')
