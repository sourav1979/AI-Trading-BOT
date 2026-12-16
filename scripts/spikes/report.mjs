// Builds REPORT.md from results/*.json (pull VPS results into results/ first).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESULTS_DIR, loadEnv, scrub } from './lib.mjs';

loadEnv();

const results = readdirSync(RESULTS_DIR).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(RESULTS_DIR, f), 'utf8')));
const icon = { PASS: '✅', FAIL: '❌', SKIP: '⏭️' };
let md = `# Phase 0 Spike Report\n\nGenerated ${new Date().toISOString()}. Secrets are scrubbed from all details.\n\n| Spike | Pass | Fail | Skip | Ran at |\n|---|---|---|---|---|\n`;
for (const r of results) {
  const n = st => r.checks.filter(c => c.status === st).length;
  md += `| ${r.name} | ${n('PASS')} | ${n('FAIL')} | ${n('SKIP')} | ${r.ranAt} |\n`;
}
for (const r of results) {
  md += `\n## ${r.name}\n\n`;
  for (const c of r.checks) md += `- ${icon[c.status]} **${c.check}** — ${c.detail.replace(/\n/g, ' ')}\n`;
  for (const n of r.notes) md += `- 📝 ${n}\n`;
}
writeFileSync(new URL('./REPORT.md', import.meta.url), scrub(md));
console.log(`REPORT.md written (${results.length} spikes)`);
