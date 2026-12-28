/**
 * CI gate for Slither: fail on any finding that is not in the reviewed baseline (docs/slither-baseline.json).
 *
 * The 33 known findings are triaged in docs/slither.txt (none exploitable). The contracts are deployed and verified
 * with an exact bytecode match, so they are not edited just to silence a detector; instead every NEW finding fails
 * the build until a human reviews it. Keys ignore line numbers, so unrelated edits do not churn the baseline.
 *
 *   slither . --hardhat-ignore-compile --filter-paths "node_modules|mocks" --json slither.json
 *   node --experimental-strip-types scripts/slither-gate.ts slither.json            # check
 *   node --experimental-strip-types scripts/slither-gate.ts slither.json --update   # after review: rewrite baseline
 */
import fs from 'node:fs';

type Element = { name?: string; type?: string; source_mapping?: { filename_relative?: string } };
type Finding = { check: string; impact: string; elements?: Element[] };
export type SlitherJson = { success?: boolean; error?: string | null; results?: { detectors?: Finding[] } };
export type Baseline = Record<string, number>;

export function findingKey(f: Finding): string {
  const e = f.elements?.[0];
  return [f.check, f.impact, e?.source_mapping?.filename_relative ?? '?', `${e?.type ?? '?'}:${e?.name ?? '?'}`].join(
    '|',
  );
}

export function countFindings(report: SlitherJson): Baseline {
  if (report.success === false) throw new Error(`slither failed: ${report.error ?? 'unknown error'}`);
  const out: Baseline = {};
  for (const f of report.results?.detectors ?? []) {
    const k = findingKey(f);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/** Findings above the baseline: new keys, or more of a known key than were reviewed. */
export function newFindings(baseline: Baseline, current: Baseline): string[] {
  const out: string[] = [];
  for (const [k, n] of Object.entries(current)) {
    const allowed = baseline[k] ?? 0;
    if (n > allowed) out.push(`${k} (${String(n)} found, ${String(allowed)} reviewed)`);
  }
  return out.sort();
}

function main(argv: string[]) {
  const [file, flag] = argv;
  if (!file) throw new Error('usage: slither-gate.ts <slither.json> [--update]');
  const baselineFile = new URL('../docs/slither-baseline.json', import.meta.url);
  const current = countFindings(JSON.parse(fs.readFileSync(file, 'utf8')) as SlitherJson);
  if (flag === '--update') {
    const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(baselineFile, JSON.stringify(sorted, null, 2) + '\n');
    console.log(`baseline written: ${String(Object.keys(sorted).length)} keys`);
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')) as Baseline;
  const extra = newFindings(baseline, current);
  const total = Object.values(current).reduce((a, b) => a + b, 0);
  if (extra.length) {
    console.error(`Slither: ${String(extra.length)} new finding(s) not in docs/slither-baseline.json:`);
    for (const e of extra) console.error(`  - ${e}`);
    console.error('Fix them, or review and triage them in docs/slither.txt, then run with --update.');
    process.exit(1);
  }
  console.log(`Slither: ${String(total)} finding(s), all in the reviewed baseline.`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(process.argv[1])}`).href) {
  main(process.argv.slice(2));
}
