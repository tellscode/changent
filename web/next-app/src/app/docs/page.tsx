import type { Metadata } from 'next';
import Link from 'next/link';
import { docsPages } from '@/content/docs';

export const metadata: Metadata = {
  title: 'Documentation',
  description: 'Changent documentation: getting started, host access lifecycle, library items, profiles and Current, secrets, imports, history, drift, security, and troubleshooting.',
  alternates: { canonical: '/docs' },
};

export default function DocsHub() {
  return (
    <article className="docs-article">
      <p className="eyebrow">Documentation</p>
      <h1>Changent documentation</h1>
      <p className="lede">
        Everything needed to run Changent locally, manage project-scoped OpenCode configuration safely, and recover from blocked states.
      </p>
      <div className="doc-card-grid">
        {docsPages.map((page) => (
          <Link key={page.slug} href={`/docs/${page.slug}`} className="doc-card">
            <h2>{page.title}</h2>
            <p>{page.description}</p>
          </Link>
        ))}
      </div>
    </article>
  );
}
