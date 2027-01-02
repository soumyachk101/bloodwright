import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const hidden = '[REDACTED]';
const secretKeys = new Set(('token access_token id_token refresh_token api_key apikey key secret password passwd pwd auth '
  + 'authorization session session_id sid sig signature code jwt bearer client_secret private_key').split(' '));
const privateInputs = { fill: 'value', type: 'text', eval: 'expression' };
const schemaEnums = {
  action: new Set(('open snapshot click fill type press hover select back forward reload wait batch text eval screenshot '
    + 'resize emulateMedia tabs newTab switchTab closeTab close').split(' ')),
  status: new Set(['succeeded', 'failed', 'uncertain']),
};

function scrub(value, known) {
  if (known.size) {
    const originals = [...known].sort((a, b) => b.length - a.length)
      .map(item => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    value = value.replace(new RegExp(originals.join('|'), 'g'), hidden);
  }
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#@]+@/gi, '$1' + hidden + '@')
    .replace(/([?&])([^\s?&#=]+)=([^\s&#"'<>]*)/g, (match, separator, key) => {
      try {
        if (secretKeys.has(decodeURIComponent(key).toLowerCase())) return separator + key + '=' + hidden;
      } catch {}
      return match;
    })
    .replace(/("(?:set-cookie|cookies?|authorization|password|token|secret|api_key)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
      '$1"' + hidden + '"')
    .replace(/\b((?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]*/gi, '$1' + hidden)
    .replace(/\b(Bearer[ \t]+)[\w.~+/-]+=*/gi, '$1' + hidden)
    .replace(/\b(?:eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:sk-|[ps]k_live_|gh[pous]_|github_pat_|xox[baprs]-)[\w-]+|AKIA[0-9A-Z]{16}|AIza[\w-]{35})\b/g, hidden)
    .replace(/\b((?:password|token|secret|api_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;<>]+)/gi, '$1' + hidden);
}

function sanitize(value, known, ancestors = new Set(), structuredValues = false) {
  if (typeof value === 'string') return scrub(value, known);
  if (typeof value === 'bigint') return scrub(String(value), known);
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  const result = Array.isArray(value)
    ? value.map(item => sanitize(item, known, ancestors, structuredValues))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (structuredValues && (secretKeys.has(key.toLowerCase()) || /^(?:set-cookie|cookies?)$/i.test(key))) {
        return [scrub(key, known), hidden];
      }
      if (!structuredValues && Object.hasOwn(schemaEnums, key) && schemaEnums[key].has(item)) return [key, item];
      return [structuredValues ? scrub(key, known) : key, sanitize(item, known, ancestors, structuredValues)];
    }));
  ancestors.delete(value);
  return result;
}

function sanitizeEvent(event, known) {
  const { step, stepIndex, session, timestamp, durationMs, action, changes, ...payload } = event;
  return {
    ...event, ...sanitize(payload, known),
    changes: changes && {
      ...sanitize(Object.fromEntries(Object.entries(changes).filter(([key]) => key !== 'steps')), known),
      ...(changes.steps && { steps: changes.steps.map(event => sanitizeEvent(event, known)) }),
    },
  };
}

function serialize(data) {
  const ancestors = [];
  return JSON.stringify(data, function (_, value) {
    if (typeof value === 'bigint') return String(value);
    if (!value || typeof value !== 'object') return value;
    while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
    if (ancestors.includes(value)) return '[Circular]';
    ancestors.push(value);
    return value;
  }, 2);
}

export class RunTraceRecorder {
  #data;
  #known = new Set();
  #redact;
  #includeInputValues;

  constructor({ session, path, redact, includeInputValues }) {
    this.path = resolve(path);
    this.#redact = redact;
    this.#includeInputValues = includeInputValues;
    this.#data = {
      version: 1, session: redact ? scrub(session, this.#known) : session, startedAt: new Date().toISOString(),
      stoppedAt: null, redaction: { enabled: redact, includeInputValues },
      summary: { totalEvents: 0, actions: 0, succeeded: 0, failed: 0, uncertain: 0 }, events: [],
    };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.#flush();
  }

  #flush() {
    const temporary = join(dirname(this.path), '.bloodwright-trace-' + randomUUID());
    try {
      writeFileSync(temporary, serialize(this.#data) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  input(action, input) {
    if (action === 'batch') {
      if (input.recovery === true) {
        if (Array.isArray(input.steps)) {
          for (const step of input.steps) {
            if (step?.action === 'fill' || step?.action === 'type') this.input(step.action, step);
          }
        }
        return { recovery: true };
      }
      if (Array.isArray(input.steps)) {
        return { ...input, steps: input.steps.map(step => step && this.input(step.action, step)) };
      }
    }
    const field = Object.hasOwn(privateInputs, action) && privateInputs[action];
    const cookieExpression = action === 'eval' && this.#redact && /cookie/i.test(input.expression);
    if ((!this.#includeInputValues || cookieExpression) && field && Object.hasOwn(input, field)) {
      if (this.#redact && typeof input[field] === 'string' && input[field].length >= 4) this.#known.add(input[field]);
      return { ...input, [field]: hidden };
    }
    return input;
  }

  observation(action, input, result) {
    if (result?.snapshot) return result.snapshot;
    if (action === 'snapshot') return result;
    if (action === 'text' && result) return { text: result.text };
    if (action === 'eval' && result) {
      const hide = !this.#includeInputValues || input.expression === hidden;
      return { value: hide ? hidden : this.#redact ? sanitize(result.value, this.#known, new Set(), true) : result.value };
    }
  }

  record(event) {
    if (this.#data.stoppedAt) return;
    const { summary, events, session } = this.#data;
    const status = event.outcome?.status ?? (event.error === undefined ? 'succeeded' : 'failed');
    summary.totalEvents++;
    if (event.outcome) summary.actions++;
    summary[status]++;
    if (this.#redact) {
      event = sanitizeEvent(event, this.#known);
    }
    events.push({ step: summary.totalEvents, session, ...event });
    this.#flush();
  }

  stop() {
    this.#data.stoppedAt ??= new Date().toISOString();
    this.#flush();
    return { path: this.path, events: this.#data.events.length, summary: { ...this.#data.summary } };
  }
}
