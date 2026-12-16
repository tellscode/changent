import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { docsPages, getDocNeighbors, getDocPage } from '@/content/docs';
import { CodeBlock } from '@/components/CodeBlock';

export function generateStaticParams() {
  return docsPages.map((page) => ({ slug: page.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const page = getDocPage(slug);
  if (!page) return { title: 'Not found' };
  return { title: page.title, description: page.description, alternates: { canonical: `/docs/${page.slug}` } };
}

export default async function DocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const page = getDocPage(slug);
  if (!page) notFound();
  const { previous, next } = getDocNeighbors(slug);
  return (
    <article className="docs-article">
      <p className="eyebrow">Docs</p>
      <h1>{page.title}</h1>
      <p className="lede">{page.description}</p>
      {page.blocks.map((block, index) => (
        <section key={index} className="doc-section">
          {block.heading ? <h2>{block.heading}</h2> : null}
          {block.paragraphs?.map((paragraph, i) => (
            <p key={i}>{paragraph}</p>
          ))}
          {block.bullets ? (
            <ul>
              {block.bullets.map((bullet, i) => (
                <li key={i}>{bullet}</li>
              ))}
            </ul>
          ) : null}
          {block.code ? <CodeBlock code={block.code.content} language={block.code.language} label={block.code.label} /> : null}
        </section>
      ))}
      <nav className="doc-pager" aria-label="Documentation previous and next">
        {previous ? (
          <Link href={`/docs/${previous.slug}`} className="pager-link">
            ← Previous: {previous.title}
          </Link>
        ) : (
          <span />
        )}
        {next ? (
          <Link href={`/docs/${next.slug}`} className="pager-link pager-next">
            Next: {next.title} →
          </Link>
        ) : (
          <Link href="/examples" className="pager-link pager-next">
            Next: Examples →
          </Link>
        )}
      </nav>
    </article>
  );
}
