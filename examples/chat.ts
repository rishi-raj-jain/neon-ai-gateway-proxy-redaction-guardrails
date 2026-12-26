import OpenAI from 'openai';

const openai = new OpenAI({ baseURL: `${process.env.PROXY_URL}/v1`, apiKey: process.env.PROXY_KEY });

const { data: stream, response } = await openai.chat.completions
  .create({
    model: 'gpt-5-4-mini',
    stream: true,
    messages: [{ role: 'user', content: 'Write a one-line reminder to email Jane Doe at jane.doe@example.com about invoice 1042.' }],
  })
  .withResponse();

console.log('x-proxy-redacted:', response.headers.get('x-proxy-redacted'));
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
console.log();
