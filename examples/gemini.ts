import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({
  apiKey: process.env.PROXY_KEY,
  httpOptions: { baseUrl: `${process.env.PROXY_URL}/gemini`, apiVersion: 'v1beta' },
});

const response = await ai.models.generateContent({
  model: 'gemini-3-8-flash',
  contents: 'Write a one-line reminder to email Jane Doe at jane.doe@example.com about invoice 1042.',
});

console.log(response.text);
