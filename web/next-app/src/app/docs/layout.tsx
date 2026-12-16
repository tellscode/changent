import Link from 'next/link';
import { docsPages } from '@/content/docs';

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="docs-shell">
      <aside className="docs-sidebar" aria-label="Documentation navigation">
        <p className="sidebar-title">Documentation</p>
        <nav aria-label="Docs pages">
          <Link href="/docs" className="sidebar-link">
            Overview
          </Link>
          {docsPages.map((page) => (
            <Link key={page.slug} href={`/docs/${page.slug}`} className="sidebar-link">
              {page.title}
            </Link>
          ))}
        </nav>
      </aside>
      <div className="docs-content">{children}</div>
    </div>
  );
}
