import type { ExpandOptions, ExpansionErrorCode } from '../types.js'

const DEFAULT_MAX_DEPTH = 64
const MAX_ALLOWED_DEPTH = 256
const DEFAULT_MAX_OUTPUT_LENGTH = 1024 * 1024
const DEFAULT_MAX_TOTAL_OUTPUT_LENGTH = 16 * 1024 * 1024
const DEFAULT_MAX_EXPANSION_WORK_LENGTH = 16 * 1024 * 1024
const EMPTY_EXPAND_OPTIONS: ExpandOptions = Object.freeze({})

interface ExpansionToken {
  end: number
  name: string
  defaultValue?: string
}

export class ExpansionError extends Error {
  readonly code: ExpansionErrorCode
  readonly variable?: string

  constructor(code: ExpansionErrorCode, message: string, variable?: string) {
    super(message)
    this.name = 'ExpansionError'
    this.code = code
    if (variable !== undefined) this.variable = variable
  }
}

class ExpansionEngine {
  private readonly lookupParsed: Record<string, string>
  private readonly processEnv: NodeJS.ProcessEnv
  private readonly recursive: boolean
  private readonly maxDepth: number
  private readonly maxOutputLength: number
  private readonly maxTotalOutputLength: number
  private readonly maxExpansionWorkLength: number

  private memo: Map<string, string> | undefined
  private lastMemoId: string | undefined
  private activeIds: Set<string> | undefined
  private activeStack: Array<{ id: string; label: string }> | undefined
  private expansionWorkLength = 0
  private memoizedLength = 0

  constructor(
    lookupParsed: Record<string, string>,
    processEnv: NodeJS.ProcessEnv,
    recursive: boolean,
    maxDepth: number,
    maxOutputLength: number,
    maxTotalOutputLength: number,
    maxExpansionWorkLength: number
  ) {
    this.lookupParsed = lookupParsed
    this.processEnv = processEnv
    this.recursive = recursive
    this.maxDepth = maxDepth
    this.maxOutputLength = maxOutputLength
    this.maxTotalOutputLength = maxTotalOutputLength
    this.maxExpansionWorkLength = maxExpansionWorkLength
  }

  private checkOutputLength(nextLength: number, variable?: string): number {
    if (nextLength > this.maxOutputLength) {
      throw new ExpansionError(
        'MAX_OUTPUT_LENGTH',
        `Variable expansion exceeded ${this.maxOutputLength} characters${
          variable ? ` for "${variable}"` : ''
        }`,
        variable
      )
    }
    return nextLength
  }

  private recordExpansionWork(length: number, variable?: string): void {
    const nextLength = this.expansionWorkLength + length
    if (nextLength > this.maxExpansionWorkLength) {
      throw new ExpansionError(
        'MAX_EXPANSION_WORK_LENGTH',
        `Variable expansion exceeded ${this.maxExpansionWorkLength} intermediate characters${
          variable ? ` for "${variable}"` : ''
        }`,
        variable
      )
    }
    this.expansionWorkLength = nextLength
  }

  private readMemo(id: string): string | undefined {
    const m = this.memo
    if (m === undefined) return undefined
    const value = m.get(id)
    if (value !== undefined && id !== this.lastMemoId) {
      m.delete(id)
      m.set(id, value)
      this.lastMemoId = id
    }
    return value
  }

  private memoize(id: string, value: string): void {
    if (value.length > this.maxTotalOutputLength) return
    const m = (this.memo ??= new Map<string, string>())

    while (
      m.size > 0 &&
      this.memoizedLength + value.length > this.maxTotalOutputLength
    ) {
      const oldest = m.entries().next().value as
        | [string, string]
        | undefined
      if (!oldest) break
      m.delete(oldest[0])
      if (oldest[0] === this.lastMemoId) this.lastMemoId = undefined
      this.memoizedLength -= oldest[1].length
    }

    m.set(id, value)
    this.lastMemoId = id
    this.memoizedLength += value.length
  }

  private unescapeReference(value: string, variable?: string): string {
    this.recordExpansionWork(value.length, variable)
    return unescapeDollars(value)
  }

  resolveNode(
    id: string,
    label: string,
    rawValue: string,
    depth: number
  ): string {
    const cached = this.readMemo(id)
    if (cached !== undefined) return cached

    const ids = (this.activeIds ??= new Set<string>())
    const stack = (this.activeStack ??= [])

    if (ids.has(id)) {
      const cycleStart = stack.findIndex((entry) => entry.id === id)
      const cycle = [...stack.slice(cycleStart).map((entry) => entry.label), label]
      throw new ExpansionError(
        'CYCLE',
        `Variable expansion found a cycle: ${cycle.join(' -> ')}`,
        label
      )
    }

    if (depth > this.maxDepth) {
      throw new ExpansionError(
        'MAX_DEPTH',
        `Variable expansion exceeded a depth of ${this.maxDepth} for "${label}"`,
        label
      )
    }

    ids.add(id)
    stack.push({ id, label })
    try {
      const value = this.expandTemplate(rawValue, depth, label)
      this.memoize(id, value)
      return value
    } finally {
      stack.pop()
      ids.delete(id)
    }
  }

