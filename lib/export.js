/**
 * Session export: turn the transcript the terminal is showing into Markdown.
 *
 * Pure on purpose — the caller owns the file write, and the tests can feed it
 * item lists without a runtime.
 */

/** Escape a line so a stray backtick run cannot break the fence around it. */
function fence(text, language = '') {
  const body = String(text).replace(/\s+$/, '')
  let ticks = '```'
  while (body.includes(ticks)) ticks += '`'
  return `${ticks}${language}\n${body}\n${ticks}`
}

/** Trim a tool result to something readable in a document. */
function clip(text, lines = 20, chars = 2000) {
  const source = String(text ?? '').replace(/\s+$/, '')
  if (source === '') return ''
  const rows = source.split('\n')
  const kept = rows.slice(0, lines).join('\n').slice(0, chars)
  const dropped = rows.length - Math.min(rows.length, lines)
  const truncated = kept.length < source.length || dropped > 0
  return truncated ? `${kept}\n… (${dropped > 0 ? `${dropped} more lines` : 'truncated'})` : kept
}

/**
 * Render one transcript into a Markdown document.
 * @param {{sessionId?: string, model?: string, cwd?: string, startedAt?: number}} meta
 * @param {{kind: string, text?: string, name?: string, summary?: string, detail?: string,
 *          status?: string, result?: string, error?: string, tone?: string}[]} items
 * @returns {string}
 */
export function exportMarkdown(meta, items) {
  const lines = []
  const title = meta.title ?? 'DeepSeek Harness session'
  lines.push(`# ${title}`)
  lines.push('')
  const facts = []
  if (meta.sessionId) facts.push(`- session: \`${meta.sessionId}\``)
  if (meta.model) facts.push(`- model: \`${meta.model}\``)
  if (meta.cwd) facts.push(`- cwd: \`${meta.cwd}\``)
  if (meta.startedAt) facts.push(`- exported: ${new Date().toISOString()}`)
  if (facts.length > 0) {
    lines.push(...facts)
    lines.push('')
  }
  lines.push('---')
  lines.push('')

  let wrote = false
  for (const item of items) {
    switch (item.kind) {
      case 'user':
        lines.push('## You')
        lines.push('')
        lines.push(String(item.text ?? '').trim())
        lines.push('')
        wrote = true
        break
      case 'assistant':
        lines.push('## Assistant')
        lines.push('')
        lines.push(String(item.text ?? '').trim())
        lines.push('')
        wrote = true
        break
      case 'reasoning':
        lines.push('<details><summary>thinking</summary>')
        lines.push('')
        lines.push(fence(clip(item.text, 40, 4000), 'text'))
        lines.push('')
        lines.push('</details>')
        lines.push('')
        break
      case 'tool': {
        const status = item.status === 'error' ? ' (failed)' : item.status === 'running' ? ' (running)' : ''
        lines.push(`### Tool: \`${item.name}\`${status}`)
        lines.push('')
        if (item.summary) lines.push(fence(item.summary, 'sh'))
        const body = clip(item.result ?? '')
        if (body !== '') {
          lines.push('')
          lines.push(fence(body, 'text'))
        }
        if (item.error) {
          lines.push('')
          lines.push(`> ${item.error}`)
        }
        lines.push('')
        wrote = true
        break
      }
      case 'notice':
        lines.push(`> ${String(item.text ?? '').trim().split('\n').join('\n> ')}`)
        lines.push('')
        break
      default:
        break
    }
  }
  if (!wrote) lines.push('_empty session_')
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}

/** A filename that sorts next to its session and is safe on every platform. */
export function exportFilename(sessionId, stamp = new Date()) {
  const id = String(sessionId ?? 'session').replace(/[^A-Za-z0-9-]/g, '').slice(0, 24)
  const date = stamp.toISOString().slice(0, 19).replace(/[:T]/g, '-')
  return `dsh-${id}-${date}.md`
}
