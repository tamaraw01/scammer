import process from 'node:process';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: process.env.VITE_BASE ?? './',
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
