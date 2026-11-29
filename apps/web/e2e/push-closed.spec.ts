// Push while Pigeon is closed (ADR-0068), end to end through a real push service: Mika turns push
// on, closes Pigeon, and Rook writes. Rook's put carries a bell to a Lighthouse on this computer,
// which relays it through Google's or Mozilla's push service to Mika's browser, whose service
// worker shows a letter from Rook. Opening Pigeon then shows the message.
//
// The friend flow needs two browsers to meet over WebRTC, which headless Firefox doesn't here, so
// it runs in Chromium. The second needs no friend: a put whose bell isn't a bell, under a tag Mika
// registered, reaches her worker through Mozilla's push service, which counts it as junk.
//
// It needs a browser with a real push service, so it runs only when asked:
//   PIGEON_PUSH_E2E=chromium PIGEON_PUSH_CHROMIUM=/usr/bin/chromium pnpm exec playwright test push-closed
//   PIGEON_PUSH_E2E=firefox pnpm exec playwright test push-closed
// (Playwright's own Chromium has no push service; a distribution's Chromium uses Google's.)
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base32Encode, base64Encode, LIGHTHOUSE_PROTOCOL } from '@pigeon/core'
import { type BrowserContext, chromium, expect, firefox, type Page, test } from '@playwright/test'

const browserName = process.env['PIGEON_PUSH_E2E']
const LIGHTHOUSE_PORT = 18_900 + Math.floor(Math.random() * 90)

const messengerOf = (page: Page) => page.getByRole('dialog', { name: 'Pigeon', exact: true })

async function openMessenger(page: Page) {
  await page.getByRole('button', { name: 'Pigeon Messenger' }).first().dblclick()
  return messengerOf(page)
}

async function openNetwork(page: Page, tab: 'Lighthouses' | 'Connection') {
  await page.getByRole('button', { name: 'Network' }).first().dblclick()
  const network = page.getByRole('dialog', { name: 'Network' })
  await network.getByRole('tab', { name: tab }).click()
  return network
}

async function addLighthouse(page: Page, address: string) {
  const network = await openNetwork(page, 'Lighthouses')
  await network.getByRole('textbox', { name: 'Address:' }).fill(address)
  await network.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(network.getByRole('list', { name: 'Your Lighthouses' })).toContainText('Push Test')
  await network.getByRole('button', { name: 'OK' }).click()
}

/** A Lighthouse on this computer with push on, its address once it says it. */
async function startLighthouse(dir: string): Promise<{ process: ChildProcess; address: string }> {
  const config = join(dir, 'lighthouse.json')
  writeFileSync(
    config,
    JSON.stringify({
      name: 'Push Test',
      host: '127.0.0.1',
      port: LIGHTHOUSE_PORT,
      url: `ws://localhost:${LIGHTHOUSE_PORT}/`,
    }),
  )
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', 'src/main.ts', '--config', config],
    { cwd: new URL('../../lighthouse/', import.meta.url).pathname },
  )
  const address = await new Promise<string>((resolve, reject) => {
    let out = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      const found = /pigeon:\/\/lighthouse\/\S+/.exec(out)
      if (found !== null) resolve(found[0])
    })
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk))
    child.on('exit', (code) => reject(new Error(`the Lighthouse exited (${code}): ${out}`)))
  })
  return { process: child, address }
}

/** Turns push on in Mika's Pigeon, and waits for a look to register it. */
async function turnPushOn(mika: Page) {
  const network = await openNetwork(mika, 'Connection')
  await network.getByText('Notify me while Pigeon is closed').click()
  await mika
    .getByRole('dialog', { name: 'Notify While Closed' })
    .getByRole('button', { name: 'Turn On' })
    .click()
  await expect(network).toContainText(/Turning on|On, at/, { timeout: 60_000 })
  // The next look registers it, and starting Pigeon again looks at once.
  await mika.reload()
  const again = await openNetwork(mika, 'Connection')
  await expect(again).toContainText('On, at', { timeout: 90_000 })
  await again.getByRole('button', { name: 'OK' }).click()
}

/** Mika's browser: a profile kept on disk, as a push subscription needs, with a push service. */
async function pushBrowser(dir: string, baseURL: string): Promise<BrowserContext> {
  const viewport = { width: 1280, height: 900 }
  if (browserName === 'firefox')
    return firefox.launchPersistentContext(join(dir, 'firefox'), {
      headless: true,
      baseURL,
      viewport,
      firefoxUserPrefs: {
        'dom.push.enabled': true,
        'dom.push.connection.enabled': true,
        'dom.push.serverURL': 'wss://push.services.mozilla.com/',
        'permissions.default.desktop-notification': 1,
      },
    })
  return chromium.launchPersistentContext(join(dir, 'chromium'), {
    executablePath: process.env['PIGEON_PUSH_CHROMIUM'] ?? '/usr/bin/chromium',
    headless: true,
    args: ['--headless=new'],
    baseURL,
    viewport,
    permissions: ['notifications'],
  })
}

