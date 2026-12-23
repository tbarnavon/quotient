export class DeskError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeskError';
    this.code = code;
    this.details = details;
  }
}

export function requireThat(condition, code, message, details) {
  if (!condition) {
    throw new DeskError(code, message, details);
  }
}

export function describeError(error) {
  if (error instanceof DeskError) {
    return { error: error.code, message: error.message, details: error.details };
  }
  return { error: 'internal', message: 'Unexpected desk failure', details: {} };
}

export function requiredText(value, field) {
  requireThat(typeof value === 'string' && value.trim().length > 0,
    'invalid-input', field + ' is required', { field });
  return value.trim();
}

export function identifier(value, field) {
  const cleaned = requiredText(value, field);
  requireThat(/^[a-z0-9][a-z0-9-]*$/.test(cleaned), 'invalid-input',
    field + ' must contain lowercase letters, digits or hyphens', { field });
  return cleaned;
}

export function wholeNumber(value, field, minimum = 0) {
  requireThat(Number.isSafeInteger(value) && value >= minimum,
    'invalid-input', field + ' must be an integer of at least ' + minimum, { field });
  return value;
}
