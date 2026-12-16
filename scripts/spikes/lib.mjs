// Shared helpers for Phase 0 spikes: env loading, result recording, secret-safe output.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const RESULTS_DIR = join(here, 'results');

// Loads ../../.env when present (local runs). On the VPS, variables arrive via the process environment.
export function loadEnv() {
  const envPath = resolve(here, '../../.env');
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return process.env;
}

export function env(...names) {
  for (const n of names) if (process.env[n]) return process.env[n];
  return undefined;
}

// Removes any configured secret values from text before it is printed or saved.
export function scrub(text) {
  let out = String(text);
  for (const [k, v] of Object.entries(process.env)) {
    if (v && v.length >= 6 && /KEY|TOKEN|SECRET|PASSWORD|PIN|TOTP|CLIENT|IP|HOST/i.test(k)) out = out.split(v).join(`<${k}>`);
  }
  return out;
}

export class Spike {
  constructor(name) {
    this.name = name;
    this.checks = [];
    this.notes = [];
  }
  record(status, check, detail = '') {
    const d = scrub(detail);
    this.checks.push({ status, check, detail: d });
    console.log(`${status.padEnd(5)} ${check}${d ? ' — ' + d : ''}`);
  }
  pass(check, detail) { this.record('PASS', check, detail); }
  fail(check, detail) { this.record('FAIL', check, detail); }
  skip(check, detail) { this.record('SKIP', check, detail); }
  note(text) { this.notes.push(scrub(text)); console.log(`NOTE  ${scrub(text)}`); }
  async step(check, fn) {
    const t = Date.now();
    try {
      const detail = await fn();
      this.pass(check, `${detail ?? ''} (${Date.now() - t} ms)`.trim());
      return true;
    } catch (e) {
      this.fail(check, `${e?.message ?? e} (${Date.now() - t} ms)`);
      return false;
    }
  }
  save() {
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `${this.name}.json`);
    writeFileSync(file, JSON.stringify({ name: this.name, ranAt: new Date().toISOString(), checks: this.checks, notes: this.notes }, null, 2));
    const failed = this.checks.filter(c => c.status === 'FAIL').length;
    console.log(`\n${this.name}: ${this.checks.length - failed}/${this.checks.length} not failed → ${file}`);
    return failed;
  }
}

export async function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error(`timeout after ${ms} ms`)), ms);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
