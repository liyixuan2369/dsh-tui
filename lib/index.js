/**
 * `dsh-tui` — the terminal surface for DeepSeek Harness.
 *
 * The plugin mounts inside a normal dsh profile: dsh-base supplies the agent
 * loop, models, tools, persistence, sandbox and approvals, and this package
 * adds nothing but a terminal face. No HTTP server, no browser, no second
 * protocol — the UI subscribes to the same `session/event` and
 * `agent/assistant-stream` channels the Web client renders.
 *
 * @module dsh-tui
 */

import { createRequire } from 'node:module'
import { Terminal } from './screen.js'
import { TuiApp } from './app.js'
import { createTheme, detectColorMode } from './theme.js'

const require = createRequire(import.meta.url)
const { version } = require('../package.json')

/** Stable Cordis plugin name. */
export const name = 'tui-app'

/** The launcher's inner argument snapshot is the only boot dependency. */
export const inject = ['cmdlineArgs']

/**
 * The profile this surface was booted from, for the help text. The host hands
 * the plugin its own argv, which is authoritative; process.argv is the fallback.
 * @param {string[]} [argv]
 */
function profileName(argv = process.argv) {
  // The host tags every child with the profile it booted; argv no longer has
  // `--profile` by the time the plugin sees it.
  const tagged = /^dsh-profile\/(.+)$/.exec(process.env.DSH_USER_AGENT_SUFFIX ?? '')
  if (tagged !== null) return tagged[1]
  const flag = argv.findIndex((argument) => argument === '--profile' || argument === '-p')
  const value = flag === -1 ? undefined : argv[flag + 1]
  return typeof value === 'string' && value !== '' && !value.startsWith('-') ? value : 'tui'
}

/** Help text for `dsh --profile <name> --help`. */
const HELP = (profile) => `Usage: dsh --profile ${profile} [options]

An interactive terminal for DeepSeek Harness: streaming answers, tool cards,
approvals, and the full agent toolset — in one process, no browser.

Options:
  -r, --resume <id>            resume the persisted Session with this id
      --model <id>             start on this model (default: profile selection)
      --provider <id>          start on this provider route
      --effort <id>            reasoning effort for the selected model
      --permission-mode <name> apply a configured permission preset
      --cwd <path>             run in this directory instead of the current one
      --no-color               disable colour
  -h, --help                   show this help

Keys:
  enter        send · alt+enter inserts a newline
  ctrl+c       cancel the running turn · twice on an empty line quits
  ctrl+d       quit · ctrl+l redraw · up/down prompt history
  /help        list commands

Examples:
  dsh --profile ${profile}
  dsh --profile ${profile} --resume session-…
  dsh --profile ${profile} --model deepseek-v4.1-flash --effort high
`

/** Options this surface accepts before its own argument parser owns them. */
const VALUE_FLAGS = new Set(['-r', '--resume', '--model', '--provider', '--effort', '--permission-mode', '--cwd'])

/**
 * Parse the inner arguments handed over by the launcher.
 * @param {readonly string[]} argv
 * @returns {{resume?: string, continue?: boolean, model?: string, provider?: string, effort?: string, permissionMode?: string, cwd?: string, noColor: boolean, help: boolean, errors: string[]}}
 */
export function parseArgs(argv) {
  const options = { noColor: false, help: false, errors: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--') break
    if (argument === '-h' || argument === '--help') { options.help = true; continue }
    if (argument === '--no-color') { options.noColor = true; continue }
    if (argument === '--color') { options.noColor = false; continue }
    if (argument === '--continue' || argument === '-C') { options.continue = true; continue }
    const [flag, inline] = argument.startsWith('--') && argument.includes('=')
      ? [argument.slice(0, argument.indexOf('=')), argument.slice(argument.indexOf('=') + 1)]
      : [argument, undefined]
    if (!VALUE_FLAGS.has(flag)) {
      options.errors.push(`unknown option: ${argument}`)
      continue
    }
    const value = inline ?? argv[index + 1]
    if (value === undefined || value === '') {
      options.errors.push(`${flag} needs a value`)
      continue
    }
    if (inline === undefined) index += 1
    switch (flag) {
      case '-r':
      case '--resume': options.resume = value; break
      case '--model': options.model = value; break
      case '--provider': options.provider = value; break
      case '--effort': options.effort = value; break
      case '--permission-mode': options.permissionMode = value; break
      case '--cwd': options.cwd = value; break
      default: break
    }
  }
  return options
}

