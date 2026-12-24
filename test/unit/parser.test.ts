import { describe, expect, it } from 'vitest'
import dotenv from 'dotenv'
import { parse, parseDetailed } from '../../src/core/parser.js'

describe('parser', () => {
  describe('dotenv-compatible parse API', () => {
    it('returns the parsed record directly', () => {
      expect(parse('KEY=value\nFOO=bar')).toEqual({ KEY: 'value', FOO: 'bar' })
    })

    it('accepts Buffer input', () => {
      expect(parse(Buffer.from('KEY=value'))).toEqual({ KEY: 'value' })
    })

    it('does not consume the next entry after an empty value', () => {
      const content = 'EMPTY=\nNEXT=value\n\nLAST=done'

      expect(parse(content)).toEqual(dotenv.parse(content))
      expect(parse(content)).toEqual({
        EMPTY: '',
        NEXT: 'value',
        LAST: 'done',
      })
    })

    const compatibilityCases: Array<[string, string]> = [
      ['simple values', 'KEY=value\nEMPTY='],
      ['supported key characters', 'my.key=value\nmy-key=other\nMY_KEY_123=data'],
      ['export prefix', 'export KEY=value\nOTHER=data'],
      ['colon delimiter', 'KEY: value'],
      ['comments', '# comment\nA=value#comment\nB="value # text" # comment'],
      ['quote styles', 'A="double value"\nB=\'single value\'\nC=`backtick value`'],
      ['double-quote newlines', 'A="line1\\nline2\\rline3"'],
      ['single-quote escapes', "A='line1\\nline2'"],
      ['escaped double quote', 'A="say \\"hello\\""'],
      ['multiline value', 'A="line1\nline2"\nB=after'],
      ['Windows line endings', 'A=one\r\nB=two\r\n'],
      ['whitespace', '  A  =  value  \nB="  quoted  "'],
      ['invalid entries', 'A=one\nINVALID ENTRY\nB=two'],
    ]

    for (const [name, content] of compatibilityCases) {
      it(`matches dotenv for ${name}`, () => {
        expect(parse(content)).toEqual(dotenv.parse(content))
      })
    }
  })

  describe('parseDetailed API', () => {
    it('returns parsed values and line-numbered errors', () => {
      const result = parseDetailed('A=one\nINVALID ENTRY\nB=two')

      expect(result.parsed).toEqual({ A: 'one', B: 'two' })
      expect(result.errors).toEqual([
        {
          code: 'INVALID_ENTRY',
          line: 2,
          message: 'Invalid environment entry',
        },
      ])
    })

    it('does not include invalid content in error messages', () => {
      const result = parseDetailed('API_KEY fictitious-secret')

      expect(result.errors[0]?.message).toBe('Invalid environment entry')
      expect(result.errors[0]?.code).toBe('INVALID_ENTRY')
      expect(result.errors[0]?.message).not.toContain('fictitious-secret')
    })

    it('reports NUL values without returning them', () => {
      const result = parseDetailed('GOOD=value\nBAD="before\0after"')

      expect(result.parsed).toEqual({ GOOD: 'value' })
      expect(result.errors).toEqual([
        {
          code: 'INVALID_ENTRY',
          line: 2,
          message: 'Environment values cannot contain NUL characters',
        },
      ])
    })

    it('rejects __proto__ and stores other prototype-like names', () => {
      const result = parse('__proto__=proto\nconstructor=ctor\ntoString=text')

      expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
      expect(Object.hasOwn(result, '__proto__')).toBe(false)
      expect(Object.hasOwn(result, 'constructor')).toBe(true)
      expect(Object.hasOwn(result, 'toString')).toBe(true)
      expect(result.constructor).toBe('ctor')
      expect(result.toString).toBe('text')
    })

    it('reports __proto__ as an invalid detailed entry', () => {
      const result = parseDetailed('__proto__=proto\nSAFE=value')

      expect(result.parsed).toEqual({ SAFE: 'value' })
      expect(result.errors).toEqual([
        {
          code: 'INVALID_ENTRY',
          line: 1,
          message: 'Environment keys cannot use "__proto__"',
        },
      ])
    })

    it('does not report comments or empty lines', () => {
      const result = parseDetailed('# comment\n\nA=value\n')

      expect(result.parsed).toEqual({ A: 'value' })
      expect(result.errors).toEqual([])
    })

    it('does not report lines inside multiline quoted values', () => {
      const result = parseDetailed('A="line1\nline2\nline3"')

      expect(result.parsed.A).toBe('line1\nline2\nline3')
      expect(result.errors).toEqual([])
    })

    it('reports special-entry errors on the physical entry line', () => {
      const result = parseDetailed(
        '# comment\n\n__proto__=value\n\nBAD="before\0after"'
      )

      expect(result.errors).toEqual([
        {
          code: 'INVALID_ENTRY',
          line: 3,
          message: 'Environment keys cannot use "__proto__"',
        },
        {
          code: 'INVALID_ENTRY',
          line: 5,
          message: 'Environment values cannot contain NUL characters',
        },
      ])
    })

    it('does not let colon separators consume the next line', () => {
      const result = parseDetailed('BROKEN:\nNEXT=value')

      expect(result.parsed).toEqual({ NEXT: 'value' })
      expect(result.errors).toEqual([
        {
          code: 'INVALID_ENTRY',
          line: 1,
          message: 'Invalid environment entry',
        },
      ])
    })

    it('scans large blank input in linear time', () => {
      const result = parseDetailed(' \n'.repeat(50_000))

      expect(result).toEqual({ parsed: {}, errors: [] })
    })

    it('caps diagnostics for invalid input', () => {
      const result = parseDetailed('INVALID ENTRY\n'.repeat(1_000))

      expect(result.errors).toHaveLength(101)
      expect(result.errors.at(-1)).toEqual({
        code: 'TOO_MANY_ERRORS',
        line: 101,
        message: 'Additional parse errors were omitted after 100 errors',
      })
    })

    it('matches dotenv and regex semantics for export, quotes, whitespace, and U+2028/U+2029', () => {
      const trickyCases = [
        'export=1\nexport = 2\nexport: 3\nexport : 4\nexport export=5',
        'A="a" "b"\nB="a"b\nC="unclosed#comment\nD="foo\\"\nE="foo\\""',
        'A="line1\nline2" extra\nB="line1\nline2" # com\nC=#com\nD=  \nE: ',
        'A=\u00A0val\u00A0\n\uFEFFB=\u2000ok\u3000#tail',
        'DIR="C:\\Program Files\\C#\\"\nA="a#b\\" # c\nB=\'x\nfoo\\\'\nC=2',
      ]
      for (const content of trickyCases) {
        expect(parse(content)).toEqual(dotenv.parse(content))
      }
      expect(parse('F="')).toEqual({ F: '' })
      expect(parse('B="#"\0')).toEqual({ B: '' })
      expect(parseDetailed('A="x#\0\\"')).toEqual({
        parsed: {},
        errors: [
          {
            code: 'INVALID_ENTRY',
            line: 1,
            message: 'Environment values cannot contain NUL characters',
          },
        ],
      })
      expect(parseDetailed("A='x\nfoo\\'\nB=2")).toEqual({
        parsed: { A: 'x\nfoo\\', B: '2' },
        errors: [],
      })

      // Exercise U+2028 / U+2029 regex fallback across parse and parseDetailed
      expect(parse('A=1\u2028B=2')).toEqual({ A: '1\u2028B=2' })
      expect(parse('A="1"\u2028B="x\\ny"\u2029__proto__=bad')).toEqual({
        A: '1',
        B: 'x\ny',
      })
      const detailedSep = parseDetailed(
        '# comment\u2028A=1\nINVALID\n__proto__=bad\nBAD="x\0y"\nOK="a\nb" # tail\u2029TAIL_BAD'
      )
      expect(detailedSep.parsed).toEqual({ A: '1', OK: 'a\nb' })
      expect(detailedSep.errors.map((e) => e.message)).toEqual([
        'Invalid environment entry',
        'Environment keys cannot use "__proto__"',
        'Environment values cannot contain NUL characters',
        'Invalid environment entry',
      ])

      // Verify reentrancy of the U+2028 fallback under an inherited setter
      let nestedResult: Record<string, string> | undefined
      Object.defineProperty(Object.prototype, 'R_HOOK_REENTRANT', {
        configurable: true,
        set() {
          if (nestedResult === undefined) {
            nestedResult = parse('N="1"\u2028M="2"')
          }
        },
      })
      try {
        const reentrant = parseDetailed('BAD\nR_HOOK_REENTRANT=ok\n\u2028A=x')
        expect(nestedResult).toEqual({ N: '1', M: '2' })
        expect(reentrant.errors).toHaveLength(1)
        expect(reentrant.parsed.A).toBe('x')
      } finally {
        delete (Object.prototype as { R_HOOK_REENTRANT?: unknown }).R_HOOK_REENTRANT
      }
    })
  })
})
