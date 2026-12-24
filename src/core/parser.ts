import type { ParseError, ParseResult } from '../types.js'
import { setOwn } from './record.js'

const HORIZONTAL_WHITESPACE = String.raw`[^\S\r\n]`
const ENV_ENTRY_SOURCE = String.raw`^${HORIZONTAL_WHITESPACE}*(?:export${HORIZONTAL_WHITESPACE}+)?([\w.-]+)(?:${HORIZONTAL_WHITESPACE}*=${HORIZONTAL_WHITESPACE}*|:${HORIZONTAL_WHITESPACE}+)(${HORIZONTAL_WHITESPACE}*'(?:\\'|[^'])*'|${HORIZONTAL_WHITESPACE}*"(?:\\"|[^"])*"|${HORIZONTAL_WHITESPACE}*\x60(?:\\\x60|[^\x60])*\x60|[^#\r\n]+)?${HORIZONTAL_WHITESPACE}*(?:#.*)?$`
const MAX_PARSE_ERRORS = 100

const KEY_CHAR_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint8Array(128)
  for (let c = 48; c <= 57; c++) table[c] = 1 // 0-9
  for (let c = 65; c <= 90; c++) table[c] = 1 // A-Z
  for (let c = 97; c <= 122; c++) table[c] = 1 // a-z
  table[95] = 1 // _
  table[46] = 1 // .
  table[45] = 1 // -
  return table
})()

interface ParseDiagnostics {
  errors: ParseError[]
  truncated: boolean
}

/**
 * Parse .env content with the dotenv-compatible API.
 *
 * @param content - The .env content to parse
 * @returns Parsed environment variables
 */
export function parse(content: string | Buffer): Record<string, string> {
  return parseContent(content, false).parsed
}

/**
 * Parse .env content and return line-numbered format errors.
 *
 * @param content - The .env content to parse
 * @returns Parsed environment variables and format errors
 */
export function parseDetailed(
  content: string | Buffer
): ParseResult {
  return parseContent(content, true)
}

function isHwsCode(c: number): boolean {
  if (c < 128) return c === 32 || c === 9 || c === 11 || c === 12
  return (
    c === 0x00a0 ||
    c === 0xfeff ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  )
}

function skipHws(source: string, pos: number, len: number): number {
  while (pos < len) {
    const c = source.charCodeAt(pos)
    if (c === 32 || c === 9 || (c < 128 ? c === 11 || c === 12 : isHwsCode(c))) {
      pos++
      continue
    }
    break
  }
  return pos
}

