CREATE TABLE IF NOT EXISTS redaction_policies (
  scope        text PRIMARY KEY CHECK (scope = 'default' OR scope LIKE 'key:%' OR scope LIKE 'team:%'),
  pii          text NOT NULL DEFAULT 'redact' CHECK (pii IN ('off', 'redact', 'block')),
  secrets      text NOT NULL DEFAULT 'block' CHECK (secrets IN ('off', 'redact', 'block')),
  disabled     text[] NOT NULL DEFAULT '{}',
  allow        text[] NOT NULL DEFAULT '{}',
  restore      boolean NOT NULL DEFAULT true,
  output_check boolean NOT NULL DEFAULT false,
  guardrail    boolean NOT NULL DEFAULT false,
  topic        text,
  fail_open    boolean NOT NULL DEFAULT false
);

INSERT INTO redaction_policies (scope) VALUES ('default') ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS redaction_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id text NOT NULL,
  key_id     text NOT NULL,
  team       text,
  dialect    text NOT NULL,
  model      text,
  direction  text NOT NULL,
  label      text NOT NULL,
  action     text NOT NULL,
  hits       integer NOT NULL,
  score      real,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS redaction_events_created_at ON redaction_events (created_at);
