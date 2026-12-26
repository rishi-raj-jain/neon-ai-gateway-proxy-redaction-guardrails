import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  aiGateway: true,
  functions: {
    proxy: {
      name: 'AI Gateway proxy',
      source: './src/index.ts',
    },
  },
});
