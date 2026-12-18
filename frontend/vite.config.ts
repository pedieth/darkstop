import { defineConfig } from 'vite';

// Static build: `npm run frontend:build` -> frontend/dist (plain files, any static host).
export default defineConfig({
  root: import.meta.dirname,
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  server: { port: 5173, strictPort: true },
});
