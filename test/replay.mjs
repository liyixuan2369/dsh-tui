/**
 * Minimal ANSI screen emulator: replays a captured byte stream and prints the
 * resulting screen, so rendering bugs are inspected as the terminal saw them
 * rather than guessed at from a screenshot.
 *
 * Usage: node replay.mjs <log> [cols] [rows]
 */
import { readFileSync } from 'node:fs'

const [, , path, colsArg, rowsArg] = process.argv
const cols = Number(colsArg ?? 100)
const rows = Number(rowsArg ?? 32)
const input = readFileSync(path, 'utf8')

const grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ' '))
let row = 0
let col = 0

function scroll() {
  grid.shift()
  grid.push(Array.from({ length: cols }, () => ' '))
}

function put(ch) {
  if (col >= cols) {
    col = 0
    row += 1
    if (row >= rows) { scroll(); row = rows - 1 }
  }
  grid[row][col] = ch
  col += 1
}

let index = 0
while (index < input.length) {
  const ch = input[index]
  if (ch === '\x1b') {
    const rest = input.slice(index)
    let match = /^\x1b\[(\d*)([A-Za-z])/.exec(rest)
    if (match !== null) {
      const count = match[1] === '' ? 1 : Number(match[1])
      const final = match[2]
      if (final === 'A') row = Math.max(0, row - count)
      else if (final === 'B') row = Math.min(rows - 1, row + count)
      else if (final === 'C') col = Math.min(cols - 1, col + count)
      else if (final === 'D') col = Math.max(0, col - count)
      else if (final === 'H') { row = 0; col = 0 }
      else if (final === 'J') {
        const mode = match[1] === '' ? '0' : match[1]
        if (mode === '2') {
          for (let r = 0; r < rows; r += 1) for (let c = 0; c < cols; c += 1) grid[r][c] = ' '
        } else if (mode === '0') {
          for (let c = col; c < cols; c += 1) grid[row][c] = ' '
          for (let r = row + 1; r < rows; r += 1) for (let c = 0; c < cols; c += 1) grid[r][c] = ' '
        }
      } else if (final === 'K') {
        for (let c = col; c < cols; c += 1) grid[row][c] = ' '
      }
      index += match[0].length
      continue
    }
    match = /^\x1b\[[?0-9;]*[a-zA-Z]/.exec(rest)
    if (match !== null) { index += match[0].length; continue }
    index += 1
    continue
  }
  if (ch === '\r') { col = 0; index += 1; continue }
  if (ch === '\n') {
    row += 1
    if (row >= rows) { scroll(); row = rows - 1 }
    index += 1
    continue
  }
  if (ch === '\x07' || ch === '\x00') { index += 1; continue }
  put(ch)
  index += 1
}

console.log(grid.map((line) => line.join('').replace(/\s+$/, '')).join('\n'))
console.log(`\n[cursor ${row},${col}] [${cols}x${rows}]`)
