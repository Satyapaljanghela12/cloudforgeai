import dotenv from 'dotenv';

dotenv.config();

/**
 * Central environment configuration.
 *
 * Why: All env vars are validated and typed in one place.
 * If a required variable is missing, the app fails fast at startup
 * rather than crashing in the middle of a request.
 */

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function optionalEnv(key: string, defaultValue: string): string {
  return process.env[key] ?? defaultValue;
}

export const config = {
  // ── Server ──────────────────────────────────────────────────────────────
  port: parseInt(optionalEnv('PORT', '3001'), 10),
  nodeEnv: optionalEnv('NODE_ENV', 'development'),
  frontendUrl: optionalEnv('FRONTEND_URL', 'http://localhost:5173'),
  isDevelopment: optionalEnv('NODE_ENV', 'development') === 'development',
  isProduction: optionalEnv('NODE_ENV', 'development') === 'production',

  // ── Database ─────────────────────────────────────────────────────────────
  //
  // Why not individual host/port/user/password fields?
  // A single DATABASE_URL is the 12-factor app standard. It's portable
  // across local dev, Docker, and cloud platforms (Heroku, Railway, Azure)
  // without changing code — only the env var changes.
  databaseUrl: requireEnv('DATABASE_URL'),

  // ── Auth ─────────────────────────────────────────────────────────────────
  //
  // JWT_SECRET must be a long, random string (32+ chars).
  // In production this should come from a secrets manager, not a .env file.
  jwtSecret: requireEnv('JWT_SECRET'),
  jwtExpiresIn: optionalEnv('JWT_EXPIRES_IN', '7d'),

  // ── Bcrypt ───────────────────────────────────────────────────────────────
  bcryptRounds: parseInt(optionalEnv('BCRYPT_ROUNDS', '12'), 10),

  // ── AI ───────────────────────────────────────────────────────────────────
  //
  // OPENAI_API_KEY: Required for the AI coding agent.
  // optionalEnv here so the server still starts without it — AI endpoints
  // will return a clear error if the key is missing rather than crashing
  // the entire backend on startup.
  openaiApiKey: optionalEnv('OPENAI_API_KEY', ''),
  openaiModel: optionalEnv('OPENAI_MODEL', 'deepseek/deepseek-r1-0528:free'),
  openaiBaseUrl: optionalEnv('OPENAI_BASE_URL', 'https://openrouter.ai/api/v1'),
  // Embedding model — must be OpenAI-compatible.
  // OpenRouter proxies OpenAI embeddings: use openai/text-embedding-3-small
  embeddingModel: optionalEnv('EMBEDDING_MODEL', 'openai/text-embedding-3-small'),
  embeddingDimensions: parseInt(optionalEnv('EMBEDDING_DIMENSIONS', '1536'), 10),

  // ── GitHub OAuth ──────────────────────────────────────────────────────────
  //
  // Create a GitHub OAuth App at:
  // https://github.com/settings/developers → OAuth Apps → New OAuth App
  //
  // Homepage URL:        http://localhost:5173
  // Authorization callback URL: http://localhost:3001/api/github/callback
  //
  // Why store the token server-side?
  // GitHub access tokens must never be sent to the browser — they give
  // full access to the user's GitHub account. We store them encrypted
  // in the database and use them server-side only.
  githubClientId: optionalEnv('GITHUB_CLIENT_ID', ''),
  githubClientSecret: optionalEnv('GITHUB_CLIENT_SECRET', ''),
  githubCallbackUrl: optionalEnv('GITHUB_CALLBACK_URL', 'http://localhost:3001/api/github/callback'),
  // Public URL GitHub posts push events to (auto-deploy). Optional: in production it
  // defaults to <FRONTEND_URL origin>/api/github/webhook. See githubWebhookUrl().
  githubWebhookUrl: optionalEnv('GITHUB_WEBHOOK_URL', '').trim(),

  // ── Deployment ────────────────────────────────────────────────────────────
  //
  // DEPLOY_HOST: The domain used for generated deployment URLs.
  // Dev: localhost → URLs are http://localhost:4001
  // Prod: cloudforge.app → URLs are https://project-abc.cloudforge.app
  deployHost: optionalEnv('DEPLOY_HOST', 'localhost'),
  // Optional wildcard DNS suffix for generated HTTPS links. With no configured
  // suffix, sslip.io resolves the compact hexadecimal IPv4 label to the VM.
  deployDomain: optionalEnv('DEPLOY_DOMAIN', '').trim().toLowerCase(),
  // Port range for deployed containers (4000–4999)
  deployPortMin: parseInt(optionalEnv('DEPLOY_PORT_MIN', '4000'), 10),
  deployPortMax: parseInt(optionalEnv('DEPLOY_PORT_MAX', '4999'), 10),

  // ── CloudOne managed hosting ──────────────────────────────────────────────
  //
  // Shared apps host reached over SSH; images are pushed to ECR using the
  // default AWS credential chain (EC2 instance role), never static keys.
  appsHost: optionalEnv('APPS_HOST', ''),
  appsSshUser: optionalEnv('APPS_SSH_USER', 'ubuntu'),
  appsSshPort: parseInt(optionalEnv('APPS_SSH_PORT', '22'), 10),
  appsSshKeyPath: optionalEnv('APPS_SSH_KEY_PATH', ''),
  appsDomain: optionalEnv('APPS_DOMAIN', '').trim().toLowerCase(),
  awsRegion: optionalEnv('AWS_REGION', 'eu-north-1'),
  ecrRepository: optionalEnv('ECR_REPOSITORY', ''),
  certbotEmail: optionalEnv('CERTBOT_EMAIL', ''),
} as const;

/** True when every setting required for CloudOne managed hosting is present. */
export function isManagedHostingConfigured(): boolean {
  return Boolean(config.appsHost && config.appsSshKeyPath && config.appsDomain && config.ecrRepository);
}

/**
 * URL GitHub should deliver push webhooks to, or null when auto-deploy is unavailable.
 * GITHUB_WEBHOOK_URL wins; otherwise it is derived from FRONTEND_URL in production only
 * (a dev machine is normally not reachable from GitHub).
 */
export function githubWebhookUrl(): string | null {
  try {
    if (config.githubWebhookUrl) {
      const u = new URL(config.githubWebhookUrl);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
    }
    if (!config.isProduction) return null;
    return `${new URL(config.frontendUrl).origin}/api/github/webhook`;
  } catch {
    return null;
  }
}
