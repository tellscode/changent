import type { Metadata } from 'next';
import { examples } from '@/content/examples';
import { CodeBlock } from '@/components/CodeBlock';

export const metadata: Metadata = {
  title: 'Examples',
  description: 'Copyable, accurate Changent examples: provider config blocks, context documents and instructions, custom agents, skill bundles, secret placeholders, and host workflow commands.',
  alternates: { canonical: '/examples' },
};

export default function ExamplesPage() {
  return (
    <article className="docs-article examples-page">
      <p className="eyebrow">Examples</p>
      <h1>Copyable, accurate examples</h1>
      <p className="lede">
        These snippets match the shipped behavior of Changent and the host commands in the repository Makefile. Use them as templates for
        your own project-scoped OpenCode configuration.
      </p>
      <div className="example-list">
        {examples.map((example) => (
          <section key={example.id} className="example-card" id={example.id}>
            <h2>{example.title}</h2>
            <p>{example.description}</p>
            <CodeBlock code={example.code} language={example.language} label={`${example.filename} · ${example.language}`} />
            {example.notes ? (
              <ul className="example-notes">
                {example.notes.map((note, index) => (
                  <li key={index}>{note}</li>
                ))}
              </ul>
            ) : null}
          </section>
        ))}
      </div>
    </article>
  );
}
