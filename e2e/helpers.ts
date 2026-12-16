import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';

export const P1 = '11111111-1111-4111-8111-111111111111';
export const P2 = '22222222-2222-4222-8222-222222222222';

export async function csrfToken(request: APIRequestContext, baseURL = 'http://127.0.0.1:3100'): Promise<string> {
  const res = await request.get(`${baseURL}/api/bootstrap`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()).csrfToken as string;
}

export async function apiJson<T = unknown>(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  token?: string,
  data?: unknown,
  baseURL = 'http://127.0.0.1:3100',
): Promise<{ status: number; body: T }> {
  const res = await request.fetch(`${baseURL}${path}`, {
    method,
    headers: {
      ...(token ? { 'x-changent-csrf': token } : {}),
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(data !== undefined ? { data } : {}),
  });
  const body = (await res.json()) as T;
  return { status: res.status(), body };
}

export async function createProfileViaApi(request: APIRequestContext, name: string, token: string): Promise<string> {
  const result = await apiJson<{ id: string }>(request, 'POST', '/api/profiles', token, { name });
  expect(result.status).toBe(201);
  return result.body.id;
}

export async function createItemViaApi(
  request: APIRequestContext,
  token: string,
  payload: Record<string, unknown>,
): Promise<{ id: string; token: string; latestVersionId: string }> {
  const result = await apiJson<{ id: string; token: string; latestVersionId: string }>(request, 'POST', '/api/items', token, payload);
  expect(result.status).toBe(201);
  return result.body;
}

export async function expectNoSeriousAccessibilityViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(serious, JSON.stringify(serious, null, 2)).toEqual([]);
}

export function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}


export interface E2EWorkspace {
  workspace: string;
  dataDir: string;
  targetsRoot: string;
  manifestPath: string;
  masterKeyPath: string;
}

export function e2eWorkspace(): E2EWorkspace {
  return JSON.parse(readFileSync('/tmp/opencode/changent-e2e-workspace.json', 'utf8')) as E2EWorkspace;
}

export function targetRoot(projectId: string): string {
  return join(e2eWorkspace().targetsRoot, projectId, '.opencode');
}

export async function resolveDriftIfNeeded(request: APIRequestContext, token: string, projectId: string): Promise<void> {
  const drift = await apiJson<{ drifted: boolean; paths: string[] }>(request, 'GET', `/api/projects/${projectId}/drift`);
  if (!drift.body.drifted) return;
  const res = await request.fetch(`http://127.0.0.1:3100/api/projects/${projectId}/drift/resolve`, {
    method: 'POST',
    headers: {
      'x-changent-csrf': token,
      'content-type': 'application/json',
      'idempotency-key': `drift-clean-${projectId}-${Date.now()}-${Math.random()}`,
    },
    data: { action: 'overwrite', paths: drift.body.paths },
  });
  expect(res.ok()).toBeTruthy();
}
