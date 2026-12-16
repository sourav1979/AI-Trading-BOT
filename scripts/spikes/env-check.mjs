// Spike: confirm the bootstrap variables Phase 0/1 need are present (values are never printed).
import { loadEnv, Spike, env } from './lib.mjs';

loadEnv();
const s = new Spike('env-check');

const required = {
  'Cloudflare account': ['CLOUDFLARE_ACCOUNT_ID'],
  'Cloudflare API token': ['CLOUDFLARE_API_TOKEN'],
  'VPS host': ['VPS_HOST'],
  'VPS user': ['VPS_USER'],
  'SSH key path': ['SSH_PRIVATE_KEY_PATH'],
  'GitHub token': ['GITHUB_PERSONAL_ACCESS_TOKEN'],
  'Telegram bot token': ['TELEGRAM_BOT_TOKEN'],
  'Telegram chat ID': ['TELEGRAM_CHAT_ID'],
  'Angel API key (spike only)': ['ANGEL_API_KEY', 'ANGELONE_API_KEY'],
  'Angel client code (spike only)': ['ANGEL_CLIENT_ID', 'ANGELONE_CLIENT_CODE'],
  'Angel PIN (spike only)': ['ANGEL_PIN', 'ANGELONE_PASSWORD'],
  'Angel TOTP secret (spike only)': ['ANGEL_TOTP_SECRET', 'ANGELONE_TOTP_SECRET'],
};

for (const [label, names] of Object.entries(required)) {
  const found = names.find(n => env(n));
  found ? s.pass(label, `from ${found}`) : s.fail(label, `none of ${names.join(', ')} is set`);
}

// Duplicate Angel variables that disagree would make it unclear which credentials are real.
for (const [a, b] of [['ANGEL_API_KEY', 'ANGELONE_API_KEY'], ['ANGEL_CLIENT_ID', 'ANGELONE_CLIENT_CODE'], ['ANGEL_PIN', 'ANGELONE_PASSWORD'], ['ANGEL_TOTP_SECRET', 'ANGELONE_TOTP_SECRET']]) {
  if (env(a) && env(b)) env(a) === env(b) ? s.pass(`${a} == ${b}`) : s.note(`${a} and ${b} have DIFFERENT values`);
}

process.exitCode = s.save() ? 1 : 0;
