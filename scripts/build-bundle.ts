// scripts/build-bundle.ts
// Usage: bun scripts/build-bundle.ts [--watch] [--minify] [--no-sourcemap]
//
// Production build: bun scripts/build-bundle.ts --minify
// Dev build:        bun scripts/build-bundle.ts
// Watch mode:       bun scripts/build-bundle.ts --watch

import * as esbuild from 'esbuild'
import { resolve, dirname, extname } from 'path'
import { existsSync, statSync, chmodSync, readFileSync, writeFileSync } from 'fs'
import { fileURLToPath } from 'url'

// Bun: import.meta.dir — Node 21+: import.meta.dirname — fallback
const __dir: string =
  (import.meta as any).dir ??
  (import.meta as any).dirname ??
  dirname(fileURLToPath(import.meta.url))

const ROOT = resolve(__dir, '..')
const watch = process.argv.includes('--watch')
const minify = process.argv.includes('--minify')
const noSourcemap = process.argv.includes('--no-sourcemap')

// Read version from package.json for MACRO injection
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf-8'))
const version = pkg.version || '0.0.0-dev'

function fileExists(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

// ── Plugin: resolve bare 'src/' imports (tsconfig baseUrl: ".") ──
// The codebase uses `import ... from 'src/foo/bar.js'` which relies on
// TypeScript's baseUrl resolution. This plugin maps those to real TS files.
const srcResolverPlugin: esbuild.Plugin = {
  name: 'src-resolver',
  setup(build) {
    build.onResolve({ filter: /^src\// }, (args) => {
      const basePath = resolve(ROOT, args.path)

      // Already exists as a file (not directory)
      if (fileExists(basePath)) {
        return { path: basePath }
      }

      // Strip .js/.jsx and try TypeScript extensions
      const withoutExt = basePath.replace(/\.(js|jsx)$/, '')
      for (const ext of ['.ts', '.tsx', '.mjs', '.js', '.jsx']) {
        const candidate = withoutExt + ext
        if (fileExists(candidate)) {
          return { path: candidate }
        }
      }

      // Try as directory with index file
      const dirPath = withoutExt
      if (!fileExists(dirPath)) {
        for (const ext of ['.ts', '.tsx', '.mjs', '.js', '.jsx']) {
          const candidate = resolve(dirPath, 'index' + ext)
          if (fileExists(candidate)) {
            return { path: candidate }
          }
        }
      }

      // Let esbuild handle it (will error if truly missing)
      return undefined
    })
  },
}

// ── Plugin: stub out require() calls for Anthropic-internal modules ──
// With USER_TYPE === 'ant' eliminated, these are dead code but esbuild
// still tries to resolve them statically. Return stubs to avoid errors.
const stubRequirePlugin: esbuild.Plugin = {
  name: 'stub-internal-requires',
  setup(build) {
    // Stub Anthropic-internal JS modules referenced via require()
    const stubFilter =
      /(\.assistant\.|assistant\/|\/assistant\/|\.commands\/|commands\/|\.services\/|services\/|\.tools\/|tools\/|\.tasks\/|tasks\/|\.server\/|server\/|\.claude-api\/|claude-api\/|\.verify\/|verify\/|\.contextCollapse\/|contextCollapse\/|\.skillSearch\/|skillSearch\/|\.proactive\/|proactive\/|\.jobs\/|jobs\/|\.devtools|devtools\.|\.daemon\/|daemon\/|\.cli\/bg\.|cli\/bg\.|\.cli\/handlers\/|cli\/handlers\/|\.environment-runner\/|environment-runner\/|\.self-hosted-runner\/|self-hosted-runner\/|\.reactiveCompact|reactiveCompact\.|\.udsMessaging|udsMessaging\.|\.sessionTranscript|sessionTranscript\.|\.mcpSkills|mcpSkills\.|\.systemThemeWatcher|systemThemeWatcher\.|\.types\/connectorText|connectorText\.|\.UserGitHubWebhookMessage|UserGitHubWebhookMessage\.|\.UserForkBoilerplateMessage|UserForkBoilerplateMessage\.|\.UserCrossSessionMessage|UserCrossSessionMessage\.|\.ReviewArtifactPermissionRequest|ReviewArtifactPermissionRequest\.|\.MonitorPermissionRequest|MonitorPermissionRequest\.|\.SnipBoundaryMessage|SnipBoundaryMessage\.|\.attributionHooks|attributionHooks\.|\.taskSummary|taskSummary\.|\.SnapshotUpdateDialog|SnapshotUpdateDialog\.|\.runtimeTypes|runtimeTypes\.|\.toolTypes|toolTypes\.|\.coreTypes|coreTypes\.|\.global\.d\.ts|global\.d\.ts|\.overflowTest|overflowTest\.|\.contextCollapseHook|contextCollapseHook\.|\.interactiveHelpers|interactiveHelpers\.|\.permissions\/|permissions\/|\.mcpPermissionHandler|mcpPermissionHandler\.|\.mcpPermissionContext|mcpPermissionContext\.|\.compactConfig|compactConfig\.|\.featureCheck|featureCheck\.|\.prefetch|prefetch\.|\.VerifyPlanExecution|VerifyPlanExecution\.|\.CtxInspect|CtxInspect\.|\.TerminalCapture|TerminalCapture\.|\.ssh\/|\.createSSHSession|createSSHSession\.|\.memoryShapeTelemetry|memoryShapeTelemetry\.|\.cachedMicrocompact|cachedMicrocompact\.|\.microCompact|microCompact\.|\.OverflowTestTool|OverflowTestTool\.|\.paws-provider\/resource|paws-provider\/resource|\.paws-provider\/error|paws-provider\/error|\.paws-provider\/streaming|paws-provider\/streaming|\.filePersistenceTypes|filePersistenceTypes\.|\.dream\.|dream\.|\.hunter\.|hunter\.|\.runSkillGenerator|runSkillGenerator\.|\.workerAgent|workerAgent\.|\.attributionTrailer|attributionTrailer\.|\.types\.|\.yoloClassifier|yoloClassifier\.|\.yolo-classifier-prompts|yolo-classifier-prompts\.)/

    build.onResolve({ filter: stubFilter }, (args) => {
      // Don't stub .md files — they're loaded as text by mdTextPlugin
      if (args.path.endsWith('.md')) return undefined
      return { path: args.path, namespace: 'ant-stub' }
    })

    build.onLoad({ filter: /.*/, namespace: 'ant-stub' }, () => {
      return { contents: 'module.exports = new Proxy({}, { get: () => () => ({}) })', loader: 'js' }
    })
  },
}

// ── Plugin: fix lru-cache v7 ESM named export mismatch ──
// lru-cache v7 CJS doesn't support named ESM imports. We provide a minimal
// inline implementation since the real lru-cache can't be bundled cleanly.
const lruCachePlugin: esbuild.Plugin = {
  name: 'lru-cache-compat',
  setup(build) {
    build.onResolve({ filter: /^lru-cache$/ }, () => {
      return { path: 'lru-cache', namespace: 'lru-stub' }
    })
    build.onLoad({ filter: /.*/, namespace: 'lru-stub' }, () => {
      return {
        contents: `
          // Minimal LRU cache implementation (compatible with lru-cache v7 API subset)
          class LRUCache {
            constructor(opts = {}) {
              this._max = opts.max || 100
              this._map = new Map()
            }
            get(k) {
              if (!this._map.has(k)) return undefined
              const v = this._map.get(k)
              this._map.delete(k)
              this._map.set(k, v)
              return v
            }
            set(k, v) {
              if (this._map.has(k)) this._map.delete(k)
              this._map.set(k, v)
              if (this._map.size > this._max) {
                const oldest = this._map.keys().next().value
                this._map.delete(oldest)
              }
              return this
            }
            has(k) { return this._map.has(k) }
            delete(k) { return this._map.delete(k) }
            get size() { return this._map.size }
            clear() { this._map.clear() }
          }
          module.exports = LRUCache
          module.exports.default = LRUCache
          module.exports.LRUCache = LRUCache
        `,
        loader: 'js' as const,
      }
    })
  },
}

// ── Plugin: load .md files as text strings ──
const mdTextPlugin: esbuild.Plugin = {
  name: 'md-as-text',
  setup(build) {
    build.onResolve({ filter: /\.md$/ }, (args) => {
      return { path: args.path, namespace: 'md-text' }
    })
    build.onLoad({ filter: /.*/, namespace: 'md-text' }, (args) => {
      const fs = require('fs') as typeof import('fs')
      const { readFileSync, existsSync } = fs
      if (existsSync(args.path)) {
        const text = readFileSync(args.path, 'utf-8')
        return { contents: `export default ${JSON.stringify(text)}`, loader: 'js' as const }
      }
      return { contents: `export default ""`, loader: 'js' as const }
    })
  },
}

const buildOptions: esbuild.BuildOptions = {
  entryPoints: [resolve(ROOT, 'src/entrypoints/cli.tsx')],
  bundle: true,
  platform: 'node',
  target: ['node20', 'es2022'],
  format: 'esm',
  outdir: resolve(ROOT, 'dist'),
  outExtension: { '.js': '.mjs' },

  // Single-file output — no code splitting for CLI tools
  splitting: false,

  plugins: [srcResolverPlugin, stubRequirePlugin, lruCachePlugin, mdTextPlugin],

  // Use tsconfig for baseUrl / paths resolution (complements plugin above)
  tsconfig: resolve(ROOT, 'tsconfig.json'),

  // Alias bun:bundle to our runtime shim
  alias: {
    'bun:bundle': resolve(ROOT, 'src/shims/bun-bundle.ts'),
  },

  // Don't bundle node built-ins or problematic native packages
  external: [
    // Node built-ins (with and without node: prefix)
    'fs', 'path', 'os', 'crypto', 'child_process', 'http', 'https',
    'net', 'tls', 'url', 'util', 'stream', 'events', 'buffer',
    'querystring', 'readline', 'zlib', 'assert', 'tty', 'worker_threads',
    'perf_hooks', 'async_hooks', 'dns', 'dgram', 'cluster',
    'string_decoder', 'module', 'vm', 'constants', 'domain',
    'console', 'process', 'v8', 'inspector',
    'node:*',
    // Node built-ins required via dynamic require in CJS packages
    'node:perf_hooks', 'node:events', 'node:child_process', 'node:stream',
    'node:util', 'node:fs', 'node:path', 'node:buffer', 'node:stream/promises',
    'node:diagnostics_channel',
    'node:tty', 'tty', 'util', 'diagnostics_channel',
    // Native addons that can't be bundled
    'fsevents',
    'sharp',
    'image-processor-napi',
    'color-diff-napi',
    'audio-capture-napi',
    'modifiers-napi',
    'node-pty',
    // Anthropic-internal packages (not published externally / gated behind USER_TYPE === 'ant')
    '@anthropic-ai/sandbox-runtime',
    '@anthropic-ai/claude-agent-sdk',
    '@anthropic-ai/bedrock-sdk',
    '@anthropic-ai/foundry-sdk',
    '@anthropic-ai/vertex-sdk',
    '@anthropic-ai/mcpb',
    // Anthropic-internal (@ant/) packages
    '@ant/*',
    // Cloud provider SDKs (gated behind runtime checks)
    '@aws-sdk/client-bedrock',
    '@aws-sdk/client-bedrock-runtime',
    '@aws-sdk/client-sts',
    '@aws-sdk/credential-provider-node',
    '@azure/identity',
    '@smithy/core',
    '@smithy/node-http-handler',
    // Undici — bundled CJS causes dynamic require errors; use native fetch
    'undici',
    'commander', // CJS requires node:events dynamically in ESM build
    '@commander-js/extra-typings',
    'execa', 'cross-spawn', 'get-stream', 'human-signals', // CJS with dynamic requires
    'axios', 'form-data', 'combined-stream', 'follow-redirects', // CJS axios chain
    'debug', 'https-proxy-agent', 'proxy-agent', // CJS debug chain
    'tree-kill', 'chalk', 'figures', 'log-symbols', 'cli-spinners', // CJS terminal
    'supports-hyperlinks', 'has-flag', 'wrap-ansi', 'code-excerpt',
    'highlight.js', 'marked', 'proper-lockfile', 'ignore', 'fuse.js',
    'yaml', 'ws', 'stack-utils', 'strip-ansi', 'onetime', 'cli-cursor',
    'ora', 'qrcode', 'type-fest', 'is-interactive', 'is-unicode-supported',
    'get-east-asian-width', 'is-plain-obj', 'emoji-regex', 'ansi-regex',
    // Packages with ESM compatibility issues — require at runtime from node_modules
    // lru-cache: ESM wrapper (index.mjs) doesn't export named LRUCache; stub it
    'lru-cache',
    // OpenTelemetry exporters (optional)
    '@opentelemetry/exporter-logs-otlp-grpc',
    '@opentelemetry/exporter-logs-otlp-http',
    '@opentelemetry/exporter-logs-otlp-proto',
    '@opentelemetry/exporter-metrics-otlp-grpc',
    '@opentelemetry/exporter-metrics-otlp-http',
    '@opentelemetry/exporter-metrics-otlp-proto',
    '@opentelemetry/exporter-prometheus',
    '@opentelemetry/exporter-trace-otlp-grpc',
    '@opentelemetry/exporter-trace-otlp-http',
    '@opentelemetry/exporter-trace-otlp-proto',
    // Optional deps (dynamic import / not core)
    'vscode-jsonrpc/node.js',
  ],

  jsx: 'automatic',

  // Source maps for production debugging (external .map files)
  sourcemap: noSourcemap ? false : 'external',

  // Minification for production
  minify,

  // Tree shaking (on by default, explicit for clarity)
  treeShaking: true,

  // Define replacements — inline constants at build time
  // MACRO.* — originally inlined by Bun's bundler at compile time
  // process.env.USER_TYPE — eliminates 'ant' (Anthropic-internal) code branches
  define: {
    'MACRO.VERSION': JSON.stringify(version),
    'MACRO.PACKAGE_URL': JSON.stringify('@anthropic-ai/claude-code'),
    'MACRO.ISSUES_EXPLAINER': JSON.stringify(
      'report issues at https://github.com/anthropics/claude-code/issues'
    ),
    'process.env.USER_TYPE': '"external"',
    'process.env.NODE_ENV': minify ? '"production"' : '"development"',
  },

  // Banner: shebang for direct CLI execution
  banner: {
    js: '#!/usr/bin/env node\n',
  },

  // Handle the .js → .ts resolution that the codebase uses
  resolveExtensions: ['.tsx', '.ts', '.jsx', '.js', '.json'],

  logLevel: 'info',

  // Metafile for bundle analysis
  metafile: true,
}

async function main() {
  if (watch) {
    const ctx = await esbuild.context(buildOptions)
    await ctx.watch()
    console.log('Watching for changes...')
  } else {
    const startTime = Date.now()
    const result = await esbuild.build(buildOptions)

    if (result.errors.length > 0) {
      console.error('Build failed')
      process.exit(1)
    }

    // Make the output executable
    const outPath = resolve(ROOT, 'dist/cli.mjs')
    try {
      chmodSync(outPath, 0o755)
    } catch {
      // chmod may fail on some platforms, non-fatal
    }

    const elapsed = Date.now() - startTime

    // Print bundle size info
    if (result.metafile) {
      const text = await esbuild.analyzeMetafile(result.metafile, { verbose: false })
      const outFiles = Object.entries(result.metafile.outputs)
      for (const [file, info] of outFiles) {
        if (file.endsWith('.mjs')) {
          const sizeMB = ((info as { bytes: number }).bytes / 1024 / 1024).toFixed(2)
          console.log(`\n  ${file}: ${sizeMB} MB`)
        }
      }
      console.log(`\nBuild complete in ${elapsed}ms → dist/`)

      // Write metafile for further analysis
      writeFileSync(
        resolve(ROOT, 'dist/meta.json'),
        JSON.stringify(result.metafile),
      )
      console.log('  Metafile written to dist/meta.json')
    }
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