function parseContent(content: string | Buffer, collectErrors: boolean): ParseResult {
  const raw = typeof content === 'string' ? content : content.toString()
  const source = raw.includes('\r') ? raw.replace(/\r\n?/g, '\n') : raw

  // U+2028/U+2029 act as RegExp multiline terminators; O(1) false on Latin-1 strings
  if (source.includes('\u2028') || source.includes('\u2029')) {
    return parseContentRegex(source, collectErrors)
  }

  const len = source.length
  const parsed: Record<string, string> = {}
  const diagnostics: ParseDiagnostics = { errors: [], truncated: false }
  const mayHaveNul = collectErrors && source.includes('\0')
  let nextHash = source.indexOf('#')

  let pos = 0
  let currentLine = 1

  while (pos < len) {
    const entryLine = currentLine
    let c = source.charCodeAt(pos)

    // Fast path: skip leading horizontal whitespace only when needed
    if (c === 32 || c === 9 || c === 11 || c === 12 || c >= 128) {
      pos = skipHws(source, pos, len)
      if (pos >= len) break
      c = source.charCodeAt(pos)
    }

    // Empty line
    if (c === 10) {
      pos++
      currentLine++
      continue
    }

    // Full-line comment
    if (c === 35) {
      const nl = source.indexOf('\n', pos + 1)
      if (nl === -1) break
      pos = nl + 1
      currentLine++
      continue
    }

    // Parse key
    let keyStart = pos
    while (pos < len) {
      const kc = source.charCodeAt(pos)
      if (kc < 128 && KEY_CHAR_TABLE[kc] === 1) {
        pos++
        continue
      }
      break
    }
    let keyEnd = pos

    if (keyEnd === keyStart) {
      if (collectErrors) {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line: entryLine,
          message: 'Invalid environment entry',
        })
      }
      const nl = source.indexOf('\n', pos)
      if (nl === -1) break
      pos = nl + 1
      currentLine++
      continue
    }

    // Optional `export<hws>+` prefix with exact regex backtracking when followed by `=`
    if (
      keyEnd - keyStart === 6 &&
      source.charCodeAt(keyStart) === 101 &&
      source.charCodeAt(keyStart + 1) === 120 &&
      source.charCodeAt(keyStart + 2) === 112 &&
      source.charCodeAt(keyStart + 3) === 111 &&
      source.charCodeAt(keyStart + 4) === 114 &&
      source.charCodeAt(keyStart + 5) === 116 &&
      pos < len &&
      isHwsCode(source.charCodeAt(pos))
    ) {
      const afterExport = skipHws(source, pos + 1, len)
      if (afterExport < len) {
        const nextCode = source.charCodeAt(afterExport)
        if (nextCode < 128 && KEY_CHAR_TABLE[nextCode] === 1) {
          keyStart = afterExport
          pos = afterExport + 1
          while (pos < len) {
            const kc = source.charCodeAt(pos)
            if (kc < 128 && KEY_CHAR_TABLE[kc] === 1) {
              pos++
              continue
            }
            break
          }
          keyEnd = pos
        }
      }
    }

    // Parse separator: `[^\S\r\n]*=[^\S\r\n]*` OR `:[^\S\r\n]+`
    let hasSeparator = false
    if (pos < len) {
      const sc = source.charCodeAt(pos)
      if (sc === 61) {
        // Common case: `KEY=...` with no space before `=`
        pos++
        if (pos < len) {
          const ac = source.charCodeAt(pos)
          if (ac === 32 || ac === 9 || ac === 11 || ac === 12 || ac >= 128) {
            pos = skipHws(source, pos, len)
          }
        }
        hasSeparator = true
      } else if (sc === 58) {
        // `:` requires at least one horizontal whitespace immediately after
        if (pos + 1 < len && isHwsCode(source.charCodeAt(pos + 1))) {
          pos = skipHws(source, pos + 2, len)
          hasSeparator = true
        }
      } else if (isHwsCode(sc)) {
        pos = skipHws(source, pos + 1, len)
        if (pos < len && source.charCodeAt(pos) === 61) {
          pos = skipHws(source, pos + 1, len)
          hasSeparator = true
        }
      }
    }

    if (!hasSeparator) {
      if (collectErrors) {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line: entryLine,
          message: 'Invalid environment entry',
        })
      }
      const nl = source.indexOf('\n', pos)
      if (nl === -1) break
      pos = nl + 1
      currentLine++
      continue
    }

    const key = source.slice(keyStart, keyEnd)
    let value = ''

    if (pos < len) {
      const valStart = pos
      const q = source.charCodeAt(valStart)

      if (q === 10) {
        pos++
        currentLine++
      } else if (q === 35) {
        const nl = source.indexOf('\n', valStart + 1)
        if (nl === -1) {
          pos = len
        } else {
          pos = nl + 1
          currentLine++
        }
      } else {
        let matchedQuoted = false

        if (q === 34 || q === 39 || q === 96) {
          let p = valStart + 1
          let newlinesInQuote = 0
          let hasBackslash = false
          // Rightmost escaped quote (`\q`) whose tail matches `[^\S\r\n]*(?:#.*)?$`,
          // matching greedy regex backtracking of `(?:\\q|[^q])*q` in O(N).
          let fallbackQuotePos = -1
          let fallbackTail = -1
          let fallbackTailCode = -1
          let fallbackNewlines = 0

          while (p < len) {
            const vc = source.charCodeAt(p)
            if (vc === 92) {
              hasBackslash = true
              if (p + 1 < len && source.charCodeAt(p + 1) === q) {
                const escTail = skipHws(source, p + 2, len)
                if (escTail >= len) {
                  fallbackQuotePos = p + 1
                  fallbackTail = len
                  fallbackTailCode = -1
                  fallbackNewlines = newlinesInQuote
                } else {
                  const etc = source.charCodeAt(escTail)
                  if (etc === 10 || etc === 35) {
                    fallbackQuotePos = p + 1
                    fallbackTail = escTail
                    fallbackTailCode = etc
                    fallbackNewlines = newlinesInQuote
                  }
                }
                p += 2
                continue
              }
              p++
              continue
            }
            if (vc === q) {
              const tail = skipHws(source, p + 1, len)
              const tc = tail >= len ? -1 : source.charCodeAt(tail)
              if (tc === -1 || tc === 10 || tc === 35) {
                fallbackQuotePos = p
                fallbackTail = tail
                fallbackTailCode = tc
                fallbackNewlines = newlinesInQuote
              }
              break
            }
            if (vc === 10) newlinesInQuote++
            p++
          }

          if (fallbackQuotePos !== -1) {
            value = source.slice(valStart + 1, fallbackQuotePos)
            if (q === 34 && hasBackslash) {
              value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
            }
            if (fallbackTailCode === -1) {
              pos = len
              currentLine += fallbackNewlines
            } else if (fallbackTailCode === 10) {
              pos = fallbackTail + 1
              currentLine += fallbackNewlines + 1
            } else {
              const nl = source.indexOf('\n', fallbackTail + 1)
              if (nl === -1) {
                pos = len
                currentLine += fallbackNewlines
              } else {
                pos = nl + 1
                currentLine += fallbackNewlines + 1
              }
            }
            matchedQuoted = true
          }
        }

        if (!matchedQuoted) {
          // Unquoted branch (including backtracked quotes): `[^#\r\n]+`
          const nl = source.indexOf('\n', valStart)
          const lineEnd = nl === -1 ? len : nl
          if (nextHash !== -1 && nextHash < valStart) {
            nextHash = source.indexOf('#', valStart)
          }
          const valEnd = nextHash !== -1 && nextHash < lineEnd ? nextHash : lineEnd

          let trimEnd = valEnd
          while (trimEnd > valStart && isHwsCode(source.charCodeAt(trimEnd - 1))) {
            trimEnd--
          }

          value = source.slice(valStart, trimEnd)

          if (q === 34 || q === 39 || q === 96) {
            if (value.length > 0 && value.charCodeAt(value.length - 1) === q) {
              value = value.slice(1, -1)
            }
            if (q === 34 && value.includes('\\')) {
              value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
            }
          }

          if (nl === -1) {
            pos = len
          } else {
            pos = nl + 1
            currentLine++
          }
        }
      }
    }

    if (collectErrors) {
      if (mayHaveNul && value.includes('\0')) {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line: entryLine,
          message: 'Environment values cannot contain NUL characters',
        })
      } else if (key === '__proto__') {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line: entryLine,
          message: 'Environment keys cannot use "__proto__"',
        })
      } else {
        parsed[key] = value
      }
    } else if (key !== '__proto__') {
      parsed[key] = value
    }
  }

  return { parsed, errors: diagnostics.errors }
}

