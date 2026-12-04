import { VitePWA } from 'vite-plugin-pwa';
import type { Plugin } from 'vite';
import { defineConfig, loadEnv } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Cross-origin isolation (#400 A) → SharedArrayBuffer → multithreaded wllama / ORT.
 * Mirrors ISOLATION_HEADERS in src/utils/crossOriginIsolation.ts (also served by public/.htaccess
 * and, as a fallback, the service worker).
 */
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

/** Emits dist/version.json `{ sha, builtAt }` so smoke / release checks can match the deployed commit. */
function versionJsonPlugin(): Plugin {
  return {
    name: 'jokesters-version-json',
    apply: 'build',
    generateBundle() {
      let sha = process.env.GITHUB_SHA ?? '';
      if (!sha) {
        try {
          sha = execSync('git rev-parse HEAD', { cwd: repoRoot }).toString().trim();
        } catch {
          sha = 'unknown';
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ sha, builtAt: new Date().toISOString() }) + '\n',
      });
    },
  };
}

function useCustomWebLLM(): boolean {
  return process.env.USE_CUSTOM_WEBLLM === '1' || process.env.USE_CUSTOM_WEBLLM === 'true';
}

function normalizeAppBasePath(value: string): string {
  const trimmed = value.trim();
  const segments = trimmed.split('/').filter(Boolean);
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    /[?#\\\s]/.test(trimmed) ||
    segments.length === 0 ||
    segments.some((segment) => !/^[A-Za-z0-9._~-]+$/.test(segment) || segment === '.' || segment === '..')
  ) {
    throw new Error('VITE_APP_BASE_PATH must be an app-specific absolute path, e.g. /the-jokesters/.');
  }
  return `/${segments.join('/')}/`;
}

function webllmResolveAlias(): Record<string, string> {
  if (!useCustomWebLLM()) return {};
  const distEntry = path.resolve(repoRoot, '3rd_party/web-llm-dist/lib/index.js');
  if (!fs.existsSync(distEntry)) {
    console.warn(
      '[vite] USE_CUSTOM_WEBLLM is set but 3rd_party/web-llm-dist/lib/index.js is missing.\n' +
        '       Run ./scripts/build-webllm.sh first.',
    );
  }
  return { '@mlc-ai/web-llm': distEntry };
}

/**
 * onnxruntime-web bundles locate their wasm with `new URL('ort-wasm-*.wasm', import.meta.url)`,
 * so Vite emits a private ~25 MB copy beside every bundle that imports it (about 75 MB in total).
 * Those are only fallbacks: the app always sets `ort.env.wasm.wasmPaths` to the single copy in
 * `assets/ort/` (see src/audio/ortWasmPath.ts) and transformers.js sets its own CDN path.
 * Drop the unused copies so they are neither shipped nor precached by the service worker.
 */
function dropOrtFallbackWasm(): Plugin {
  return {
    name: 'drop-ort-fallback-wasm',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (/^assets\/ort-wasm-[^/]*\.wasm$/.test(fileName)) delete bundle[fileName];
      }
    },
  };
}

/**
 * Vite normally builds each `new Worker(new URL(...))` in an isolated Rollup graph,
 * duplicating web-llm (including its tokenizer WASM-in-JS) in the legacy and worker bundles.
 * Emit this module worker in the app graph instead: both realms load the same ESM chunks.
 * Keep the standard inline constructor in source for Vite dev and the source-pattern guards.
 */
export function sharedMlcWorker(): Plugin {
  const client = path.resolve(repoRoot, 'src/llm/worker/mlcWorkerEngine.ts');
  const entry = path.resolve(repoRoot, 'src/llm/worker/mlc.worker.ts');
  return {
    name: 'jokesters-shared-mlc-worker',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (id !== client) return;
      const workerUrl = "new URL('./mlc.worker.ts', import.meta.url)";
      if (!code.includes(workerUrl)) this.error('MLC worker constructor changed; update sharedMlcWorker.');
      const reference = this.emitFile({ type: 'chunk', id: entry, name: 'mlc.worker' });
      return {
        code: code.replace(workerUrl, `import.meta.ROLLUP_FILE_URL_${reference}`),
        map: null,
      };
    },
  };
}

