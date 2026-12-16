import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
export default defineConfig({
  plugins: [tailwindcss(), tanstackRouter({ autoCodeSplitting: true }), react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('/react-dom/') || id.includes('/react/') || id.includes('/scheduler/'))
            return 'vendor-react';
          if (id.includes('/@tanstack/')) return 'vendor-tanstack';
          if (id.includes('/@base-ui/')) return 'vendor-baseui';
          if (id.includes('/better-auth/')) return 'vendor-auth';
          if (id.includes('/lucide-react/')) return 'vendor-icons';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 4301,
    proxy: {
      '/api': { target: 'http://localhost:4300', ws: true },
      '/mcp': 'http://localhost:4300',
      '/.well-known': 'http://localhost:4300',
    },
  },
});