/** Exact per-call regex fallback used only when input contains U+2028 or U+2029 line separators. */
function parseContentRegex(source: string, collectErrors: boolean): ParseResult {
  const parsed: Record<string, string> = {}
  const diagnostics: ParseDiagnostics = { errors: [], truncated: false }
  const entryPattern = new RegExp(ENV_ENTRY_SOURCE, 'gm')
  let checkedOffset = 0
  let currentLine = 1

  let match: RegExpExecArray | null
  while ((match = entryPattern.exec(source)) !== null) {
    if (collectErrors) {
      currentLine = collectInvalidLines(
        source,
        checkedOffset,
        match.index,
        currentLine,
        diagnostics
      )
    }

    const key = match[1]
    if (!key) continue

    let value = (match[2] ?? '').trim()
    const quote = value[0]
    if (
      (quote === '"' || quote === "'" || quote === '`') &&
      value.at(-1) === quote
    ) {
      value = value.slice(1, -1)
    }
    if (quote === '"') {
      value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
    }

    if (collectErrors) {
      if (value.includes('\0')) {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line: currentLine,
          message: 'Environment values cannot contain NUL characters',
        })
      } else if (key === '__proto__') {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line: currentLine,
          message: 'Environment keys cannot use "__proto__"',
        })
      } else {
        setOwn(parsed, key, value)
      }
    } else if (key !== '__proto__') {
      setOwn(parsed, key, value)
    }

    for (let i = 0; i < match[0].length; i++) {
      if (match[0].charCodeAt(i) === 10) currentLine++
    }
    checkedOffset = entryPattern.lastIndex
  }

  if (collectErrors) {
    collectInvalidLines(source, checkedOffset, source.length, currentLine, diagnostics)
  }

  return { parsed, errors: diagnostics.errors }
}

function collectInvalidLines(
  source: string,
  start: number,
  end: number,
  firstLine: number,
  diagnostics: ParseDiagnostics
): number {
  let line = firstLine
  let lineStart = start

  for (let index = start; index <= end; index++) {
    if (index < end && source.charCodeAt(index) !== 10) continue

    let i = lineStart
    while (i < index) {
      const c = source.charCodeAt(i)
      if (isHwsCode(c) || c === 0x2028 || c === 0x2029) {
        i++
        continue
      }
      if (c !== 35) {
        addParseError(diagnostics, {
          code: 'INVALID_ENTRY',
          line,
          message: 'Invalid environment entry',
        })
      }
      break
    }

    if (index < end) line++
    lineStart = index + 1
  }

  return line
}

function addParseError(
  diagnostics: ParseDiagnostics,
  error: ParseError
): void {
  if (diagnostics.errors.length < MAX_PARSE_ERRORS) {
    diagnostics.errors.push(error)
    return
  }

  if (!diagnostics.truncated) {
    diagnostics.errors.push({
      code: 'TOO_MANY_ERRORS',
      line: error.line,
      message: `Additional parse errors were omitted after ${MAX_PARSE_ERRORS} errors`,
    })
    diagnostics.truncated = true
  }
}
