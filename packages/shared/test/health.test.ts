import { describe, expect, it } from 'vitest';
import { createHealthResponse, HealthResponseSchema } from '../src/index.js';

describe('health schema', () => {
  it('builds a valid health response without secrets', () => {
    const response = createHealthResponse('1.0.0');
    expect(HealthResponseSchema.parse(response)).toEqual(response);
    expect(response.name).toBe('Changent');
    expect(response.status).toBe('ok');
  });
});
