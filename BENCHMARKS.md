# Performance Benchmarks

This report compares baseline commit `145e2ad`, current `@lpm.dev/neo.env`, and `dotenv@17.4.2`.
It also measures the expansion and detailed-parsing operations that `dotenv` does not provide.

## Test Environment

- Package version: `1.0.0`
- Date: 2026-12-24
- Hardware: Apple M5 Pro (`arm64`)
- Operating system: macOS, Darwin 27.2.0
- Node.js: v24.22.1
- Test runner: Vitest 3.2.7
- Competitor: `dotenv@17.4.2`
- Baseline commit: `145e2ad`

## Method

Results record the mean of two alternating runs (`baseline` → `current` → `baseline` → `current`) in separate processes using the default Vitest warm-up and sampling periods. Per-run Vitest error margins are shown in parentheses as `(run 1 / run 2)`. A larger operation rate (Hz) is better.

The expansion-only cases (`Expansion only`, `1,000 static values`, and `Parsed record expansion`) build or parse their inputs before the timed operation.
The parse-and-expand cases include both operations in the timed operation.

## Parser Results

| Scenario | Baseline (`145e2ad`) Hz | Current Hz | vs Baseline | `dotenv@17.4.2` Hz | vs `dotenv` |
|---|---:|---:|---:|---:|---:|
| Three entries | 2,036,778 (±0.20%/±0.20%) | 5,701,957 (±0.20%/±0.20%) | 2.80x | 2,084,066 (±0.20%/±1.67%) | 2.74x |
| 100 entries | 79,901 (±0.58%/±0.28%) | 163,099 (±0.26%/±0.23%) | 2.04x | 63,294 (±4.02%/±2.03%) | 2.58x |
| Comments | 938,362 (±0.22%/±0.08%) | 2,174,119 (±0.14%/±0.12%) | 2.32x | 946,072 (±0.25%/±0.21%) | 2.30x |
| Quoted values | 1,258,001 (±0.04%/±2.13%) | 3,130,258 (±0.17%/±0.14%) | 2.49x | 1,287,936 (±0.12%/±0.05%) | 2.43x |
| Escape sequences | 1,384,873 (±0.03%/±0.06%) | 2,540,680 (±0.26%/±0.28%) | 1.83x | 1,302,534 (±3.42%/±0.22%) | 1.95x |
| Example production file | 390,623 (±0.24%/±0.21%) | 942,062 (±0.13%/±0.14%) | 2.41x | 396,498 (±0.24%/±0.24%) | 2.38x |

## Expansion & Detailed Parsing Results

| Scenario | Baseline (`145e2ad`) Hz | Current Hz | vs Baseline |
|---|---:|---:|---:|
| Expansion only, four entries | 1,077,217 (±0.42%/±0.35%) | 1,453,620 (±1.35%/±1.53%) | 1.35x |
| Parse and expansion, four entries | 621,061 (±0.29%/±0.28%) | 1,077,765 (±0.26%/±0.27%) | 1.74x |
| Shared-reference expansion, 102 entries | 23,038 (±0.30%/±0.31%) | 27,579 (±1.00%/±1.09%) | 1.20x |
| 1,000 static values | 10,164 (±0.42%/±0.40%) | 11,310 (±0.38%/±0.39%) | 1.11x |
| Parsed record expansion, 100 entries | 104,797 (±0.27%/±0.30%) | 118,655 (±0.26%/±0.25%) | 1.13x |
| Parsed record expansion, 1,000 entries | 9,552 (±0.31%/±0.33%) | 10,662 (±0.32%/±0.32%) | 1.12x |
| 10,000 unrelated environment values | 1,123,255 (±0.35%/±1.17%) | 1,466,608 (±0.21%/±0.18%) | 1.31x |
| Example production file with expansion | 236,929 (±0.31%/±0.23%) | 401,006 (±0.14%/±0.13%) | 1.69x |
| Detailed parse, 10,000 entries | 528 (±1.41%/±3.06%) | 968 (±1.80%/±2.09%) | 1.83x |

## Built Package Size

Measured on the built artifacts from `lpm run build` (`node:zlib` `gzipSync` default level and level 9). Source maps are excluded.

| Entry | Baseline (`145e2ad`) | Current | Delta |
|---|---:|---:|---:|
| `dist/index.js` (ESM) | 20,273 B raw / 4,954 B gz (4,944 B gz9) | 31,687 B raw / 7,031 B gz (7,002 B gz9) | +11,414 B raw / +2,077 B gz (+2,058 B gz9) |
| `dist/index.cjs` (CJS) | 22,201 B raw / 5,607 B gz (5,598 B gz9) | 33,615 B raw / 7,699 B gz (7,669 B gz9) | +11,414 B raw / +2,092 B gz (+2,071 B gz9) |
| `dist/config.js` (ESM) | 15,867 B raw / 4,119 B gz (4,119 B gz9) | 27,040 B raw / 6,135 B gz (6,116 B gz9) | +11,173 B raw / +2,016 B gz (+1,997 B gz9) |
| `dist/config.cjs` (CJS) | 15,934 B raw / 4,140 B gz (4,140 B gz9) | 27,107 B raw / 6,156 B gz (6,138 B gz9) | +11,173 B raw / +2,016 B gz (+1,998 B gz9) |

Declaration files are unchanged (`dist/index.d.ts` and `dist/index.d.cts`: 5,577 B each; `dist/config.d.ts` and `dist/config.d.cts`: 13 B each). The package has no runtime dependencies.

## Run the Benchmark

Run one trial:

```bash
lpm run bench
```

Do not compare results from different hardware or Node.js versions as one data set.

## Interpretation

The hand-written linear parser avoids per-call `RegExp` compilation, `RegExpExecArray` allocations, and gap rescans while preserving the baseline `145e2ad` regex grammar (including escaped-quote backtracking and `U+2028`/`U+2029` line separators). The expander uses an indexed `Object.entries` loop with inlined length bounds, allocates its `ExpansionEngine` and memo/cycle structures lazily only when `$` references exist, jumps directly between `$` characters via `indexOf`, and preserves all cycle, depth, output, and intermediate-work limits across both `Object.fromEntries` and `parse()` records.

These results describe this test environment only. They do not guarantee the same ratio for other files, computers, or Node.js versions.
