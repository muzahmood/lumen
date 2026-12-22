export interface Env {
  DB: D1Database;
  /** File storage (free, no card needed). */
  FILES_KV?: KVNamespace;
  ASSETS?: Fetcher;
  /** Required in production, e.g. https://yourteam.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN?: string;
  /** Required in production: the Access application's Audience (AUD) tag. Several may be listed, separated by commas. */
  ACCESS_AUD?: string;
  /** Optional: only these emails may open the notes, even if the Access policy is broader. Comma-separated. */
  ACCESS_ALLOWED_EMAILS?: string;
  /** Secret typed once on the setup page to claim a new Lumen (setup.ts). Not needed when the ACCESS_ variables are set. */
  SETUP_PASSWORD?: string;
  /** Set only by `wrangler dev --var LOCAL_DEV:true` (never deployed). Lets http://localhost run without Access. */
  LOCAL_DEV?: string;
}

export interface User {
  email: string | null;
  verified: boolean;
  via: 'access' | 'local';
}

export type AppEnv = { Bindings: Env; Variables: { user: User } };
