// Timed test steps, matching the Worker's TestStep shape. Secrets are scrubbed from details.
export class Steps {
  constructor(secrets = []) { this.list = []; this.secrets = secrets.filter(s => s && s.length >= 4); }
  scrub(text) {
    let out = String(text);
    for (const s of this.secrets) out = out.split(s).join('••••');
    return out.slice(0, 400);
  }
  async run(step, fn, describe = v => String(v ?? '')) {
    const t = Date.now();
    try {
      const v = await fn();
      this.list.push({ step, status: 'PASS', detail: this.scrub(describe(v)), ms: Date.now() - t });
      return v;
    } catch (e) {
      this.list.push({ step, status: 'FAIL', detail: this.scrub(e?.message ?? e), ms: Date.now() - t });
      return undefined;
    }
  }
  skip(step, detail) { this.list.push({ step, status: 'SKIP', detail, ms: 0 }); }
  get ok() { return this.list.length > 0 && this.list.every(s => s.status !== 'FAIL'); }
}
