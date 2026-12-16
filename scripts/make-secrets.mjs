// Creates worker/.dev.vars (gitignored) with the Worker's bootstrap secrets. Existing values are kept, so the
// AES master key is never rotated by accident (rotating it makes stored credentials unreadable).
// Usage: ADMIN_PASSWORD=... node scripts/make-secrets.mjs      (the password itself is never written — only its hash)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { webcrypto as crypto } from 'node:crypto';

const devVarsUrl = new URL('../worker/.dev.vars', import.meta.url);
const envFile = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const parse = text => Object.fromEntries(text.split(/\r?\n/).map(l => l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '').trim()]));
const dotEnv = parse(envFile);
const current = existsSync(devVarsUrl) ? parse(readFileSync(devVarsUrl, 'utf8')) : {};

const b64 = bytes => Buffer.from(bytes).toString('base64');
const rand = n => crypto.getRandomValues(new Uint8Array(n));

async function pbkdf2Hash(password) {
  const iterations = 100_000; // must match worker/src/lib/crypto.ts
  const salt = rand(16);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return `pbkdf2$${iterations}$${b64(salt)}$${b64(new Uint8Array(bits))}`;
}

const out = { ...current };
out.MASTER_ENC_KEY ||= b64(rand(32));
out.TELEGRAM_WEBHOOK_SECRET ||= Buffer.from(rand(24)).toString('hex');
out.INGEST_HMAC_SECRET ||= Buffer.from(rand(32)).toString('hex');
// Separate secret for the laptop prediction engine: it must never be able to sign VPS ingest/gateway calls.
out.PREDICTOR_HMAC_SECRET ||= Buffer.from(rand(32)).toString('hex');
if (process.env.ADMIN_PASSWORD) out.ADMIN_PASSWORD_HASH = await pbkdf2Hash(process.env.ADMIN_PASSWORD);
if (!out.ADMIN_PASSWORD_HASH) throw new Error('Set ADMIN_PASSWORD for the first run');
// Telegram values always follow .env (the user is moving to a dedicated bot).
if (dotEnv.TELEGRAM_BOT_TOKEN) out.TELEGRAM_BOT_TOKEN = dotEnv.TELEGRAM_BOT_TOKEN;
if (dotEnv.TELEGRAM_CHAT_ID) out.TELEGRAM_CHAT_ID = dotEnv.TELEGRAM_CHAT_ID;

writeFileSync(devVarsUrl, Object.entries(out).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
console.log(`worker/.dev.vars written with: ${Object.keys(out).join(', ')}`);
console.log('IMPORTANT: back up MASTER_ENC_KEY somewhere safe — without it stored credentials cannot be decrypted.');
