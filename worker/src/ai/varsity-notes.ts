// Optional extra study notes for the RAG store. The public repo ships this list empty.
// To add private notes without publishing them, put them in varsity-notes.private.ts (gitignored) exporting
// VARSITY_NOTES. scripts/deploy.mjs and `npm run deploy` swap that file in while deploying, then restore this one.
import type { KnowledgeNote } from './knowledge-notes';

export const VARSITY_NOTES: KnowledgeNote[] = [];
