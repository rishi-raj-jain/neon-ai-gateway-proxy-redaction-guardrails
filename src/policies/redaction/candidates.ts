// The labels Jev picks from, with the placeholder each one gets. "other" is never replaced.
export const LABELS = {
  person_name: { kind: 'pii', placeholder: 'NAME', means: 'The name of a person' },
  email: { kind: 'pii', placeholder: 'EMAIL', means: 'An email address' },
  phone: { kind: 'pii', placeholder: 'PHONE', means: 'A phone number' },
  payment_card: { kind: 'pii', placeholder: 'CARD', means: 'A payment card number' },
  government_id: {
    kind: 'pii',
    placeholder: 'GOV_ID',
    means: 'A government ID number, such as a Social Security, passport, or tax number',
  },
  bank_account: { kind: 'pii', placeholder: 'BANK', means: 'A bank account number or IBAN' },
  secret: {
    kind: 'secret',
    placeholder: 'SECRET',
    means: 'An API key, access token, password, private key, or other credential',
  },
  other: {
    kind: null,
    placeholder: null,
    means: 'Anything else, such as an order number, a date, a product or company name, or code',
  },
} as const;

export type Label = keyof typeof LABELS;

// Broad patterns tuned for recall. They find text that could be personal data or a secret,
// and Jev decides what each match is.
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // key blocks
  /[^\s@<>()[\]"'`,;:]+@[^\s@<>()[\]"'`,;:]+\.[A-Za-z]{2,}/g, // anything with an @ and a dot
  /\+?\(?\d[\d ().-]{6,}\d/g, // eight or more digits, with or without separators
  /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){10,30}\b/g, // IBAN-shaped
  /(?=[\w+/=.-]*\d)(?=[\w+/=.-]*[A-Za-z])[\w+/=.-]{19,}[\w+/=]/g, // long tokens with letters and digits
];

// Two to four capitalized words. A sentence often starts with a capitalized verb, as in
// "Email Jane Doe", so a run of three or more at the start of a sentence drops its first word.
const NAMES = /\b[A-Z][a-z]+(?: [A-Z][a-z'-]+){1,3}\b/g;
const SENTENCE_START = /(?:^|[.!?:]\s+|\n)$/;

export interface Candidate {
  start: number;
  end: number;
  value: string;
}

// Every match of every pattern, keeping the longest one where matches overlap.
export function findCandidates(text: string): Candidate[] {
  const all: Candidate[] = [];
  for (const p of PATTERNS) {
    for (const m of text.matchAll(p)) {
      all.push({ start: m.index, end: m.index + m[0].length, value: m[0] });
    }
  }
  for (const m of text.matchAll(NAMES)) {
    let start = m.index;
    const words = m[0].split(' ');
    if (words.length > 2 && SENTENCE_START.test(text.slice(0, start))) start += words[0].length + 1;
    all.push({
      start,
      end: m.index + m[0].length,
      value: text.slice(start, m.index + m[0].length),
    });
  }
  all.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Candidate[] = [];
  for (const c of all) {
    const last = out.at(-1);
    if (!last || c.start >= last.end) out.push(c);
    else if (c.end > last.end)
      out[out.length - 1] = { ...last, end: c.end, value: text.slice(last.start, c.end) };
  }
  return out;
}

export const PLACEHOLDER = /\[([A-Z]+(?:_[A-Z]+)*)_(\d+)\]/g;

// Holds the placeholder for each value in one request. It's never stored.
export class Vault {
  private byValue = new Map<string, string>();
  private byPlaceholder = new Map<string, string>();
  private next = new Map<string, number>();

  // A value the model wrote gets a placeholder that restore() leaves in place.
  placeholder(prefix: string, value: string, restorable = true): string {
    const key = `${restorable ? 'in' : 'out'}\u0000${prefix}\u0000${value}`;
    let p = this.byValue.get(key);
    if (!p) {
      const n = (this.next.get(prefix) ?? 0) + 1;
      this.next.set(prefix, n);
      p = `[${prefix}_${n}]`;
      this.byValue.set(key, p);
      if (restorable) this.byPlaceholder.set(p, value);
    }
    return p;
  }

  get size() {
    return this.byValue.size;
  }

  // In JSON text, such as tool call arguments, a value goes back with JSON string escapes.
  restore(text: string, json = false): string {
    return text.replace(PLACEHOLDER, (p) => {
      const value = this.byPlaceholder.get(p);
      if (value === undefined) return p;
      return json ? JSON.stringify(value).slice(1, -1) : value;
    });
  }
}

// Calls fn on each string in JSON text and writes the results back with JSON escapes.
// Text that isn't valid JSON, such as a partial stream fragment, is passed to fn whole.
export function mapJsonStrings(text: string, fn: (value: string) => string): string {
  try {
    JSON.parse(text);
  } catch {
    return fn(text);
  }
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) => {
    const value: string = JSON.parse(literal);
    const next = fn(value);
    return next === value ? literal : JSON.stringify(next);
  });
}

export type Action = 'off' | 'redact' | 'block';

// Matches per label, for the audit table and the block message. Never the values.
export interface Findings {
  redacted: Record<string, number>;
  blocked: Record<string, number>;
}

const count = (m: Record<string, number>, name: string) => (m[name] = (m[name] ?? 0) + 1);

// Replaces each candidate that has a redact label with its placeholder, and counts block labels.
export function applyLabels(
  text: string,
  labelOf: (value: string) => Label | undefined,
  actionFor: (label: Label) => Action,
  vault: Vault,
  found: Findings,
  restorable = true
): string {
  let out = '';
  let at = 0;
  for (const c of findCandidates(text)) {
    const label = labelOf(c.value);
    const action = label ? actionFor(label) : 'off';
    if (!label || action === 'off') continue;
    if (action === 'block') {
      count(found.blocked, label);
      continue;
    }
    count(found.redacted, label);
    const prefix = LABELS[label].placeholder!;
    out += text.slice(at, c.start) + vault.placeholder(prefix, c.value, restorable);
    at = c.end;
  }
  return out + text.slice(at);
}