/**
 * What Pigeon's worker did, read in a page of the site: the notifications the browser still
 * holds, and what the worker wrote down (the bells it showed, by signing device, and the junk it
 * counted). Run as text in the page: this project has no DOM types.
 */
const READ_WORKER = `(async () => {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('pigeon')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const get = (key) => new Promise((resolve) => {
    const request = database.transaction('kv').objectStore('kv').get(key)
    request.onsuccess = () => resolve(request.result)
  })
  const registration = await navigator.serviceWorker.getRegistration('/')
  const notifications = (await registration?.getNotifications()) ?? []
  return {
    titles: notifications.map((notification) => notification.title),
    shown: (await get('pushShown')) ?? {},
    junk: (await get('pushJunk')) ?? [],
    table: (await get('pushTable')) ?? { spaces: [] },
  }
})()`

interface WorkerRecord {
  readonly titles: string[]
  readonly shown: Record<string, number>
  readonly junk: number[]
  readonly table: { readonly spaces: { readonly name: string; readonly devices: string[] }[] }
}

/**
 * What Pigeon's worker showed: the notifications the browser holds, and the names of whoever
 * signed the bells it wrote down as shown. A headless Chromium shows a notification nowhere and
 * keeps none, so there only the worker's own record says.
 */
async function worker(context: BrowserContext) {
  const page = await context.newPage()
  try {
    // A plain file of the site, so Pigeon itself doesn't start and close any notification.
    await page.goto('/robots.txt')
    const record = (await page.evaluate(READ_WORKER)) as WorkerRecord
    const names = Object.keys(record.shown).map(
      (key) =>
        record.table.spaces.find((space) =>
          space.devices.includes((JSON.parse(key) as string[])[0] ?? ''),
        )?.name,
    )
    return { ...record, names }
  } finally {
    await page.close()
  }
}

test.skip(browserName === undefined, 'needs a browser with a real push service: see the top')

