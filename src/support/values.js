import { createHash } from 'node:crypto';

export class StationError extends Error {
  constructor(code, detail, status = 422) {
    super(detail);
    this.code = code;
    this.status = status;
  }
}

export function fail(code, detail, status) {
  throw new StationError(code, detail, status);
}

export function shape(value, required, optional = [], label = 'input') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid-input', label + ' must be an object');
  }
  const available = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!available.has(key)) {
      fail('invalid-input', label + ' has an unsupported field ' + key);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      fail('invalid-input', label + ' requires ' + key);
    }
  }
  return value;
}

export function integer(value, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail('invalid-input', label + ' is out of range');
  }
  return value;
}

export function word(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)) {
    fail('invalid-input', label + ' must be an identifier');
  }
  return value;
}

export function text(value, label, max = 250) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) {
    fail('invalid-input', label + ' must be printable text');
  }
  return value;
}

export function oneOf(value, choices, label) {
  if (!choices.includes(value)) {
    fail('invalid-input', label + ' must be one of ' + choices.join(', '));
  }
  return value;
}

export function list(value, label, min, max) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail('invalid-input', label + ' has an invalid length');
  }
  return value;
}

export function distinct(values, label) {
  if (new Set(values).size !== values.length) {
    fail('invalid-input', label + ' contains duplicate entries');
  }
  return values;
}

export function canonical(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(
      (name) => JSON.stringify(name) + ':' + canonical(value[name])
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function compare(a, b) {
  return a < b ? -1 : Number(a > b);
}

export function roundRatio(numerator, denominator) {
  const sign = Math.sign(numerator);
  return sign * Math.floor((Math.abs(numerator) + denominator / 2) / denominator);
}

export function positiveLimit(value, max = 500) {
  return integer(value, 'limit', 1, max);
}

export function timeRange(from, to, maxSpan) {
  integer(from, 'from');
  integer(to, 'to');
  if (to <= from || to - from > maxSpan) {
    fail('invalid-input', 'invalid time range');
  }
  return [from, to];
}

export function parseJson(source, label, status = 400) {
  try {
    return JSON.parse(source);
  } catch {
    fail('invalid-json', label + ' is not valid JSON', status);
  }
}

