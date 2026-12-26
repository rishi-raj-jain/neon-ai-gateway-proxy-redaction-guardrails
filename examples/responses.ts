import OpenAI from 'openai';

const openai = new OpenAI({ baseURL: `${process.env.PROXY_URL}/openai/v1`, apiKey: process.env.PROXY_KEY });

const response = await openai.responses.create({
  model: 'gpt-5-4-mini',
  input: 'Write a one-line reminder to email Jane Doe at jane.doe@example.com about invoice 1042.',
});

console.log(response.output_text);