test('a closed Pigeon shows that a friend wrote, and opening it shows the message', async ({
  browser,
  baseURL,
}) => {
  test.skip(browserName === 'firefox', 'headless Firefox doesn’t meet another browser over WebRTC')
  test.setTimeout(420_000)
  const dir = mkdtempSync(join(tmpdir(), 'pigeon-push-'))
  const lighthouse = await startLighthouse(dir)
  const mikaContext = await pushBrowser(dir, baseURL ?? '')
  try {
    // Rook and Mika become friends, as in letters.spec.ts.
    const rookContext = await browser.newContext()
    const rook = await rookContext.newPage()
    await rook.goto('/')
    const rookMessenger = await openMessenger(rook)
    await rookMessenger.getByRole('textbox', { name: 'Your name:' }).fill('Rook')
    await rookMessenger.getByRole('button', { name: 'OK' }).click()
    await rook
      .getByRole('dialog', { name: 'Make a Recovery Key' })
      .getByRole('button', { name: 'Later' })
      .click()
    await rookMessenger.getByRole('button', { name: 'Add a Friend' }).click()
    const addFriend = rook.getByRole('dialog', { name: 'Add a Friend' })
    await addFriend.getByRole('tab', { name: 'Quick code' }).click()
    const invite =
      (await addFriend.locator('[data-invite-link]').getAttribute('data-invite-link')) ?? ''
    const mika = await mikaContext.newPage()
    await mika.goto(invite.slice(invite.indexOf('/#') + 1))
    const add = mika.getByRole('dialog', { name: 'Add a Friend' })
    await add.getByRole('textbox', { name: 'Your name:' }).fill('Mika')
    await add.getByRole('button', { name: 'OK' }).click()
    await add.getByRole('button', { name: 'Ask to be friends' }).click()
    await addFriend.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(mika.getByRole('dialog', { name: 'Rook - Conversation' })).toContainText(
      'became friends',
    )
    const chat = rook.getByRole('dialog', { name: 'Mika - Conversation' })
    await expect(chat).toBeVisible()

    // Both put the Lighthouse on this computer on their lists: Rook may leave Mika's mail at
    // one he chose himself.
    await addLighthouse(rook, lighthouse.address)
    await addLighthouse(mika, lighthouse.address)

    // Mika turns push on.
    await turnPushOn(mika)
    // Long enough for each to hear the other's sealing key and Lighthouses.
    await rook.waitForTimeout(8000)

    // Mika closes Pigeon; her browser stays open, as a phone's does. Rook writes.
    await mika.close()
    await chat.getByRole('textbox', { name: 'Message to Mika' }).fill('dinner at eight?')
    await chat.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(chat).toContainText('Mailed.', { timeout: 60_000 })

    // The push service brings the bell; the worker says who it's from, never what.
    try {
      await expect
        .poll(async () => (await worker(mikaContext)).names, {
          timeout: 180_000,
          intervals: [3000],
        })
        .toEqual(['Rook'])
    } catch (error) {
      // Whether the Lighthouse pushed: a subscription whose pushes fail counts them.
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(dir, 'lighthouse.sqlite'))
      const held = db.prepare('SELECT until, tag_count, failures FROM push_subscriptions').all()
      throw new Error(`no bell shown; the Lighthouse holds ${JSON.stringify(held)}`, {
        cause: error,
      })
    }
    // Where the browser keeps what it showed (not a headless Chromium), it's the name alone.
    const { titles } = await worker(mikaContext)
    if (titles.length > 0) expect(titles).toEqual(['You have a letter from Rook'])

    // Opening Pigeon shows the message.
    const back = await mikaContext.newPage()
    await back.goto('/')
    const mikaMessenger = await openMessenger(back)
    await expect(mikaMessenger.getByRole('button', { name: /Rook/ })).toContainText(
      'dinner at eight?',
      { timeout: 60_000 },
    )
    await rookContext.close()
  } finally {
    await mikaContext.close()
    lighthouse.process.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a bell put under a registered tag reaches the closed Pigeon’s worker', async ({
  baseURL,
}) => {
  // Google's push service takes this push (201) but doesn't bring it to a headless Chromium,
  // whose worker takes the same push handed to it through DevTools. The friend flow covers
  // Google's delivery.
  test.skip(browserName !== 'firefox', 'Google’s push service doesn’t deliver this one headless')
  test.setTimeout(300_000)
  const dir = mkdtempSync(join(tmpdir(), 'pigeon-push-'))
  const lighthouse = await startLighthouse(dir)
  const mikaContext = await pushBrowser(dir, baseURL ?? '')
  try {
    const mika = await mikaContext.newPage()
    await mika.goto('/')
    const messenger = await openMessenger(mika)
    await messenger.getByRole('textbox', { name: 'Your name:' }).fill('Mika')
    await messenger.getByRole('button', { name: 'OK' }).click()
    await mika
      .getByRole('dialog', { name: 'Make a Recovery Key' })
      .getByRole('button', { name: 'Later' })
      .click()
    await addLighthouse(mika, lighthouse.address)
    // An open invite link: requests through it ring, so its tags are registered.
    await messenger.getByRole('button', { name: 'Add a Friend' }).click()
    const addFriend = mika.getByRole('dialog', { name: 'Add a Friend' })
    await addFriend.getByRole('button', { name: 'Make link' }).click()
    await expect(addFriend.getByRole('list', { name: 'Your invite links' })).toBeVisible({
      timeout: 60_000,
    })
    await turnPushOn(mika)
    await mika.close()

    // A put under a tag whose print Mika registered, as anyone holding one of her tags could
    // make. Its bell is no bell: her worker shows plain text and counts it as junk.
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(dir, 'lighthouse.sqlite'))
    const [row] = db.prepare('SELECT print FROM push_tags LIMIT 1').all() as { print: string }[]
    expect(row).toBeDefined()
    // Straight over the socket, as any client may: a hello, then the put.
    const random = (length: number) => crypto.getRandomValues(new Uint8Array(length))
    const key = (bytes: Uint8Array) => base32Encode(bytes)
    const socket = new WebSocket(`ws://localhost:${LIGHTHOUSE_PORT}/`)
    const replies: { req?: number; reply?: { type?: string } }[] = []
    socket.addEventListener('message', (event) => replies.push(JSON.parse(String(event.data))))
    await new Promise((resolve) => socket.addEventListener('open', resolve))
    const send = async (req: number, request: Record<string, unknown>) => {
      socket.send(JSON.stringify({ req, request }))
      await expect.poll(() => replies.some((reply) => reply.req === req)).toBe(true)
      return replies.find((reply) => reply.req === req)?.reply
    }
    await send(1, { type: 'hello', protocol: LIGHTHOUSE_PROTOCOL, nonce: key(random(32)) })
    const stored = await send(2, {
      type: 'put',
      tag: `${row?.print ?? ''}${'a'.repeat(40)}`,
      blob: base64Encode(random(64)),
      expires: Date.now() + 24 * 60 * 60 * 1000,
      drops: [key(random(32))],
      bell: base64Encode(random(512)),
    })
    expect(stored?.type).toBe('stored')
    socket.close()
    const junk = async () => (await worker(mikaContext)).junk.length
    await expect.poll(junk, { timeout: 180_000, intervals: [3000] }).toBe(1)
  } finally {
    await mikaContext.close()
    lighthouse.process.kill()
    rmSync(dir, { recursive: true, force: true })
  }
})
