import Link from 'next/link';
import { getSiteConfig } from '@/lib/site';

export function SiteFooter() {
  const site = getSiteConfig();
  return (
    <footer className="site-footer">
      <div className="footer-inner">
        <div>
          <Link href="/" className="brand footer-brand">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.svg" alt="" width={30} height={30} />
            <span>Changent</span>
          </Link>
          <p className="muted">
            Local-first control panel for project-scoped OpenCode configuration. For OpenCode; not affiliated with or endorsed by the OpenCode
            project.
          </p>
          <p className="license-callout">
            <strong>{site.licenseName} licensed</strong> — free and open source: use it, change it, share it.{' '}
            <a href={site.licenseUrl} rel="noopener noreferrer">
              Read the {site.licenseName} license
            </a>
            .
          </p>
        </div>
        <nav className="footer-links" aria-label="Footer navigation">
          <Link href="/docs">Docs</Link>
          <Link href="/examples">Examples</Link>
          <a href={site.githubUrl} rel="noopener noreferrer">GitHub</a>
          <a href={site.downloadUrl} rel="noopener noreferrer">Download</a>
          <a href={site.licenseUrl} rel="noopener noreferrer">MIT License</a>
        </nav>
      </div>
    </footer>
  );
}
