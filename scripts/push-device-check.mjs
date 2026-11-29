// Manual push checks on real devices (ADR-0068, "Checks the build must make"), for #314's session:
// an iPhone Home Screen app, Android Chrome, and a desktop browser quit. Not a test: nothing runs it
// in `mise run check`.
//
//   node scripts/push-device-check.mjs serve [port]      the built site, with public/_headers
//   node scripts/push-device-check.mjs start <url> [port] a Node Lighthouse with push on
//   node scripts/push-device-check.mjs status            each registered device's push host
//   node scripts/push-device-check.mjs junk [n]          one junk push to registration n
//
// A session, with cloudflared quick tunnels (no account; each gives a public https:// URL):
//   1. mise run build
//   2. node scripts/push-device-check.mjs serve            (port 4173)
//      cloudflared tunnel --url http://localhost:4173      the site, at https://<a>.trycloudflare.com
//   3. cloudflared tunnel --url http://localhost:8787      the Lighthouse's URL, https://<b>...
//      node scripts/push-device-check.mjs start https://<b>.trycloudflare.com
//      It prints the Lighthouse's pigeon://lighthouse/... address.
//   4. On each device, open https://<a>.trycloudflare.com (on iPhone, Share > Add to Home Screen
//      and open it from there), add the address under Network > Lighthouses, and turn on push.
//   5. status: each device's endpoint host is listed (web.push.apple.com, fcm.googleapis.com or
//      *.google.com, updates.push.services.mozilla.com, *.notify.windows.com).
//   6. From another device, send a letter with the device's Pigeon closed: "You have a letter
//      from <name>". Tapping it opens that chat.
//   6b. Groups (#314): make a group on the other device (Toms) with the closed device's person in
//      it, and keep that device closed. Open it once, so it takes the group and registers its
//      tags (status shows the tag count grow), then close it. A group message from Toms shows
//      "New letter in <group>"; tapping it opens the group. Remove a member, so the
//      group's secret is replaced: open and close the device once more, and a message after
//      still shows named.
//   7. junk, five times within a day: five "Pigeon: new mail", then "Pigeon turned notifications
//      off". The browser has unsubscribed, so a sixth junk answers `gone`.
//
// State (the Lighthouse's config, key and SQLite) is kept in PIGEON_PUSH_CHECK_DIR, by default
// <tmp>/pigeon-push-device-check. Delete it to start over with a new Lighthouse.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createNodePushPlatform } from '../apps/lighthouse/src/platform/web-push.ts'
import { siteHeaders } from '../apps/web/site-headers.ts'

const ROOT = new URL('..', import.meta.url).pathname
const DIST = join(ROOT, 'apps/web/dist')
const STATE = process.env['PIGEON_PUSH_CHECK_DIR'] ?? join(tmpdir(), 'pigeon-push-device-check')
const CONFIG = join(STATE, 'lighthouse.json')
const DATABASE = join(STATE, 'lighthouse.sqlite')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
}

const fail = (message) => {
  console.error(message)
  process.exit(1)
}

/** apps/web/dist, every response with the `/*` headers, as Cloudflare serves it. */
function serve(port) {
  if (!existsSync(join(DIST, 'index.html'))) fail('No apps/web/dist: run `mise run build` first.')
  const headers = siteHeaders(readFileSync(join(ROOT, 'apps/web/public/_headers'), 'utf8'))
  if (!/worker-src 'self'/.test(headers['Content-Security-Policy'] ?? ''))
    fail("_headers' policy has no worker-src 'self': the service worker won't register.")
  createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname)
    let file = normalize(join(DIST, path))
    if (!file.startsWith(DIST)) {
      response.writeHead(403).end()
      return
    }
    if (!existsSync(file) || statSync(file).isDirectory())
      file = extname(path) === '' ? join(DIST, 'index.html') : ''
    if (file === '') {
      response.writeHead(404, headers).end()
      return
    }
    response.writeHead(200, {
      ...headers,
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': path === '/sw.js' ? 'no-store' : 'no-cache',
    })
    response.end(readFileSync(file))
  }).listen(port, () => console.log(`apps/web/dist on http://localhost:${port}`))
}

/** A Lighthouse with the default push services, reached through the tunnel at `url`. */
function start(url, port) {
  if (url === undefined) fail('start needs the tunnel URL: start https://<b>.trycloudflare.com')
  const wss = url.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
  if (!/^wss?:\/\//.test(wss)) fail(`Not a wss:// or https:// URL: ${url}`)
  mkdirSync(STATE, { recursive: true })
  // No pushServices field: the defaults (ADR-0068), so push is on.
  const config = {
    name: 'Push check',
    url: wss.endsWith('/') ? wss : `${wss}/`,
    host: '127.0.0.1',
    port,
    // Only reachable through the tunnel, which sets X-Forwarded-For.
    trustForwardedFor: true,
  }
  writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`Config in ${CONFIG}. Add the pigeon://lighthouse/... address below on each device.`)
  const child = spawn(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      join(ROOT, 'apps/lighthouse/src/main.ts'),
      '--config',
      CONFIG,
    ],
    { stdio: 'inherit' },
  )
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
  child.on('exit', (code) => process.exit(code ?? 0))
}

/** The live registrations, read from the Lighthouse's SQLite (fine while it runs). */
function registrations() {
  if (!existsSync(DATABASE)) fail(`No Lighthouse store at ${DATABASE}: run start first.`)
  const db = new DatabaseSync(DATABASE, { readOnly: true })
  try {
    return db
      .prepare(
        'SELECT endpoint, p256dh, auth, key, tokens, until, tag_count, failures FROM push_subscriptions WHERE until > ? ORDER BY until',
      )
      .all(Date.now())
  } finally {
    db.close()
  }
}

function status() {
  const rows = registrations()
  if (rows.length === 0) console.log('No device is registered.')
  rows.forEach((row, index) => {
    const days = ((Number(row.until) - Date.now()) / 86_400_000).toFixed(1)
    console.log(
      `${index + 1}. ${new URL(String(row.endpoint)).host}  failed pushes: ${row.failures}  tags: ${row.tag_count}  ends in ${days} days`,
    )
  })
}

/**
 * One push that opens as nothing (random bytes, not a bell) to registration `n`, signed with its
 * next VAPID token, as a hostile Lighthouse could send. The device counts it as junk.
 */
async function junk(n) {
  const row = registrations()[n - 1]
  if (row === undefined) fail(`No registration ${n}: see status.`)
  const token = JSON.parse(String(row.tokens)).find((held) => held.exp * 1000 > Date.now())
  if (token === undefined) fail('Its tokens have all ended.')
  const outcome = await createNodePushPlatform().send({
    endpoint: String(row.endpoint),
    p256dh: new Uint8Array(Buffer.from(String(row.p256dh), 'base64url')),
    auth: new Uint8Array(Buffer.from(String(row.auth), 'base64url')),
    key: String(row.key),
    token: token.token,
    bell: new Uint8Array(randomBytes(512)),
  })
  console.log(`Junk push to ${new URL(String(row.endpoint)).host}: ${outcome}`)
}

const [command, first, second] = process.argv.slice(2)
const number = (value, fallback) => (value === undefined ? fallback : Number.parseInt(value, 10))
if (command === 'serve') serve(number(first, 4173))
else if (command === 'start') start(first, number(second, 8787))
else if (command === 'status') status()
else if (command === 'junk') await junk(number(first, 1))
else fail(`Usage: node ${resolve(process.argv[1] ?? '')} serve | start <url> | status | junk [n]`)
