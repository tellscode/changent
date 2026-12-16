import type { ApplyStatus } from './api';

export function statusLabel(state: ApplyStatus['state']): string {
  switch (state) {
    case 'applied':
      return 'Applied — up to date';
    case 'pending':
      return 'Changes pending';
    case 'blocked':
      return 'Blocked';
    case 'drifted':
      return 'External changes detected';
    case 'recovery_required':
      return 'Recovery required';
    case 'target_unavailable':
      return 'Target unavailable';
  }
}

export function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function makeIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
