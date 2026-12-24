import { bench, describe } from 'vitest'
import dotenvOriginal from 'dotenv'
import { parse as parseNeo, parseDetailed } from '../../src/core/parser.js'
import { expand as expandNeo } from '../../src/core/expander.js'

describe('Benchmark: neo.env vs dotenv', () => {
  const smallEnv = `
KEY1=value1
KEY2=value2
KEY3=value3
  `.trim()

  const largeEnv = Array.from({ length: 100 }, (_, i) => `KEY${i}=value${i}`).join('\n')

  const envWithComments = `
# Database configuration
DB_HOST=localhost
DB_PORT=5432
DB_NAME=myapp

# API configuration
API_URL=https://api.example.com
API_KEY=secret123

# Feature flags
ENABLE_CACHE=true
ENABLE_LOGGING=false
  `.trim()

  const envWithQuotes = `
SINGLE='single quoted value'
DOUBLE="double quoted value"
BACKTICK=\`backtick quoted value\`
UNQUOTED=unquoted value
  `.trim()

  const envWithEscapes = `
NEWLINE="line1\\nline2"
TAB="col1\\tcol2"
QUOTE="He said \\"hello\\""
  `.trim()

  const envWithVariables = `
HOST=localhost
PORT=3000
DATABASE_URL=postgres://\${HOST}:5432/db
API_URL=http://\${HOST}:\${PORT}/api
  `.trim()

  describe('Parse Performance', () => {
    bench('dotenv - parse small', () => {
      dotenvOriginal.parse(smallEnv)
    })

    bench('neo.env - parse small', () => {
      parseNeo(smallEnv)
    })

    bench('dotenv - parse large', () => {
      dotenvOriginal.parse(largeEnv)
    })

    bench('neo.env - parse large', () => {
      parseNeo(largeEnv)
    })

    bench('dotenv - parse with comments', () => {
      dotenvOriginal.parse(envWithComments)
    })

    bench('neo.env - parse with comments', () => {
      parseNeo(envWithComments)
    })
  })

  describe('Quote Handling', () => {
    bench('dotenv - quoted values', () => {
      dotenvOriginal.parse(envWithQuotes)
    })

    bench('neo.env - quoted values', () => {
      parseNeo(envWithQuotes)
    })

    bench('dotenv - escape sequences', () => {
      dotenvOriginal.parse(envWithEscapes)
    })

    bench('neo.env - escape sequences', () => {
      parseNeo(envWithEscapes)
    })
  })

  describe('Variable Expansion (neo.env feature)', () => {
    const parsedVariables = parseNeo(envWithVariables)
    const emptyEnvironment = {}
    const sharedVariables = {
      ROOT: '/srv/application',
      SHARED: '${ROOT}/shared',
      ...Object.fromEntries(
        Array.from({ length: 100 }, (_, index) => [
          `PATH_${index}`,
          `\${SHARED}/service-${index}`,
        ])
      ),
    }
    const staticVariables = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`STATIC_${index}`, `value-${index}`])
    )
    const parsed100Variables = parseNeo(
      Array.from({ length: 100 }, (_, index) => `PARSED_${index}=value-${index}`).join('\n')
    )
    const parsed1000Variables = parseNeo(
      Array.from({ length: 1_000 }, (_, index) => `PARSED_${index}=value-${index}`).join('\n')
    )
    const unrelatedEnvironment = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [
        `UNRELATED_${index}`,
        `value-${index}`,
      ])
    )

    bench('neo.env - variable expansion', () => {
      expandNeo(parsedVariables, { processEnv: emptyEnvironment })
    })

    bench('neo.env - parse + expand', () => {
      const parsed = parseNeo(envWithVariables)
      expandNeo(parsed, { processEnv: emptyEnvironment })
    })

    bench('neo.env - shared-reference expansion', () => {
      expandNeo(sharedVariables, { processEnv: emptyEnvironment })
    })

    bench('neo.env - 1,000 static values', () => {
      expandNeo(staticVariables, { processEnv: emptyEnvironment })
    })

    bench('neo.env - expand parsed (100 entries)', () => {
      expandNeo(parsed100Variables, { processEnv: emptyEnvironment })
    })

    bench('neo.env - expand parsed (1,000 entries)', () => {
      expandNeo(parsed1000Variables, { processEnv: emptyEnvironment })
    })

    bench('neo.env - 10,000 unrelated environment values', () => {
      expandNeo(parsedVariables, { processEnv: unrelatedEnvironment })
    })
  })

  describe('Detailed Parse Scaling', () => {
    const detailedEnv = Array.from(
      { length: 10_000 },
      (_, index) => `DETAILED_${index}=value-${index}`
    ).join('\n')

    bench('neo.env - parseDetailed 10,000 entries', () => {
      parseDetailed(detailedEnv)
    })
  })

  describe('Real-world scenario', () => {
    const realWorld = `
# Production configuration
NODE_ENV=production
PORT=8080
HOST=0.0.0.0

# Database
DB_HOST=db.example.com
DB_PORT=5432
DB_NAME=production_db
DB_USER=admin
DB_PASS="s3cr3t!p@ssw0rd"
DATABASE_URL=postgres://\${DB_USER}:\${DB_PASS}@\${DB_HOST}:\${DB_PORT}/\${DB_NAME}

# Redis
REDIS_URL=redis://cache.example.com:6379

# API
API_URL=https://api.example.com
API_KEY="sk_live_1234567890abcdef"
API_TIMEOUT=30000

# Features
ENABLE_CACHE=true
ENABLE_LOGGING=true
LOG_LEVEL=info
    `.trim()

    bench('dotenv - real-world parsing', () => {
      dotenvOriginal.parse(realWorld)
    })

    bench('neo.env - real-world parsing', () => {
      parseNeo(realWorld)
    })

    bench('neo.env - real-world with expansion', () => {
      const parsed = parseNeo(realWorld)
      expandNeo(parsed, { processEnv: {} })
    })
  })
})
