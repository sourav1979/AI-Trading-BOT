// Credential encryption (AES-GCM), password hashing (PBKDF2) and random tokens — Web Crypto only.
import type { Env } from '../env';

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const b64url = (bytes: Uint8Array) => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

let cachedKey: { raw: string; key: CryptoKey } | undefined;
async function masterKey(env: Env): Promise<CryptoKey> {
  if (!env.MASTER_ENC_KEY) throw new Error('MASTER_ENC_KEY secret is not set');
  if (cachedKey?.raw === env.MASTER_ENC_KEY) return cachedKey.key;
  const raw = fromB64(env.MASTER_ENC_KEY);
  if (raw.length !== 32) throw new Error('MASTER_ENC_KEY must be 32 bytes (base64)');
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  cachedKey = { raw: env.MASTER_ENC_KEY, key };
  return key;
}

// Format: v1.<iv b64>.<ciphertext b64>. The version prefix allows key rotation later.
export async function encryptString(env: Env, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await masterKey(env), enc.encode(plaintext));
  return `v1.${toB64(iv)}.${toB64(ct)}`;
}

export async function decryptString(env: Env, sealed: string): Promise<string> {
  const [version, ivB64, ctB64] = sealed.split('.');
  if (version !== 'v1' || !ivB64 || !ctB64) throw new Error('unsupported ciphertext format');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, await masterKey(env), fromB64(ctB64));
  return dec.decode(pt);
}

export const encryptJson = (env: Env, value: unknown) => encryptString(env, JSON.stringify(value));
export const decryptJson = async <T>(env: Env, sealed: string): Promise<T> => JSON.parse(await decryptString(env, sealed)) as T;

// PBKDF2-SHA256. Workers caps PBKDF2 at 100k iterations.
const PBKDF2_ITERATIONS = 100_000;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64(salt)}$${toB64(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'pbkdf2' || !iter || !saltB64 || !hashB64) return false;
  const actual = await pbkdf2(password, fromB64(saltB64), Number(iter));
  return timingSafeEqual(actual, fromB64(hashB64));
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}

export const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

export const randomId = (prefix: string) => `${prefix}_${randomToken(12)}`;

// Uniform random decimal digits (rejection sampling avoids modulo bias).
export function randomDigits(n: number): string {
  let out = '';
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 250 && out.length < n) out += String(b % 10);
    }
  }
  return out;
}

export const last4 = (s: string) => (s.length <= 4 ? '••••' : s.slice(-4));
