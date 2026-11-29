// A group of three over the real internet (#309, #311, #313): Rook befriends Mika and Sam, makes
// Book Club with both, and each takes the welcome from the official Lighthouses. They chat in the
// group's rooms over the public relays, in panels under each one's name and colour, with a line
// for each who joined, and see each other typing. Sam closes Pigeon; Rook and Mika write, and
// their group letters wait for him at his Lighthouses until he opens it again, while Rook's mark
// says who has his. Then Rook removes Sam, and Mika sees him go, by a line in the chat too.
import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from '@playwright/test'

const messengerOf = (page: Page) => page.getByRole('dialog', { name: 'Pigeon', exact: true })

/**
 * A browser whose Pigeon never sleeps behind its screen saver: a page left alone for five minutes
 * while the public relays are slow would otherwise hide every window.
 */
async function awakeContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext()
  await context.addInitScript({
    content: "setInterval(() => document.dispatchEvent(new Event('pointermove')), 60000)",
  })
  return context
}

async function openMessenger(page: Page) {
  await page.getByRole('button', { name: 'Pigeon Messenger' }).first().dblclick()
  return messengerOf(page)
}

async function chooseName(scope: Locator, name: string) {
  await scope.getByRole('textbox', { name: 'Your name:' }).fill(name)
  await scope.getByRole('button', { name: 'OK' }).click()
}

/**
 * Someone opens Rook's invite link in a browser of their own, and Rook adds them. Rook's chat
 * with them, which opens over Add a Friend, is closed again.
 */
async function befriend(
  rook: Page,
  context: BrowserContext,
  link: string,
  name: string,
  addFriend: Locator,
) {
  const page = await context.newPage()
  await page.goto(link.slice(link.indexOf('/#') + 1))
  const add = page.getByRole('dialog', { name: 'Add a Friend' })
  await chooseName(add, name)
  await add.getByRole('button', { name: 'Ask to be friends' }).click()
  await addFriend.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Rook - Conversation' })).toContainText(
    'became friends',
  )
  const chat = rook.getByRole('dialog', { name: `${name} - Conversation` })
  await expect(chat).toContainText('became friends')
  await chat.getByRole('button', { name: 'Close' }).click()
  return page
}

/** Looks for mail until the group shows in the buddy list, and opens its window. */
async function takeWelcome(page: Page) {
  const list = await openMessenger(page)
  const row = list.getByRole('button', { name: /Book Club/ })
  await expect(async () => {
    const check = list.getByRole('button', { name: 'Check Now' })
    if (await check.isEnabled()) await check.click()
    await expect(row).toBeVisible({ timeout: 10_000 })
  }).toPass({ timeout: 150_000 })
  await row.dblclick()
  return page.getByRole('dialog', { name: 'Book Club - Group' })
}

/** A group window's chat: its panels, and the lines between them. */
const chatOf = (group: Locator) => group.getByRole('region', { name: 'Chat in Book Club' })

const draftOf = (group: Locator) => group.getByRole('textbox', { name: 'Message to Book Club' })

/** The member colour a sender's name is drawn in over their run: "color: var(--pg-member-3)". */
const nameColour = (chat: Locator, name: string) =>
  chat
    .locator('p', { hasText: new RegExp(`^${name} says:$`) })
    .first()
    .getAttribute('style')

/** Clicks Check Now in each Messenger that can, so mail moves without waiting for its schedule. */
async function checkAll(...pages: Page[]) {
  for (const page of pages) {
    const check = messengerOf(page).getByRole('button', { name: 'Check Now' })
    if ((await check.count()) > 0 && (await check.isEnabled())) await check.click()
  }
}

