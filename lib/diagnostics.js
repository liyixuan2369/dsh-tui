/**
 * stderr routing for the terminal surface.
 *
 * A TUI that appends to the terminal cannot tolerate a stray write: one line
 * printed by a plugin shifts every row below it, so the next erase leaves a
 * ghost of the previous frame. Everything that would have gone to stderr is
 * handed to the app instead, which renders it as a dim notice inside its own
 * layout.
 */

/** @type {((text: string) => void) | undefined} */
let sink

/**
 * Take over `process.stderr.write` until the returned restore runs.
 * @param {(text: string) => void} onText - receives every written chunk
 * @returns {() => void} restore the original writer
 */
export function installStderrRouter(onText) {
  sink = onText
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk, encoding, callback) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    try {
      sink?.(text)
    } catch {
      original(text)
    }
    if (typeof encoding === 'function') encoding()
    else if (typeof callback === 'function') callback()
    return true
  }
  return () => {
    sink = undefined
    process.stderr.write = original
  }
}

/**
 * Write a diagnostic even while the router is installed (fatal paths).
 * @param {string} text
 */
export function writeThrough(text) {
  process.stderr.write(text)
}
