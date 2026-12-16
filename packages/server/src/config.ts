import { resolve } from 'node:path';

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  targetsRoot: string;
  manifestPath: string;
  masterKeyPath: string;
  allowedHosts: string[];
  version: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number(env.PORT ?? '3000');
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    dataDir: resolve(env.DATA_DIR ?? '/data'),
    targetsRoot: resolve(env.TARGETS_ROOT ?? '/targets'),
    manifestPath: resolve(env.MANIFEST_PATH ?? '/app/config/access.json'),
    masterKeyPath: resolve(env.MASTER_KEY_PATH ?? '/run/secrets/app_master_key'),
    allowedHosts: (env.ALLOWED_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean),
    version: env.APP_VERSION ?? '1.0.0',
  };
}
