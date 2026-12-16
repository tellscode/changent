export const CANONICAL_GITHUB_URL = 'https://github.com/tellscode/changent';
export const CANONICAL_DOWNLOAD_URL = 'https://github.com/tellscode/changent/releases/latest';
export const DEFAULT_SITE_URL = 'http://localhost:3001';

export interface SiteConfig {
  name: string;
  tagline: string;
  siteUrl: string;
  githubUrl: string;
  downloadUrl: string;
  licenseUrl: string;
  licenseName: string;
}

function cleanUrl(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return fallback;
  return trimmed.replace(/\/+$/, '');
}

export function getSiteConfig(env: Record<string, string | undefined> = process.env): SiteConfig {
  return {
    name: 'Changent',
    tagline: 'Local control panel for project-scoped OpenCode configuration',
    siteUrl: cleanUrl(env.NEXT_PUBLIC_SITE_URL, DEFAULT_SITE_URL),
    githubUrl: cleanUrl(env.NEXT_PUBLIC_GITHUB_URL, CANONICAL_GITHUB_URL),
    downloadUrl: cleanUrl(env.NEXT_PUBLIC_DOWNLOAD_URL, CANONICAL_DOWNLOAD_URL),
    licenseUrl: `${CANONICAL_GITHUB_URL}/blob/main/LICENSE`,
    licenseName: 'MIT',
  };
}

export function absoluteUrl(path: string, config: SiteConfig = getSiteConfig()): string {
  if (path.startsWith('http')) return path;
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${config.siteUrl}${suffix === '/' ? '' : suffix}`;
}
