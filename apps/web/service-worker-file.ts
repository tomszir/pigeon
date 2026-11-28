// `sw.js`, Pigeon's service worker (src/sw/sw.ts, ADR-0068), bundled on its own into one classic
// script, since a service worker's scope is where its script is served from and not every
// browser runs a module worker. Written beside the bundle when building, and served from the dev
// and preview servers' root, built fresh on each request in development.
import { build, type Plugin } from 'vite'

const ENTRY = new URL('src/sw/sw.ts', import.meta.url).pathname

/** The worker as one script. */
export async function bundleServiceWorker(): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: 'warn',
    build: {
      write: false,
      target: 'es2023',
      emptyOutDir: false,
      lib: { entry: ENTRY, formats: ['iife'], name: 'pigeonWorker', fileName: () => 'sw.js' },
    },
  })
  const outputs = Array.isArray(result) ? result : [result]
  for (const output of outputs)
    if ('output' in output)
      for (const chunk of output.output) if (chunk.type === 'chunk') return chunk.code
  throw new Error('the service worker built to nothing')
}

export function serviceWorkerFile(): Plugin {
  return {
    name: 'pigeon-service-worker',
    apply: (_config, env) => !env.isPreview,
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: await bundleServiceWorker() })
    },
    configureServer(server) {
      server.middlewares.use('/sw.js', (_request, response, next) => {
        bundleServiceWorker().then(
          (code) => {
            response.setHeader('Content-Type', 'text/javascript')
            response.setHeader('Cache-Control', 'no-store')
            response.end(code)
          },
          (error: unknown) => next(error),
        )
      })
    },
  }
}
