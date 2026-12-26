import { pool } from '../db';
import { errorResponse } from '../errors';
import type { Ctx, Policy } from '../types';
import {
  applyLabels,
  findCandidates,
  LABELS,
  mapJsonStrings,
  Vault,
  type Action,
  type Findings,
  type Label,
} from './redaction/candidates';
import { addSystemNote, requestSlots, responseSlots, type Slot } from './redaction/fields';
import { askJev, contextOf, type JevResult } from './redaction/jev';
import { restoreStream } from './redaction/stream';

const DIALECTS = new Set(['chat', 'responses', 'anthropic', 'gemini', 'embeddings']);
const LABEL_THRESHOLD = 0.5; // a label counts when Jev's confidence is at least this
const GUARDRAIL_THRESHOLD = 0.8;
const CACHE_MS = 30_000;
const NOTE =
  'Some values in this conversation, such as names, email addresses, phone numbers, and keys, were replaced with placeholders like [EMAIL_1]. Where you need a value, write its placeholder as it appears, and do not mention the replacement.';

interface Rules {
  scope: string;
  pii: Action;
  secrets: Action;
  disabled: string[];
  allow: string[];
  restore: boolean;
  output_check: boolean;
  guardrail: boolean;
  topic: string | null;
  fail_open: boolean;
}

interface AuditRow {
  direction: 'input' | 'output';
  label: string;
  action: string;
  hits: number;
  score?: number;
}

const OFF: Rules = {
  scope: 'none',
  pii: 'off',
  secrets: 'off',
  disabled: [],
  allow: [],
  restore: false,
  output_check: false,
  guardrail: false,
  topic: null,
  fail_open: false,
};

const cache = new Map<string, { at: number; rules: Rules }>();

// The most specific row wins: the caller's key, then its team, then default.
async function rulesFor(ctx: Ctx): Promise<Rules> {
  const { keyId, team } = ctx.caller;
  const scopes = [`key:${keyId}`, ...(team ? [`team:${team}`] : []), 'default'];
  const cached = cache.get(scopes.join('|'));
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rules;
  const { rows } = await pool.query<Rules>(
    'SELECT * FROM redaction_policies WHERE scope = ANY($1)',
    [scopes]
  );
  const rules = scopes.map((s) => rows.find((r) => r.scope === s)).find(Boolean) ?? OFF;
  cache.set(scopes.join('|'), { at: Date.now(), rules });
  return rules;
}

const actionFor =
  (rules: Rules) =>
  (label: Label): Action =>
    rules.disabled.includes(label)
      ? 'off'
      : LABELS[label].kind === 'secret'
        ? rules.secrets
        : LABELS[label].kind === 'pii'
          ? rules.pii
          : 'off';

const allowed = (rules: Rules, value: string) =>
  rules.allow.some((a) => value.toLowerCase().endsWith(a.toLowerCase()));

// The candidates in a set of text fields, with the text around each one.
function candidatesIn(slots: Slot[], rules: Rules) {
  const texts: string[] = [];
  for (const s of slots) {
    if (s.json) mapJsonStrings(s.get(), (v) => (texts.push(v), v));
    else texts.push(s.get());
  }
  return texts.flatMap((text) =>
    findCandidates(text)
      .filter((c) => !allowed(rules, c.value))
      .map((c) => ({ value: c.value, context: contextOf(text, c.start, c.end) }))
  );
}

// Replaces or counts each candidate whose label clears the threshold.
function redact(slots: Slot[], jev: JevResult, rules: Rules, vault: Vault, restorable = true) {
  const found: Findings = { redacted: {}, blocked: {} };
  const labelOf = (value: string) => {
    const a = jev.labels.get(value);
    return a && a.label !== 'other' && a.confidence >= LABEL_THRESHOLD ? a.label : undefined;
  };
  const apply = (text: string) =>
    applyLabels(text, labelOf, actionFor(rules), vault, found, restorable);
  for (const s of slots) s.set(s.json ? mapJsonStrings(s.get(), apply) : apply(s.get()));
  return found;
}

const rowsFrom = (direction: AuditRow['direction'], found: Findings): AuditRow[] => [
  ...Object.entries(found.redacted).map(([label, hits]) => ({
    direction,
    label,
    action: 'redacted',
    hits,
  })),
  ...Object.entries(found.blocked).map(([label, hits]) => ({
    direction,
    label,
    action: 'blocked',
    hits,
  })),
];

// One row per label and request, with counts and scores. Never the values.
function audit(ctx: Ctx, rows: AuditRow[]) {
  if (rows.length === 0) return;
  ctx.waitUntil(
    pool
      .query(
        `INSERT INTO redaction_events (request_id, key_id, team, dialect, model, direction, label, action, hits, score)
         SELECT $1, $2, $3, $4, $5, r.direction, r.label, r.action, r.hits, r.score
         FROM jsonb_to_recordset($6) AS r(direction text, label text, action text, hits int, score real)`,
        [
          ctx.requestId,
          ctx.caller.keyId,
          ctx.caller.team ?? null,
          ctx.req.dialect,
          ctx.req.model ?? null,
          JSON.stringify(rows),
        ]
      )
      .catch((err) => console.error('redaction audit insert failed', err))
  );
}

const unavailable = (ctx: Ctx) =>
  errorResponse(
    ctx,
    503,
    'redaction_unavailable',
    'The redaction check failed, so the request was not sent.'
  );

