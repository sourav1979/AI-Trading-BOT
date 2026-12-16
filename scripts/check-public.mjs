// Blocks secrets and personal information from entering this public repo.
//   node scripts/check-public.mjs           checks every tracked (and new, not ignored) file
//   node scripts/check-public.mjs --staged  checks only what is about to be committed (run by .githooks/pre-commit)
// Personal words (your username, email, other project names, chat ID…) go in config/private-names.txt (gitignored),
// one per line. Patterns only: this file holds no secret values.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const staged = process.argv.includes('--staged');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const privateFile = join(root, 'config/private-names.txt');
const privateNames = existsSync(privateFile)
  ? readFileSync(privateFile, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  : [];
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const PATTERNS = [
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/, 'Telegram bot token'],
  [/\bsk-(ant-)?[A-Za-z0-9_-]{30,}/, 'OpenAI/Anthropic-style API key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/, 'GitHub token'],
  [/\b(hf|gsk|r8)_[A-Za-z0-9]{30,}|nvapi-[A-Za-z0-9_-]{30,}/, 'AI provider token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JWT / session token'],
  [/\bpbkdf2\$\d+\$[A-Za-z0-9+/=]{16,}\$[A-Za-z0-9+/=]{30,}/, 'password hash'],
  [/[A-Za-z0-9._%+-]+@(?!example\.com\b|emaildomain\.com\b)[A-Za-z0-9-]+\.[A-Za-z.]{2,}/, 'email address'],
  ...privateNames.map(n => [new RegExp(escape(n), 'i'), 'a name from config/private-names.txt']),
];
const SECRET_FILE = /(^|\/)(\.env|\.dev\.vars|[^/]*\.(key|pem|p12|pfx|sqlite3?|db|bundle)|[^/]*\.private\.[a-z]+|private-names\.txt)$/i;
const BINARY = /\.(png|gif|jpe?g|webp|ico|ttf|woff2?|pdf|pptx|docx|xlsx|zip|tar|gz)$/i;

const files = staged
  ? git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').split('\0').filter(Boolean)
  : git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean).filter(f => existsSync(join(root, f)));

const problems = [];
for (const f of files) {
  if (SECRET_FILE.test(f) && !/\.example(\.[a-z]+)?$/i.test(f)) problems.push(`${f}: this kind of file must never be committed`);
  if (BINARY.test(f)) continue;
  const text = staged ? git('show', `:${f}`) : readFileSync(join(root, f), 'utf8');
  for (const [re, what] of PATTERNS) if (re.test(text)) problems.push(`${f}: ${what}`);
  if (f === 'worker/src/ai/varsity-notes.ts' && text.includes('./varsity-notes.private'))
    problems.push(`${f}: private notes are swapped in — run: git checkout worker/src/ai/varsity-notes.ts`);
}

// The commit's author and committer email is published too.
if (staged) {
  for (const who of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    const ident = git('var', who).trim();
    const email = ident.match(/<([^>]*)>/)?.[1] ?? '';
    if (/@users\.noreply\.github\.com$/i.test(email)) continue; // GitHub's private address: always allowed
    if (privateNames.some(n => email.toLowerCase().includes(n.toLowerCase())) || (/@/.test(email) && !/noreply|example\.com$/i.test(email) && /@(gmail|yahoo|outlook|hotmail|icloud|proton)/i.test(email)))
      problems.push(`commit ${who === 'GIT_AUTHOR_IDENT' ? 'author' : 'committer'} email is personal — run: git config user.email "<id>+<username>@users.noreply.github.com"`);
  }
}

if (problems.length) {
  console.error(`check-public: BLOCKED — fix these before committing:\n - ${[...new Set(problems)].join('\n - ')}`);
  process.exit(1);
}
console.log(`check-public: ${files.length} file(s) clean${staged ? ' (staged)' : ''}.`);
