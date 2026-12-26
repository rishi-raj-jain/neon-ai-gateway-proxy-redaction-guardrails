import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ baseURL: `${process.env.PROXY_URL}/anthropic`, apiKey: process.env.PROXY_KEY });

const stream = anthropic.messages.stream({
  model: 'claude-haiku-5-5',
  max_tokens: 300,
  messages: [{ role: 'user', content: 'Write a one-line reminder to email Jane Doe at jane.doe@example.com about invoice 1042.' }],
});

stream.on('text', (text) => process.stdout.write(text));
await stream.finalMessage();
console.log();
