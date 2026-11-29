// A group of three over the real internet (#309): Rook befriends Mika and Sam, makes Book Club
// with both, and each takes the welcome from the official Lighthouses. They chat in the group's
// rooms over the public relays, then Rook removes Sam, and Mika sees him go.
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

const messengerOf = (page: Page) => page.getByRole('dialog', { name: 'Pigeon', exact: true })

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

test('three people make a group and remove one', async ({ browser }) => {
  test.setTimeout(420_000)
  const rookContext = await browser.newContext()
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
  const mika = await befriend(rook, await browser.newContext(), first, 'Mika', addFriend)
  // Used, the code changes by itself: the next friend gets the new one.
  await expect.poll(linkOf).not.toBe(first)
  const sam = await befriend(rook, await browser.newContext(), await linkOf(), 'Sam', addFriend)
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
  const rookMembers = rookGroup.getByRole('list', { name: 'Members' })
  await expect(rookMembers.getByRole('listitem')).toHaveCount(3)

  // Added, not asked: each takes the welcome by mail, and is told who added them.
  const mikaGroup = await takeWelcome(mika)
  await expect(mikaGroup).toContainText('Rook added you to Book Club.')
  await mikaGroup.getByRole('button', { name: 'OK' }).click()
  const samGroup = await takeWelcome(sam)
  await expect(samGroup).toContainText('Rook added you to Book Club.')
  const mikaMembers = mikaGroup.getByRole('list', { name: 'Members' })
  await expect(mikaMembers.getByRole('listitem')).toHaveCount(3)

  // The group's rooms: a message from Rook reaches both.
  await expect(async () => {
    const draft = rookGroup.getByRole('textbox', { name: 'Message' })
    await draft.fill('Chapter one by Friday')
    await rookGroup.getByRole('button', { name: 'Send' }).click()
    await expect(mikaGroup.getByRole('list', { name: 'Chat' })).toContainText(
      'Chapter one by Friday',
      { timeout: 20_000 },
    )
  }).toPass({ timeout: 120_000 })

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
})
