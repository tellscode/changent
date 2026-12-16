import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SecretsPage } from '../src/pages/SecretsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('SecretsPage vault unavailable', () => {
  it('shows remediation guidance without cryptographic details and disables write actions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          vault: { status: 'unavailable', reason: 'master key is missing or unreadable' },
          credentials: [],
        }),
      })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<SecretsPage projects={[]} vault={{ status: 'unavailable' }} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Credential vault unavailable');
    expect(container.textContent).toContain('.secrets/master.key');
    expect(container.textContent).toContain('make restart');
    expect(container.textContent).not.toMatch(/GCM|nonce|auth tag|hex/i);
    const addButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Add credential'));
    expect(addButton?.disabled).toBe(true);
  });
});
