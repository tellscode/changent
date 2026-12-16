import Link from 'next/link';
import { getSiteConfig } from '@/lib/site';
import { ThemeToggle } from './ThemeToggle';

export function SiteHeader() {
  const site = getSiteConfig();
  return (
    <header className="site-header">
      <a className="skip-link" href="#main">Skip to main content</a>
      <div className="header-inner">
        <Link href="/" className="brand" aria-label="Changent home">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.svg" alt="" width={34} height={34} />
          <span>Changent</span>
        </Link>
        <nav className="site-nav" aria-label="Primary navigation">
          <Link href="/docs">Docs</Link>
          <Link href="/examples">Examples</Link>
          <a href={site.githubUrl} rel="noopener noreferrer">GitHub</a>
          <a href={site.downloadUrl} rel="noopener noreferrer">Download</a>
        </nav>
        <div className="header-actions">
          <ThemeToggle />
          <a className="button button-small" href={site.githubUrl} rel="noopener noreferrer">
            View on GitHub
          </a>
        </div>
      </div>
    </header>
  );
}