test('three people make a group, write while one is away, and remove one', async ({ browser }) => {
  test.setTimeout(720_000)
  const rookContext = await awakeContext(browser)
  const rook = await rookContext.newPage()
  await rook.goto('/')
  const rookMessenger = await openMessenger(rook)
  await chooseName(rookMessenger, 'Rook')
  await rook
    .getByRole('dialog', { name: 'Make a Recovery Key' })
    .getByRole('button', { name: 'Later' })
    .click()
  await rookMessenger.getByRole('button', { name: 'Add a Friend' }).click()
  const addFriend = rook.getByRole('dialog', { name: 'Add a Friend' })
  await addFriend.getByRole('tab', { name: 'Quick code' }).click()
  const linkOf = async () =>
    (await addFriend.locator('[data-invite-link]').getAttribute('data-invite-link')) ?? ''

  const first = await linkOf()
  const mika = await befriend(rook, await awakeContext(browser), first, 'Mika', addFriend)
  // Used, the code changes by itself: the next friend gets the new one.
  await expect.poll(linkOf).not.toBe(first)
  const samContext = await awakeContext(browser)
  const sam = await befriend(rook, samContext, await linkOf(), 'Sam', addFriend)
  await expect(rookMessenger.getByRole('button', { name: /Sam/ })).toBeVisible()
  // Long enough for each to hear the other's sealing key and Lighthouses.
  await rook.waitForTimeout(6000)

  // New Group, from the device that made Rook's list.
  await rookMessenger.getByRole('button', { name: 'New Group' }).click()
  const newGroup = rook.getByRole('dialog', { name: 'New Group' })
  await newGroup.getByRole('textbox', { name: 'Group name:' }).fill('Book Club')
  // The era's check box draws over its input: its label is what takes the click.
  for (const friend of ['Mika', 'Sam']) {
    await newGroup.getByText(friend, { exact: true }).click()
    await expect(newGroup.getByRole('checkbox', { name: friend })).toBeChecked()
  }
  await newGroup.getByRole('button', { name: 'Create' }).click()
  const rookGroup = rook.getByRole('dialog', { name: 'Book Club - Group' })
  // Who's in it is in a drawer the toolbar's Members opens, closed while the chat fills the window.
  const rookMembers = rookGroup.getByRole('list', { name: 'Members' })
  await expect(rookMembers).toHaveCount(0)
  await rookGroup.getByRole('button', { name: 'Members', exact: true }).click()
  await expect(rookMembers.getByRole('listitem')).toHaveCount(3)

  // Added, not asked: each takes the welcome by mail, and is told who added them.
  const mikaGroup = await takeWelcome(mika)
  await expect(mikaGroup).toContainText('Rook added you to Book Club.')
  await mikaGroup.getByRole('button', { name: 'OK' }).click()
  const samGroup = await takeWelcome(sam)
  await expect(samGroup).toContainText('Rook added you to Book Club.')
  await mikaGroup.getByRole('button', { name: 'Members', exact: true }).click()
  const mikaMembers = mikaGroup.getByRole('list', { name: 'Members' })
  await expect(mikaMembers.getByRole('listitem')).toHaveCount(3)
  // Leaving is in Actions, behind a window that asks first, never beside Send.
  await expect(mikaGroup.getByRole('button', { name: /leave|close group/i })).toHaveCount(0)

  // Who joined, as lines in the chat, from the group's chain.
  const mikaChat = chatOf(mikaGroup)
  await expect(mikaChat).toContainText('Rook added you.')
  await expect(mikaChat).toContainText('Rook added Sam.')
  await expect(chatOf(rookGroup)).toContainText('You added Mika.')

  // The group's rooms: a message from Rook reaches both.
  await expect(async () => {
    await draftOf(rookGroup).fill('Chapter one by Friday')
    await rookGroup.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(mikaChat).toContainText('Chapter one by Friday', { timeout: 20_000 })
  }).toPass({ timeout: 120_000 })
  // Under Rook's name, in a colour of his own.
  await expect(mikaChat.locator('p', { hasText: /^Rook says:$/ }).first()).toBeVisible()

  // Mika starts writing, and Rook sees it live; her draft emptied, it's gone.
  await expect(async () => {
    await draftOf(mikaGroup).fill(`I'll bring ${Date.now()}`)
    await expect(chatOf(rookGroup)).toContainText('Mika is typing...', { timeout: 5_000 })
  }).toPass({ timeout: 60_000 })
  await draftOf(mikaGroup).fill('')
  await expect(chatOf(rookGroup)).not.toContainText('Mika is typing...', { timeout: 20_000 })

  // Long enough for everyone's keys and Lighthouses to reach each other by `mail:space`.
  await expect(chatOf(samGroup)).toContainText('Chapter one by Friday', { timeout: 120_000 })
  await checkAll(rook, mika, sam)
  await rook.waitForTimeout(10_000)
  await checkAll(rook, mika, sam)
  await rook.waitForTimeout(10_000)

  // Sam closes Pigeon. Rook and Mika write in the group; what they write waits for Sam by letter.
  await sam.close()
  const write = async (group: Locator, text: string) => {
    await draftOf(group).fill(text)
    await group.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(chatOf(group)).toContainText(text)
  }
  await write(rookGroup, "Who's bringing snacks?")
  await write(mikaGroup, 'I will, Sam missed the last one')
  await expect(chatOf(rookGroup)).toContainText('I will, Sam missed the last one', {
    timeout: 60_000,
  })
  // Rook's message has one mark: it says where it went, in a letter for Sam once Sam's
  // connection is gone, and opens the list of where it stands with each of them.
  const mark = chatOf(rookGroup)
    .getByRole('button', { name: /: who has it$/ })
    .last()
  await expect(mark).toHaveAttribute('title', /Mailed to Sam\./, { timeout: 120_000 })
  await mark.click()
  await expect(chatOf(rookGroup).getByRole('list', { name: 'Who has it' }).last()).toContainText(
    'Sam mailed, not received yet',
  )

  // Sam opens Pigeon again and finds both in the group's chat, though nobody wrote them to him live.
  const samBack = await samContext.newPage()
  await samBack.goto('/')
  const samList = await openMessenger(samBack)
  const samRow = samList.getByRole('button', { name: /Book Club/ })
  await expect(samRow).toBeVisible({ timeout: 60_000 })
  await samRow.dblclick()
  const samAgain = samBack.getByRole('dialog', { name: 'Book Club - Group' })
  const samChat = chatOf(samAgain)
  await expect(async () => {
    await checkAll(samBack, mika, rook)
    await expect(samChat).toContainText("Who's bringing snacks?", { timeout: 10_000 })
    await expect(samChat).toContainText('I will, Sam missed the last one', { timeout: 10_000 })
  }).toPass({ timeout: 240_000 })
  // Each under their own name and colour, Sam's own Pigeon working the colours out alike.
  const [rookColour, mikaColour] = [
    await nameColour(samChat, 'Rook'),
    await nameColour(samChat, 'Mika'),
  ]
  expect(rookColour).toMatch(/--pg-member-\d/)
  expect(mikaColour).toMatch(/--pg-member-\d/)
  expect(rookColour).not.toBe(mikaColour)
  expect(rookColour).toBe(await nameColour(mikaChat, 'Rook'))

  // Rook removes Sam: gone from the list on Rook's side at once, and on Mika's soon after.
  await rookMembers
    .getByRole('listitem')
    .filter({ hasText: 'Sam' })
    .getByRole('button', { name: 'Remove' })
    .click()
  await expect(rookMembers.getByRole('listitem')).toHaveCount(2)
  await expect(async () => {
    const check = messengerOf(mika).getByRole('button', { name: 'Check Now' })
    if (await check.isEnabled()) await check.click()
    await expect(mikaMembers.getByRole('listitem')).toHaveCount(2, { timeout: 10_000 })
  }).toPass({ timeout: 150_000 })
  await expect(mikaMembers).not.toContainText('Sam')
  // The chat keeps the line: who removed whom.
  await expect(mikaChat).toContainText('Rook removed Sam.')
  await expect(chatOf(rookGroup)).toContainText('You removed Sam.')
})
