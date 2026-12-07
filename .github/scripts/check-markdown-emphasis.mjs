#!/usr/bin/env node
// Fails when a Markdown file contains emphasis that GitHub renders as literal asterisks.
//
// Chinese text puts full-width punctuation right next to the bold markers, and CommonMark's
// flanking rule rejects those runs: `**适合谁：**想用` and `工具**。交给 AI**` both show the
// asterisks verbatim. The fix is to move the punctuation outside the span:
//   `**适合谁**：想用` and `工具。**交给 AI**`
//
// Only fenced code blocks and inline code spans are inspected for the marker, and text inside
// them is never checked, so glob patterns such as `workflows/**` are left alone.
//
// Usage: node .github/scripts/check-markdown-emphasis.mjs [dir]

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'))
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.flow', '.hs'])
// CommonMark counts ASCII punctuation and anything in Unicode category P as punctuation.
// Uses \p{P} so full-width marks, 「」 and 、 are all recognised, not just a hand-picked list.
const ASCII_PUNCT = /[!-/:-@[-`{-~]/
const isSpace = (ch) => ch === undefined || /\s/.test(ch)
const isPunct = (ch) => ch !== undefined && (ASCII_PUNCT.test(ch) || /\p{P}/u.test(ch))

function markdownFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) markdownFiles(abs, out)
    else if (name.endsWith('.md')) out.push(abs)
  }
  return out
}

/** Prose text only: fenced blocks removed, inline code spans blanked out. */
function proseLines(text) {
  const lines = text.split(/\r?\n/)
  const out = []
  let fence = null
  lines.forEach((line, i) => {
    const open = line.match(/^\s*(`{3,}|~{3,})/)
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null
      return
    }
    if (open) {
      fence = open[1]
      return
    }
    out.push([i + 1, line.replace(/``[^`]*``|`[^`\n]*`/g, (m) => ' '.repeat(m.length))])
  })
  return out
}

/** Offsets of `**` runs, ignoring single `*`. */
function boldRuns(line) {
  const runs = []
  for (let i = 0; i < line.length - 1; i++) {
    if (line[i] !== '*' || line[i + 1] !== '*') continue
    if (line[i + 2] === '*') { i += 2; continue }
    runs.push(i)
    i += 1
  }
  return runs
}

function problems(line) {
  const found = []
  const runs = boldRuns(line)
  if (runs.length === 0 || runs.length % 2 !== 0) return found
  for (let k = 0; k < runs.length; k += 2) {
    const open = runs[k]
    const close = runs[k + 1]
    const before = line[open - 1]
    const afterOpen = line[open + 2]
    const beforeClose = line[close - 1]
    const afterClose = line[close + 2]
    // Opening run must be left-flanking: not followed by punctuation unless preceded by space/punctuation.
    if (isPunct(afterOpen) && !isSpace(before) && !isPunct(before)) {
      found.push({ open, why: `the opening ** is followed by "${afterOpen}" and preceded by "${before}"` })
    }
    // Closing run must be right-flanking: not preceded by punctuation unless followed by space/punctuation.
    if (isPunct(beforeClose) && !isSpace(afterClose) && !isPunct(afterClose)) {
      found.push({ open, why: `the closing ** is preceded by "${beforeClose}" and followed by "${afterClose}"` })
    }
  }
  return found
}

const failures = []
for (const file of markdownFiles(ROOT)) {
  const rel = relative(ROOT, file).split(sep).join('/')
  for (const [lineNo, line] of proseLines(readFileSync(file, 'utf8'))) {
    for (const hit of problems(line)) {
      failures.push(`${rel}:${lineNo}: ${hit.why}; move the punctuation outside the bold span\n    ${line.trim()}`)
    }
  }
}

if (failures.length) {
  console.error('Markdown emphasis that GitHub renders as literal asterisks:\n')
  for (const f of failures) console.error('  ' + f)
  console.error(`\n${failures.length} problem(s). Write **文字**：说明 instead of **文字：**说明.`)
  process.exit(1)
}
console.log(`Markdown emphasis OK (${markdownFiles(ROOT).length} files).`)
