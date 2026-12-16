import type { Metadata } from 'next';
import Link from 'next/link';
import { SiteHeader } from '@/components/SiteHeader';
import { SiteFooter } from '@/components/SiteFooter';
import { getSiteConfig } from '@/lib/site';
import './globals.css';

export function generateMetadata(): Metadata {
  const site = getSiteConfig();
  const description =
    'Changent is a local-only web control panel for project-scoped OpenCode custom configuration: reusable library items, saved profiles, independent project Current selections, encrypted write-only secrets, safe uploads and GitHub imports, guarded apply, drift resolution, and rollback.';
  return {
    metadataBase: new URL(site.siteUrl),
    title: { default: 'Changent — Local control panel for project-scoped OpenCode configuration', template: '%s · Changent' },
    description,
    alternates: { canonical: '/' },
    icons: { icon: '/favicon.svg' },
    openGraph: {
      title: 'Changent — project-scoped OpenCode configuration, locally',
      description,
      url: site.siteUrl,
      siteName: 'Changent',
      type: 'website',
      images: [{ url: '/og.png', width: 1200, height: 630, alt: 'Changent — local OpenCode configuration control panel' }],
    },
    twitter: {
      card: 'summary_large_image',
      title: 'Changent — project-scoped OpenCode configuration, locally',
      description,
      images: ['/og.png'],
    },
  };
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <SiteHeader />
        <main id="main">{children}</main>
        <SiteFooter />
        <noscript>
          <div className="noscript-note">
            Changent documentation and examples are static and readable without JavaScript.{' '}
            <Link href="/docs">Browse docs</Link>.
          </div>
        </noscript>
      </body>
    </html>
  );
}
