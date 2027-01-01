import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Use the same native ESM initialization order as the server. Inlining the
  // linked workspace package in Vite breaks circular preset imports.

  test: {
    server: { deps: { external: [/packages\/core\/dist\//] } },
    env: {
      BASE_URL: 'http://localhost:3000',
      SECRET_KEY: '0'.repeat(64),
      LOG_LEVEL: 'error',
      REDIS_URI: '',
      REMUXDB_ENABLED: 'false',
      REMUXDB_CONTRIBUTE: 'false',
      REMUXDB_BASE_URL: 'http://127.0.0.1:1',
    },
  },
});