/**
 * Mount the terminal surface.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const argv = ctx.get('cmdlineArgs')?.get() ?? []
  const startup = parseArgs(argv)
  const profile = profileName(argv)
  const exit = ctx.get('appExit')

  if (startup.help) {
    process.stdout.write(HELP(profile))
    exit?.(0)
    return
  }
  if (startup.errors.length > 0) {
    for (const error of startup.errors) process.stderr.write(`dsh-tui: ${error}\n`)
    process.stderr.write(HELP(profile))
    exit?.(1)
    return
  }
  if (process.stdin.isTTY !== true) {
    process.stderr.write('dsh-tui: this surface needs an interactive terminal (stdin is not a TTY)\n')
    exit?.(1)
    return
  }
  if (startup.cwd !== undefined) {
    try {
      process.chdir(startup.cwd)
    } catch (error) {
      process.stderr.write(`dsh-tui: cannot enter ${startup.cwd}: ${error instanceof Error ? error.message : String(error)}\n`)
      exit?.(1)
      return
    }
  }

  // The terminal owns stdout: a plugin that logs there would print into the
  // middle of the live region. Keep the real writer for the renderer and route
  // every later stdout write to stderr, where diagnostics belong.
  const stdout = process.stdout
  const rawWrite = stdout.write.bind(stdout)
  const renderStream = {
    write: (chunk) => rawWrite(chunk),
    on: (...args) => stdout.on(...args),
    removeListener: (...args) => stdout.removeListener(...args),
    get columns() { return stdout.columns },
    get rows() { return stdout.rows },
  }
  stdout.write = (...args) => process.stderr.write(...args)

  const theme = createTheme({ mode: detectColorMode(process.stdout, startup.noColor === true) })
  const terminal = new Terminal({ out: renderStream, input: process.stdin, style: theme })
  const app = new TuiApp({ ctx, terminal, theme, startup, err: process.stderr, version })

  // Approvals: the terminal is the last answerer in the chain for its own Agent.
  ctx.on('approval/request', async (request, next) => {
    if (process.env.DSH_TUI_DEBUG !== undefined) {
      app.onDiagnostic(`[approval] asked tool=${request.toolName} same=${request.agent === app.agent}\n`)
    }
    if (app.agent === undefined || request.agent !== app.agent) return next()
    const choice = await app.askMenu({
      title: `approve ${request.toolName}?`,
      detail: request.reason ?? '',
      options: [
        { label: 'allow once', description: 'run this one tool call' },
        { label: 'reject', description: 'refuse and tell the model' },
      ],
    })
    if (choice === null) return 'cancelled'
    return choice[0] === 'allow once' ? 'allowed-once' : 'rejected'
  })

  // Structured questions from tools such as ask_user_question.
  ctx.on('user-questions/request', async (request, next) => {
    if (app.agent === undefined || request.agent !== app.agent) return next()
    const answers = []
    for (const question of request.questions ?? []) {
      const title = question.header ?? 'question'
      const detail = [question.question, question.detail].filter(Boolean).join('\n\n')
      if (Array.isArray(question.options) && question.options.length > 0) {
        const selected = await app.askMenu({
          title,
          detail,
          options: question.options.map((option) => ({ label: option.label, description: option.description })),
          multiSelect: question.multiSelect === true,
        })
        if (selected === null) return { cancelled: true }
        answers.push({ id: question.id, selected })
      } else {
        const answer = await app.askText({ title, detail })
        if (answer === null) return { cancelled: true }
        answers.push({ id: question.id, selected: [], custom: answer })
      }
    }
    return { answers }
  })

  // A stray rejection must never take the terminal down mid-session.
  const onRejection = (reason) => {
    const text = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
    app.onDiagnostic(`unhandled rejection: ${text}\n`)
  }
  process.on('unhandledRejection', onRejection)

  ctx.effect(() => {
    void app.start().catch((error) => {
      app.restoreStderr?.()
      terminal.close()
      const detail = error instanceof Error
        ? (process.env.DSH_TUI_DEBUG === undefined ? error.message : (error.stack ?? error.message))
        : String(error)
      process.stderr.write(`dsh-tui: ${detail}\n`)
      exit?.(1)
    })
    return () => {
      process.removeListener('unhandledRejection', onRejection)
      if (!app.closed) {
        app.closed = true
        terminal.close()
      }
    }
  })
}
