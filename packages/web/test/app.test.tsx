import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from '../src/App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P1 = '11111111-1111-4111-8111-111111111111';
let container: HTMLDivElement;
let root: Root;

function jsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    clone() {
      return jsonResponse(data, status);
    },
  };
}

function mockApi(overrides: Record<string, unknown> = {}) {
  const responses: Record<string, unknown> = {
    '/api/bootstrap': {
      csrfToken: 'csrf-token',
      version: '1.0.0',
      opencodeVersion: '1.19.6',
      projects: [{ id: P1, name: 'alpha', slug: 'alpha', containerTargetPath: `/targets/${P1}/.opencode` }],
      vault: { status: 'available' },
    },
    '/api/projects': {
      projects: [
        {
          id: P1,
          name: 'alpha',
          slug: 'alpha',
          containerTargetPath: `/targets/${P1}/.opencode`,
          available: true,
        },
      ],
    },
    [`/api/projects/${P1}/apply-status`]: {
      projectId: P1,
      state: 'pending',
      code: null,
      message: 'Changes pending',
      pendingChanges: true,
      lastSnapshotId: null,
      lastAppliedAt: null,
    },
    [`/api/projects/${P1}`]: {
      projectId: P1,
      name: 'alpha',
      slug: 'alpha',
      current: { refs: [] },
      refStates: [],
      token: 'rev:0',
      autoApply: false,
      matchedProfileId: null,
      matchedProfileName: null,
      matchingProfileIds: [],
      headless: true,
      pinnedCount: 0,
      pendingUpdateCount: 0,
    },
    '/api/profiles': { profiles: [] },
    '/api/items': { items: [], total: 0, limit: 200, offset: 0, nextOffset: null },
    ...overrides,
  };
  return vi.fn(async (url: string) => {
    const key = String(url);
    if (key in responses) {
      const value = responses[key];
      if (value instanceof Error) throw value;
      return jsonResponse(value);
    }
    if (key.startsWith('/api/items')) return jsonResponse(responses['/api/items']);
    return jsonResponse({ code: 'not_found', message: 'Not found', requestId: 'r1' }, 404);
  });
}

async function renderApp() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  window.history.pushState({}, '', '/');
});

afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('application shell', () => {
  it('loads bootstrap/projects, shows global status, and exposes primary navigation', async () => {
    vi.stubGlobal('fetch', mockApi());
    await renderApp();
    expect(container.textContent).toContain('Changent');
    expect(container.textContent).toContain('Vault:');
    expect(container.textContent).toContain('Available');
    expect(container.textContent).toContain('alpha');
    const nav = container.querySelector('nav[aria-label="Main navigation"]');
    expect(nav?.textContent).toContain('Projects');
    expect(nav?.textContent).toContain('Library');
    expect(nav?.textContent).toContain('Secrets');
    expect(nav?.textContent).toContain('Access & Help');
  });

  it('renders URL-backed deep links for a project tab', async () => {
    window.history.pushState({}, '', `/projects/${P1}/current`);
    vi.stubGlobal('fetch', mockApi());
    await renderApp();
    expect(container.querySelector('h1')?.textContent).toBe('alpha');
    const currentTab = Array.from(container.querySelectorAll('button.tab')).find((b) => b.textContent === 'Current');
    expect(currentTab?.getAttribute('aria-current')).toBe('page');
  });

  it('opens an accessible dialog, traps focus, closes with Escape, and restores focus', async () => {
    vi.stubGlobal('fetch', mockApi());
    await renderApp();
    const statusButton = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Status')!;
    expect(statusButton).toBeTruthy();
    statusButton.focus();
    await act(async () => {
      statusButton.click();
    });
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(statusButton);
  });

  it('renders a safe error state with retry when the API is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    await renderApp();
    expect(container.textContent).toContain('Unable to load Changent');
    expect(container.textContent).toContain('Cannot reach the Changent server');
    expect(container.textContent).not.toContain('network down');
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('Retry'))).toBe(true);
  });
});
