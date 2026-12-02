import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiProxy = {
    target: (env.VITE_API_URL || 'http://api.rawchunks.space').replace(/^https:\/\/api\.rawchunks\.space/, 'http://api.rawchunks.space'),
    changeOrigin: true,
    secure: false,
    timeout: 600000,
    proxyTimeout: 600000,
  };

  return {
    envPrefix: ['VITE_', 'NETWORK_MODE'],
    plugins: [react()],
    resolve: {
      alias: [
        { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
        { find: /^tone$/, replacement: path.resolve(import.meta.dirname, './src/lib/daw/tone.ts') },
      ],
    },
    test: {
      environment: 'jsdom',
      clearMocks: true,
    },
    server: {
      port: 3001,
      proxy: {
        '/api': apiProxy,
        '/embed': apiProxy,
        '/oembed': apiProxy,
        '/unfurl': apiProxy,
      },
    },
  };
});
