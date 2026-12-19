import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
function getNodeModulePackage(id: string): string | undefined {
  const normalized = id.replaceAll('\\', '/');
  const marker = '/node_modules/';
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return undefined;
  const rest = normalized.slice(index + marker.length);
  if (rest.startsWith('@')) {
    const [scope, name] = rest.split('/');
    return scope && name ? `${scope}/${name}` : undefined;
  }
  return rest.split('/')[0] || undefined;
}

export default defineConfig({
  plugins: [tailwindcss(), tanstackRouter({ autoCodeSplitting: true }), react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const pkg = getNodeModulePackage(id);
          if (!pkg) return undefined;
          if (pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler') return 'vendor-react';
          if (pkg.startsWith('@tanstack/')) return 'vendor-tanstack';
          if (pkg.startsWith('@base-ui/')) return 'vendor-baseui';
          if (pkg === 'better-auth' || pkg.startsWith('@better-auth/') || pkg === 'better-call')
            return 'vendor-auth';
          if (pkg === 'lucide-react') return 'vendor-icons';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 4301,
    proxy: {
      '/api': { target: 'http://localhost:4300', ws: true },
      '/health': 'http://localhost:4300',
      '/mcp': 'http://localhost:4300',
      '/.well-known': 'http://localhost:4300',
    },
  },
});
