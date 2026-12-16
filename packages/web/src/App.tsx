import { useEffect, useState } from 'react';
import { HealthResponseSchema } from '@changent/shared';

type Status = 'loading' | 'ready' | 'error';

export function App() {
  const [status, setStatus] = useState<Status>('loading');

  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((res) => res.json())
      .then((data: unknown) => {
        if (!active) return;
        HealthResponseSchema.parse(data);
        setStatus('ready');
      })
      .catch(() => {
        if (active) setStatus('error');
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="shell">
      <header className="topbar">
        <strong>Changent</strong>
        <span className="status" role="status">
          {status === 'loading' ? 'Connecting…' : status === 'ready' ? 'Server connected' : 'Server unavailable'}
        </span>
      </header>
      <section className="content">
        <h1>Project-scoped OpenCode configuration</h1>
        <p>Changent is starting up. Use the panel to curate configuration items, profiles, and secrets.</p>
      </section>
    </main>
  );
}