// The text the caller added in this turn: the messages and tool results after the last model reply.
function latestTurn(dialect: string, body: any): string {
  const since = (items: any[] = [], isModel: (item: any) => boolean) =>
    items.slice(items.findLastIndex(isModel) + 1);
  let turn: any;
  if (dialect === 'chat') {
    turn = {
      messages: since(body.messages, (m) => m.role === 'assistant').filter(
        (m) => m.role !== 'system' && m.role !== 'developer'
      ),
    };
  } else if (dialect === 'responses') {
    turn =
      typeof body.input === 'string'
        ? { input: body.input }
        : { input: since(body.input, (i) => i.role === 'assistant' || i.type === 'function_call') };
  } else if (dialect === 'anthropic') {
    turn = { messages: since(body.messages, (m) => m.role === 'assistant') };
  } else if (dialect === 'gemini') {
    turn = { contents: since(body.contents, (c) => c.role === 'model') };
  }
  return requestSlots(dialect, turn)
    .map((s) => s.get())
    .join('\n');
}

export const redaction: Policy = {
  name: 'redaction',

  async before(ctx) {
    if (!DIALECTS.has(ctx.req.dialect) || !ctx.req.body) return;
    const rules = await rulesFor(ctx);
    if (rules.pii === 'off' && rules.secrets === 'off' && !rules.guardrail) return;

    const slots = requestSlots(ctx.req.dialect, ctx.req.body);
    const guard =
      rules.guardrail && ctx.req.dialect !== 'embeddings'
        ? { turn: latestTurn(ctx.req.dialect, ctx.req.body), topic: rules.topic }
        : undefined;
    let jev: JevResult;
    try {
      const scan = rules.pii !== 'off' || rules.secrets !== 'off';
      jev = await askJev(scan ? candidatesIn(slots, rules) : [], guard);
    } catch (err) {
      console.error('redaction check failed', err);
      audit(ctx, [{ direction: 'input', label: 'jev', action: 'error', hits: 0 }]);
      return rules.fail_open ? undefined : unavailable(ctx);
    }

    const vault = new Vault();
    const found = redact(slots, jev, rules, vault);
    const rows = [
      ...rowsFrom('input', found),
      ...Object.entries(jev.scores).map(([label, score]) => ({
        direction: 'input' as const,
        label,
        action: score >= GUARDRAIL_THRESHOLD ? 'blocked' : 'passed',
        hits: score >= GUARDRAIL_THRESHOLD ? 1 : 0,
        score,
      })),
    ];
    audit(ctx, rows);

    const blocked = Object.keys(found.blocked);
    if (blocked.length) {
      return errorResponse(
        ctx,
        400,
        'content_blocked',
        `Request blocked by the redaction policy: it contains ${blocked.join(', ')}. Remove the value and send the request again.`
      );
    }
    const failed = rows.filter((r) => r.score !== undefined && r.action === 'blocked');
    if (failed.length) {
      const names = failed.map((r) => r.label).join(', ');
      return errorResponse(
        ctx,
        400,
        'guardrail_blocked',
        `Request blocked by the guardrail: ${names}.`
      );
    }
    // Without the note, models tend to point out the placeholders instead of using them.
    if (vault.size > 0) addSystemNote(ctx.req.dialect, ctx.req.body, NOTE);
    ctx.state.redaction = { rules, vault, found };
  },

  async forward(ctx, next) {
    const res = await next();
    const state = ctx.state.redaction as
      | { rules: Rules; vault: Vault; found: Findings }
      | undefined;
    if (!state || !res.ok) return res;
    const { rules, vault, found } = state;
    const type = res.headers.get('content-type') ?? '';
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    // Counts per label, such as "email=1, phone=1", so a caller can see what was replaced.
    const counts = Object.entries(found.redacted).map(([name, n]) => `${name}=${n}`);
    if (counts.length) headers.set('x-proxy-redacted', counts.join(', '));

    if (ctx.req.dialect === 'embeddings') {
      return new Response(res.body, { status: res.status, headers });
    }
    if (type.includes('text/event-stream')) {
      const body =
        rules.restore && vault.size > 0
          ? res.body!.pipeThrough(restoreStream(ctx.req.dialect, vault))
          : res.body;
      return new Response(body, { status: res.status, headers });
    }
    if (!type.includes('application/json') || (!rules.restore && !rules.output_check)) {
      return new Response(res.body, { status: res.status, headers });
    }

    const json = await res.json();
    const slots = responseSlots(ctx.req.dialect, json);
    if (rules.output_check) {
      // Runs before restore, so it finds only values the model wrote itself.
      let jev: JevResult;
      try {
        jev = await askJev(candidatesIn(slots, rules));
      } catch (err) {
        console.error('reply check failed', err);
        audit(ctx, [{ direction: 'output', label: 'jev', action: 'error', hits: 0 }]);
        if (!rules.fail_open) return unavailable(ctx);
        jev = { labels: new Map(), scores: {} };
      }
      const out = redact(slots, jev, rules, vault, false);
      audit(ctx, rowsFrom('output', out));
      const blocked = Object.keys(out.blocked);
      if (blocked.length) {
        return errorResponse(
          ctx,
          400,
          'output_blocked',
          `Response blocked by the redaction policy: the model's reply contains ${blocked.join(', ')}.`
        );
      }
    }
    if (rules.restore) for (const s of slots) s.set(vault.restore(s.get(), s.json));
    return new Response(JSON.stringify(json), { status: res.status, headers });
  },
};
