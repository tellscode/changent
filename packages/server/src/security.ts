import { randomBytes, timingSafeEqual } from 'node:crypto';
import { ZodError } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { makeErrorResponse } from '@changent/shared';
import type { ServerConfig } from './config.js';
import { AppError } from './errors.js';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function createCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}

function parseHostHeader(hostHeader: string): { hostname: string; port: string | null } | null {
  try {
    const parsed = new URL(`http://${hostHeader}`);
    if (parsed.username || parsed.password) return null;
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port || null };
  } catch {
    return null;
  }
}

export function isAllowedHost(hostHeader: string | undefined, config: ServerConfig): boolean {
  if (!hostHeader) return false;
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  const allowedNames = new Set(LOOPBACK_HOSTNAMES);
  for (const extra of config.allowedHosts) {
    allowedNames.add(extra.toLowerCase());
  }
  if (!allowedNames.has(parsed.hostname)) return false;
  // Port 0 means an ephemeral test port; the hostname check still blocks DNS rebinding.
  if (config.port > 0 && parsed.port !== null && Number(parsed.port) !== config.port) return false;
  if (config.port > 0 && parsed.port === null) return false;
  return true;
}

function originAllowed(originHeader: string | undefined, config: ServerConfig): boolean {
  if (originHeader === undefined) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.host;
    if (!isAllowedHost(host, config)) return false;
    if (config.port > 0 && parsed.port && Number(parsed.port) !== config.port) return false;
    return true;
  } catch {
    return false;
  }
}

function csrfMatches(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function registerSecurity(app: FastifyInstance, config: ServerConfig, csrfToken: string): void {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    reply.header('Cache-Control', 'no-store');
    reply.removeHeader('access-control-allow-origin');

    if (!isAllowedHost(request.headers.host, config)) {
      throw new AppError('host_rejected', 'Request Host is not allowed', 403);
    }
    if (request.url.startsWith('/api/')) {
      if (!originAllowed(request.headers.origin, config)) {
        throw new AppError('origin_rejected', 'Cross-origin API requests are not allowed', 403);
      }
      if (MUTATING_METHODS.has(request.method.toUpperCase())) {
        const supplied = request.headers['x-changent-csrf'];
        const token = Array.isArray(supplied) ? supplied[0] : supplied;
        if (!csrfMatches(csrfToken, token)) {
          throw new AppError('csrf_invalid', 'Missing or invalid CSRF token', 403);
        }
      }
    }
  });
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send(
        makeErrorResponse('validation_failed', 'Validation failed', String(request.id), {
          issues: error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        }),
      );
    }
    if (error instanceof AppError) {
      return reply
        .code(error.statusCode)
        .send(makeErrorResponse(error.code, error.message, String(request.id), error.details));
    }
    const fastifyError = error as { statusCode?: number; validation?: unknown };
    if (fastifyError.validation) {
      return reply
        .code(400)
        .send(
          makeErrorResponse(
            'validation_failed',
            'Request validation failed',
            String(request.id),
            fastifyError.validation,
          ),
        );
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply
      .code(fastifyError.statusCode && fastifyError.statusCode < 500 ? fastifyError.statusCode : 500)
      .send(makeErrorResponse('internal_error', 'An internal error occurred', String(request.id)));
  });
}

export function requireCsrfHeader(request: FastifyRequest): void {
  if (!request.headers['x-changent-csrf']) {
    throw new AppError('csrf_invalid', 'Missing or invalid CSRF token', 403);
  }
}
