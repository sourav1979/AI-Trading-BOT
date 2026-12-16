export interface Env {
  DB: D1Database;
  VECTORS: VectorizeIndex;
  AI: Ai;
  ASSETS: Fetcher;
  LIVE: DurableObjectNamespace<import('./live/ticks-do').LiveTicks>;   // latest live ticks (lib/live-tick.ts)
  AUTH: DurableObjectNamespace<import('./auth/auth-state-do').AuthState>; // auth challenges and sessions survive D1 write exhaustion
  HUB: DurableObjectNamespace<import('./collaboration/events').CollaborationEvents>;
  SYNC: DurableObjectNamespace<import('./jobs/data-sync-do').DataSync>;

  // Secrets (wrangler secret put). Never logged or returned to the UI.
  MASTER_ENC_KEY: string;          // base64, 32 bytes — AES-GCM key for credentials at rest
  ADMIN_PASSWORD_HASH: string;     // bootstrap hash; replaced by admin_auth.password_hash after a password change
  TELEGRAM_BOT_TOKEN?: string;     // bootstrap; app_secrets value takes precedence
  TELEGRAM_CHAT_ID?: string;       // bootstrap; app_secrets value takes precedence
  TELEGRAM_WEBHOOK_SECRET?: string;
  INGEST_HMAC_SECRET?: string;     // signs every VPS → Worker request (gateway jobs, ingest)
  PREDICTOR_HMAC_SECRET?: string;  // signs laptop prediction-engine requests; grants market-data reads + prediction writes only
}

export type AppContext = { Bindings: Env; Variables: { sessionId?: string } };
