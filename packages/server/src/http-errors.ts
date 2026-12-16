import { StaleStateError, ValidationError } from './errors.js';

export function staleState(details?: unknown): StaleStateError {
  return new StaleStateError(details);
}

export function validation(message = 'Validation failed', details?: unknown): ValidationError {
  return new ValidationError(message, details);
}
