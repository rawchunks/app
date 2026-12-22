import { defineConfig, loadEnv, type Connect, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';

function editorIsolationPlugin(): Plugin {
  const applyHeader: Connect.NextHandleFunction = (req, res, next) => {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname === '/editor' || pathname.startsWith('/editor/')) {
      res.setHeader('Document-Isolation-Policy', 'isolate-and-credentialless');
    }
    next();
  };
  return {
    name: 'editor-document-isolation-policy',
    configureServer(server) {
      server.middlewares.use(applyHeader);
    },
    configurePreviewServer(server) {
      server.middlewares.use(applyHeader);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiProxy = {
    target: env.VITE_API_URL || 'https://api.rawchunks.space',
    changeOrigin: true,
    secure: true,
    timeout: 600000,
    proxyTimeout: 600000,
  };
  const fsAllow = [import.meta.dirname];
  const dspPkgDir = path.resolve(import.meta.dirname, 'node_modules/@rawchunks/dsp');
  if (fs.existsSync(dspPkgDir)) {
    const resolvedDsp = fs.realpathSync(dspPkgDir);
    if (!fsAllow.includes(resolvedDsp)) {
      fsAllow.push(resolvedDsp);
    }
  }

  return {
    envPrefix: ['VITE_', 'NETWORK_MODE'],
    plugins: [react(), editorIsolationPlugin()],
    optimizeDeps: {
      exclude: ['@rawchunks/dsp', 'loro-crdt'],
    },
    worker: {
      format: 'es',
    },
    assetsInclude: ['**/*.wasm', '**/*.bin'],
    resolve: {
      alias: [
        { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
      ],
    },
    test: {
      environment: 'jsdom',
      clearMocks: true,
    },
    server: {
      port: 3001,
      strictPort: false,
      fs: {
        allow: fsAllow,
      },
      proxy: {
        '/api': apiProxy,
        '/embed': apiProxy,
        '/oembed': apiProxy,
        '/unfurl': apiProxy,
      },
    },
  };
});