  private resolveReference(
    name: string,
    defaultValue: string | undefined,
    original: string,
    depth: number,
    owner?: string
  ): string {
    let value: string | undefined

    if (Object.hasOwn(this.lookupParsed, name)) {
      const rawValue = this.lookupParsed[name]!
      value = this.recursive
        ? this.resolveNode(`parsed:${name}`, name, rawValue, depth + 1)
        : this.unescapeReference(rawValue, name)
    } else if (Object.hasOwn(this.processEnv, name)) {
      const rawValue = this.processEnv[name]
      if (rawValue !== undefined) {
        value = this.recursive
          ? this.resolveNode(`process:${name}`, name, rawValue, depth + 1)
          : this.unescapeReference(rawValue, name)
      }
    }

    if ((value === undefined || value === '') && defaultValue !== undefined) {
      return this.recursive
        ? this.resolveNode(
            `default:${owner ?? ''}:${name}:${depth}:${defaultValue}`,
            `${name} default`,
            defaultValue,
            depth + 1
          )
        : this.unescapeReference(defaultValue, `${name} default`)
    }

    return value === undefined ? original : value
  }

  private expandTemplate(value: string, depth: number, owner?: string): string {
    if (depth > this.maxDepth) {
      throw new ExpansionError(
        'MAX_DEPTH',
        `Variable expansion exceeded a depth of ${this.maxDepth}${
          owner ? ` for "${owner}"` : ''
        }`,
        owner
      )
    }

    let dollar = value.indexOf('$')
    if (dollar === -1) {
      this.checkOutputLength(value.length, owner)
      return value
    }

    this.recordExpansionWork(value.length, owner)

    let output = ''
    let length = 0
    let cursor = 0
    let index = 0

    while (dollar !== -1) {
      if (dollar > index && value.charCodeAt(dollar - 1) === 92) {
        const prefixLen = dollar - 1 - cursor
        if (prefixLen > 0) {
          length = this.checkOutputLength(length + prefixLen, owner)
          output += value.slice(cursor, dollar - 1)
        }
        length = this.checkOutputLength(length + 1, owner)
        output += '$'
        index = dollar + 1
        cursor = index
        dollar = value.indexOf('$', index)
        continue
      }

      const token = readExpansionToken(value, dollar)
      if (!token) {
        index = dollar + 1
        dollar = value.indexOf('$', index)
        continue
      }

      const prefixLen = dollar - cursor
      if (prefixLen > 0) {
        length = this.checkOutputLength(length + prefixLen, owner)
        output += value.slice(cursor, dollar)
      }

      const original = value.slice(dollar, token.end)
      const replacement = this.resolveReference(
        token.name,
        token.defaultValue,
        original,
        depth,
        owner
      )
      if (replacement.length > 0) {
        length = this.checkOutputLength(length + replacement.length, owner)
        output += replacement
      }

      index = token.end
      cursor = index
      dollar = value.indexOf('$', index)
    }

    const tailLen = value.length - cursor
    if (tailLen > 0) {
      length = this.checkOutputLength(length + tailLen, owner)
      output += cursor === 0 ? value : value.slice(cursor)
    }

    this.recordExpansionWork(length, owner)
    return output
  }
}

/**
 * Expand variable references in parsed environment variables.
 *
 * Supports:
 * - $VAR syntax
 * - ${VAR} syntax
 * - ${VAR:-default} with default values
 * - \$VAR for a literal dollar reference
 *
 * @param parsed - Values to expand
 * @param options - Expansion options
 * @returns Expanded environment variables
 */
