import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    alias: {
      'cloudflare:workers': fileURLToPath(new URL('./test/mocks/cloudflare-workers.ts', import.meta.url)),
    },
  },
});
