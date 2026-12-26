# Redact personal data and block secrets before requests reach Neon AI Gateway

![](https://neon.com/api/og?title=UmVkYWN0IHBlcnNvbmFsIGRhdGEgYW5kIGJsb2NrIHNlY3JldHMgYmVmb3JlIHJlcXVlc3RzIHJlYWNoIE5lb24gQUkgR2F0ZXdheQ==)

<p>
  An API-compatible proxy for Neon AI Gateway on Neon Functions, with a redaction module that asks Jev, a decision model on the gateway's Decisions endpoint, to label possible personal data and secrets in each request. It swaps the values it finds for placeholders such as <code>[EMAIL_1]</code>, blocks secrets, and puts the values back in replies.
</p>

Guide &rarr; https://neon.com/guides/ai-gateway-proxy-redaction-guardrails

## Get started

You need Node.js 24 or later, a Neon account with [AI Gateway prepaid credits](https://neon.com/docs/ai-gateway/prepaid-credits), and the Neon CLI (`npm i -g neon@latest`).

```bash
git clone https://github.com/rishi-raj-jain/neon-ai-gateway-proxy-redaction-guardrails
cd neon-ai-gateway-proxy-redaction-guardrails
npm install
cp .env.example .env.local
neon link
neon psql -- -f schema.sql
neon psql -- -f redaction.sql
neon deploy
```

`neon link` asks for a project. Choose or create one in a [region that supports AI Gateway](https://neon.com/docs/ai-gateway/overview). `neon deploy` prints the proxy's function URL. Create a proxy key for a caller, which the script prints once:

```bash
node --env-file=.env.local scripts/keys.ts create --name my-app
```

Then set rules for each key or team with `neon psql`, as the [guide](https://neon.com/guides/ai-gateway-proxy-redaction-guardrails) shows.

## What's in the repository

- `src/policies/redaction.ts` is the redaction module: it reads the rules for each caller, replaces or blocks labeled values, runs the prompt guardrail, restores placeholders in replies, and writes counts to `redaction_events`.
- `src/policies/redaction/candidates.ts` finds the text that could be personal data or a secret, and holds the labels and placeholders.
- `src/policies/redaction/jev.ts` sends the candidates and guardrail questions to Jev on `/typesafe/v1/systemone`.
- `src/policies/redaction/fields.ts` and `stream.ts` read and write the text fields of each API, in requests, replies, and streamed events.
- `redaction.sql` creates the `redaction_policies` and `redaction_events` tables.
- `test/echo.ts` is a test function that returns the body it receives, for checking what the proxy forwards on a preview branch.
- `examples/` sends a request with each SDK.
- `src/` also holds the base proxy, and `schema.sql` creates its `proxy_keys` and `model_prices` tables. [Run an API-compatible proxy for Neon AI Gateway on Neon Functions](https://neon.com/guides/ai-gateway-proxy-neon-functions) explains how it works.
- `scripts/keys.ts` creates, lists, and revokes proxy keys.