export function expand(
  parsed: Record<string, string>,
  options: ExpandOptions = EMPTY_EXPAND_OPTIONS
): Record<string, string> {
  if (Object.hasOwn(parsed, '__proto__')) {
    throw new TypeError('Environment keys cannot use "__proto__"')
  }

  // Read and validate options sequentially to preserve getter evaluation order
  // while avoiding a `{}` allocation when options are omitted.
  let processEnv: NodeJS.ProcessEnv
  let lookupParsed: Record<string, string>
  let recursive: boolean
  let maxDepth: number
  let maxOutputLength: number
  let maxTotalOutputLength: number
  let maxExpansionWorkLength: number

  if (options === EMPTY_EXPAND_OPTIONS) {
    processEnv = process.env
    lookupParsed = parsed
    recursive = true
    maxDepth = DEFAULT_MAX_DEPTH
    maxOutputLength = DEFAULT_MAX_OUTPUT_LENGTH
    maxTotalOutputLength = DEFAULT_MAX_TOTAL_OUTPUT_LENGTH
    maxExpansionWorkLength = DEFAULT_MAX_EXPANSION_WORK_LENGTH
  } else {
    processEnv = options.processEnv ?? process.env
    lookupParsed = options.parsed ?? parsed
    recursive = options.recursive ?? true
    maxDepth = positiveInteger(
      options.maxDepth,
      DEFAULT_MAX_DEPTH,
      'maxDepth',
      MAX_ALLOWED_DEPTH
    )
    maxOutputLength = positiveInteger(
      options.maxOutputLength,
      DEFAULT_MAX_OUTPUT_LENGTH,
      'maxOutputLength'
    )
    maxTotalOutputLength = positiveInteger(
      options.maxTotalOutputLength,
      DEFAULT_MAX_TOTAL_OUTPUT_LENGTH,
      'maxTotalOutputLength'
    )
    maxExpansionWorkLength = positiveInteger(
      options.maxExpansionWorkLength,
      DEFAULT_MAX_EXPANSION_WORK_LENGTH,
      'maxExpansionWorkLength'
    )
  }

  const entries = Object.entries(parsed)
  const expanded: Record<string, string> = {}
  let totalOutputLength = 0
  let engine: ExpansionEngine | undefined

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const key = entry[0]
    const value = entry[1]

    let result: string
    if (value.indexOf('$') === -1) {
      result = value
    } else {
      engine ??= new ExpansionEngine(
        lookupParsed,
        processEnv,
        recursive,
        maxDepth,
        maxOutputLength,
        maxTotalOutputLength,
        maxExpansionWorkLength
      )
      result =
        recursive && Object.hasOwn(lookupParsed, key) && lookupParsed[key] === value
          ? engine.resolveNode(`parsed:${key}`, key, value, 0)
          : engine.resolveNode(`output:${key}`, key, value, 0)
    }

    if (result.length > maxOutputLength) {
      throw new ExpansionError(
        'MAX_OUTPUT_LENGTH',
        `Variable expansion exceeded ${maxOutputLength} characters for "${key}"`,
        key
      )
    }
    const nextTotal = totalOutputLength + result.length
    if (nextTotal > maxTotalOutputLength) {
      throw new ExpansionError(
        'MAX_TOTAL_OUTPUT_LENGTH',
        `Variable expansion exceeded ${maxTotalOutputLength} total characters for "${key}"`,
        key
      )
    }
    totalOutputLength = nextTotal
    expanded[key] = result
  }

  return expanded
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
  maximum?: number
): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`)
  }
  if (maximum !== undefined && value > maximum) {
    throw new TypeError(`${name} must be at most ${maximum}`)
  }
  return value
}

function unescapeDollars(value: string): string {
  return value.includes('\\$') ? value.replace(/\\\$/g, '$') : value
}

function readExpansionToken(
  value: string,
  start: number
): ExpansionToken | undefined {
  const len = value.length
  if (start + 1 >= len) return undefined
  const next = value.charCodeAt(start + 1)
  if (next === 123) return readBracedToken(value, start) // '{'
  if (!((next >= 65 && next <= 90) || next === 95)) return undefined // [A-Z_]

  let end = start + 2
  while (end < len) {
    const c = value.charCodeAt(end)
    if ((c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95) {
      end++
      continue
    }
    break
  }
  return { end, name: value.slice(start + 1, end) }
}

function readBracedToken(
  value: string,
  start: number
): ExpansionToken | undefined {
  const len = value.length
  const nameStart = start + 2
  let index = nameStart

  while (index < len) {
    const code = value.charCodeAt(index)
    if (code === 36) return undefined // '$'

    if (code === 125) { // '}'
      if (index === nameStart) return undefined
      return {
        end: index + 1,
        name: value.slice(nameStart, index).trim(),
      }
    }

    if (code === 58) { // ':'
      if (index === nameStart || value.charCodeAt(index + 1) !== 45) return undefined // '-'
      const defaultStart = index + 2
      index = defaultStart

      while (index < len) {
        const dc = value.charCodeAt(index)
        if (dc === 92) { // '\\'
          if (index + 1 >= len) return undefined
          index += 2
          continue
        }
        if (dc === 36 && value.charCodeAt(index + 1) === 123) { // '${'
          return undefined
        }
        if (dc === 125) { // '}'
          return {
            end: index + 1,
            name: value.slice(nameStart, defaultStart - 2).trim(),
            defaultValue: value.slice(defaultStart, index),
          }
        }
        index++
      }

      return undefined
    }

    index++
  }

  return undefined
}