const webllmAlias = webllmResolveAlias();

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, repoRoot, 'VITE_');
  const appBasePath = normalizeAppBasePath(env.VITE_APP_BASE_PATH || '/the-jokesters/');
  // Deployed under a shared origin (test.1ink.us/the-jokesters/, go.1ink.us/the-jokesters/)
  // alongside unrelated sibling apps. Keep all generated URLs and the PWA scope under
  // this app-specific path; staging can override it with VITE_APP_BASE_PATH.
  const pwaScope = appBasePath;

  return {
    base: appBasePath,
    resolve: {
      alias: webllmAlias,
    },
    server: {
      headers: isolationHeaders,
      fs: {
        allow: ['..'],
      },
    },
    preview: {
      headers: isolationHeaders,
    },
    build: {
      target: 'es2022',
      cssCodeSplit: true,
      minify: 'esbuild',
      sourcemap: false,
      rollupOptions: {
        input: process.env.PERF_BENCHMARK === '1'
          ? {
              index: path.resolve(repoRoot, 'index.html'),
              benchmark: path.resolve(repoRoot, 'tests/perf/browser-runner.html'),
            }
          : path.resolve(repoRoot, 'index.html'),
        output: {
          manualChunks: (id) => {
            // The `?url` wasm modules are tiny stubs referenced from the initial bundle (wllamaRuntime);
            // keep them out of this chunk so the wllama JS is only fetched when llama.cpp is selected.
            if (id.includes('@wllama/wllama') && !id.includes('.wasm')) return 'llamacpp-engine';
            if (id.includes('@huggingface/transformers')) return 'transformers-engine';
            if (id.includes('three/src')) return 'three-core';
            if (id.includes('three/examples')) return 'three-examples';
            if (id.includes('onnxruntime-web')) return 'onnx-runtime';
            if (id.includes('@mlc-ai/web-llm') || id.includes('3rd_party/web-llm-dist/lib/index.js')) return 'webllm-engine';
          },
          chunkFileNames: (chunkInfo) => `assets/${chunkInfo.name}-[hash].js`,
          entryFileNames: 'assets/[name]-[hash].js',
          assetFileNames: (assetInfo) => {
            const info = assetInfo.name || '';
            if (info.endsWith('.css')) return 'assets/[name]-[hash][extname]';
            if (info.endsWith('.wasm')) return 'assets/[name][extname]';
            return 'assets/[name]-[hash][extname]';
          },
        },
      },
      chunkSizeWarningLimit: 600,
    },
    plugins: [
      versionJsonPlugin(),
      sharedMlcWorker(),
      VitePWA({
        registerType: 'autoUpdate',
        strategies: 'injectManifest',
        srcDir: 'src',
        filename: 'service-worker.ts',
        base: pwaScope,
        scope: pwaScope,
        injectManifest: {
          injectionPoint: undefined,
        },
        manifest: {
          name: 'The Jokesters',
          short_name: 'Jokesters',
          description: 'Five AI comedians improvise a live show with 3D avatars and voices, running entirely in your browser',
          theme_color: '#6b46c1',
          background_color: '#0f0f23',
          display: 'standalone',
          orientation: 'any',
          // Relative — resolved against the manifest's own URL, so this works whether the
          // app is deployed at the site root or under a subpath (e.g. /the-jokesters/).
          start_url: '.',
          icons: [
            { src: 'icons/jokesters.svg', sizes: 'any', type: 'image/svg+xml' },
            { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
            { src: 'icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
            { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        devOptions: { enabled: true },
      }),
      dropOrtFallbackWasm(),
      viteStaticCopy({
        targets: [
          {
            // Only the variant the default `onnxruntime-web` entry (ort.bundle.min.mjs) requests:
            // the JSEP build, which serves both the webgpu and wasm execution providers.
            // The remaining dist/ files (asyncify, jspi, plain, webgl, all.*) are never fetched.
            src: 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.{wasm,mjs}',
            dest: 'assets/ort',
          },
        ],
      }),
    ],
    optimizeDeps: {
      exclude: ['@mlc-ai/web-llm', 'onnxruntime-web', '@wllama/wllama', '@huggingface/transformers'],
    },
    worker: {
      format: 'es',
      plugins: () => [],
    },
  };
});
