// Vite config for e2e harnesses that must not collide with the developer's own servers on 3000/5173.
// Ports come from E2E_WEB_PORT / E2E_API_PORT (defaults: the normal dev ports).
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const web = Number(process.env.E2E_WEB_PORT ?? 5173);
const api = Number(process.env.E2E_API_PORT ?? 3000);
export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  server: {
    port: web,
    strictPort: true,
    proxy: {
      '^/api/': `http://localhost:${api}`,
      '/socket.io': { target: `http://localhost:${api}`, ws: true },
    },
  },
});
