import { useEffect, useState } from 'react';
import { api, type ItemSummary, type ProjectSummaryWithAvailability } from '../api';
import { Badge, EmptyState, ErrorBanner, Spinner } from '../ui';

export function LibraryPage(props: { projects: ProjectSummaryWithAvailability[]; onChanged: () => void }) {
  const [items, setItems] = useState<ItemSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function load() {
    setError(null);
    try {
      const result = await api.listItems({ limit: 200 });
      setItems(result.items);
    } catch (err) {
      setError(err);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <section className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Library</p>
          <h1>Reusable configuration items</h1>
          <p className="lede">Curate config blocks, context documents, skills, and agents once, then reuse them in profiles and projects.</p>
        </div>
      </header>
      {error ? <ErrorBanner error={error} onRetry={() => void load()} /> : null}
      {!items && !error ? <Spinner label="Loading library" /> : null}
      {items && items.length === 0 ? (
        <EmptyState title="No library items yet">
          Create an authored item or add one from the Library actions once this page finishes loading.
        </EmptyState>
      ) : null}
      {items && items.length > 0 ? (
        <ul className="simple-list">
          {items.map((item) => (
            <li key={item.id}>
              <span>
                <strong>{item.displayName}</strong> <span className="muted small">{item.slug}</span>
              </span>
              <Badge>{item.category}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="muted small">{props.projects.length} authorized project(s).</p>
    </section>
  );
}
