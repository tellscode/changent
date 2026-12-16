import type { MetadataRoute } from 'next';
import { docsPages } from '@/content/docs';
import { getSiteConfig } from '@/lib/site';

export default function sitemap(): MetadataRoute.Sitemap {
  const site = getSiteConfig();
  return [
    '',
    '/docs',
    '/examples',
    ...docsPages.map((page) => `/docs/${page.slug}`),
  ].map((path) => ({
    url: `${site.siteUrl}${path}`,
    lastModified: new Date('2026-12-16T00:00:00.000Z'),
    changeFrequency: 'monthly' as const,
    priority: path === '' ? 1 : 0.7,
  }));
}
