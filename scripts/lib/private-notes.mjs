// Swaps the private study notes (worker/src/ai/varsity-notes.private.ts, gitignored) into the Worker bundle while
// `fn` runs, then always restores the public stub, so private notes are deployed but never committed.
// Without a private file this does nothing, so other users deploy the public notes only.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const stubUrl = new URL('../../worker/src/ai/varsity-notes.ts', import.meta.url);
const privateUrl = new URL('../../worker/src/ai/varsity-notes.private.ts', import.meta.url);
export const PRIVATE_SWAP_LINE = "export { VARSITY_NOTES } from './varsity-notes.private';";

export async function withPrivateNotes(fn) {
  if (!existsSync(privateUrl)) return fn();
  const stub = readFileSync(stubUrl, 'utf8');
  if (stub.includes(PRIVATE_SWAP_LINE)) throw new Error('varsity-notes.ts is still swapped from an interrupted deploy: run `git checkout worker/src/ai/varsity-notes.ts`');
  writeFileSync(stubUrl, `// TEMPORARY during deploy — restored automatically. Never commit this version.\n${PRIVATE_SWAP_LINE}\n`);
  console.log('private study notes included in this deploy');
  try { return await fn(); } finally { writeFileSync(stubUrl, stub); }
}
