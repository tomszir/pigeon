// A group's changes as its chat's lines draw them (#313): only what counts draws a line, the
// chain in its own order, and a member leaves once their last live incarnation ends.
import {
  appendDeviceEntry,
  appendSpaceEntry,
  base32Encode,
  type DeviceLog,
  emptyDeviceLog,
  mergeSpace,
  openSpace,
  type PeerId,
  type Signer,
  type Space,
  type SpaceLogs,
  type SpaceTomb,
  signSpaceTomb,
  spaceView,
  utf8Encode,
} from '@pigeon/core'
import { fakeCrypto, fakeSigner } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { type GroupEvent, groupEvents } from './group-events.ts'

const crypto = fakeCrypto
const rook = fakeSigner('rook')
const phone = fakeSigner('rook phone')
const ann = fakeSigner('ann')
const NAMES: Record<PeerId, string> = { [rook.id]: 'Rook', [ann.id]: 'Ann' }

const bytes16 = async (label: string) =>
  base32Encode((await crypto.sha256(utf8Encode(label))).subarray(0, 16))

async function withPhone(): Promise<DeviceLog> {
  const added = await appendDeviceEntry(
    crypto,
    emptyDeviceLog(rook.id),
    rook,
    { kind: 'add', device: phone.id, name: 'Phone' },
    1,
  )
  if (!added.ok) throw new Error(added.error)
  return added.log
}

async function made() {
  const logs = new Map<PeerId, DeviceLog>([
    [rook.id, await withPhone()],
    [ann.id, emptyDeviceLog(ann.id)],
  ])
  const opened = await openSpace(
    crypto,
    logs.get(rook.id) as DeviceLog,
    rook,
    {
      nonce: await bytes16('nonce'),
      name: 'Book Club',
      secret: await crypto.sha256(utf8Encode('secret')),
    },
    10,
  )
  if (!opened.ok) throw new Error(opened.error)
  return { logs, space: opened.value.space }
}

/** Ann added under a new incarnation at `at`: the space, and the incarnation. */
async function addAnn(space: Space, logs: SpaceLogs, label: string, at: number) {
  const inc = await bytes16(`inc ${label}`)
  const added = await appendSpaceEntry(
    crypto,
    space,
    logs,
    rook,
    { kind: 'add', member: ann.id, inc, name: 'Ann' },
    at,
  )
  if (!added.ok) throw new Error(added.error)
  return { space: added.value.space, inc }
}

async function tomb(signer: Signer, space: Space, by: PeerId, inc: string, at: number) {
  const signed = await signSpaceTomb(signer, space, { member: ann.id, inc, by, upto: {} }, at)
  if (signed === undefined) throw new Error('no tomb')
  return signed
}

async function linesOf(space: Space, logs: SpaceLogs, tombs: readonly SpaceTomb[] = []) {
  const held = await mergeSpace(crypto, space, { tombs }, logs)
  const view = await spaceView(crypto, held, logs)
  return {
    view,
    lines: groupEvents(view, (id) => NAMES[id] ?? 'Someone').map((event: GroupEvent) =>
      'member' in event ? `${event.kind} ${NAMES[event.member]} by ${NAMES[event.by]}` : event.kind,
    ),
  }
}

describe("a group's changes as lines", () => {
  it('draws who was added and who left, from the counting chain and tombs', async () => {
    const { logs, space } = await made()
    const added = await addAnn(space, logs, 'one', 20)
    const { lines } = await linesOf(added.space, logs, [
      await tomb(ann, added.space, ann.id, added.inc, 30),
    ])
    expect(lines).toEqual(['open', 'add Ann by Rook', 'leave Ann by Ann'])
  })

  it('draws nothing for a tomb of an incarnation no add made', async () => {
    const { logs, space } = await made()
    const added = await addAnn(space, logs, 'one', 20)
    const madeUp = await bytes16('made up')
    const { view, lines } = await linesOf(added.space, logs, [
      await tomb(ann, added.space, ann.id, madeUp, 30),
    ])
    // It counts, but ends nothing Ann is in by.
    expect(view.tombs).toHaveLength(1)
    expect(view.members.has(ann.id)).toBe(true)
    expect(lines).toEqual(['open', 'add Ann by Rook'])
  })

  it("never draws a removed device's late tomb, even one dated before the real leave", async () => {
    const { logs, space } = await made()
    const added = await addAnn(space, logs, 'one', 20)
    const removed = await appendDeviceEntry(
      crypto,
      logs.get(rook.id) as DeviceLog,
      rook,
      { kind: 'remove', device: phone.id },
      30,
    )
    if (!removed.ok) throw new Error(removed.error)
    const after = new Map([...logs, [rook.id, removed.log]])
    // Stamped after its removal: it counts for nothing, earlier than Ann's own leave or not.
    const late = await tomb(phone, added.space, rook.id, added.inc, 35)
    const leave = await tomb(ann, added.space, ann.id, added.inc, 40)
    const { lines } = await linesOf(added.space, after, [late, leave])
    expect(lines).toEqual(['open', 'add Ann by Rook', 'leave Ann by Ann'])
  })

  it('draws no removal while another live incarnation keeps the member in', async () => {
    const { logs, space } = await made()
    const first = await addAnn(space, logs, 'one', 20)
    const second = await addAnn(first.space, logs, 'two', 21)
    const one = await tomb(rook, second.space, rook.id, first.inc, 22)
    const still = await linesOf(second.space, logs, [one])
    expect(still.view.members.has(ann.id)).toBe(true)
    expect(still.lines).toEqual(['open', 'add Ann by Rook', 'add Ann by Rook'])
    // Once the last one ends, one line.
    const two = await tomb(rook, second.space, rook.id, second.inc, 23)
    const out = await linesOf(second.space, logs, [one, two])
    expect(out.view.members.has(ann.id)).toBe(false)
    expect(out.lines).toEqual(['open', 'add Ann by Rook', 'add Ann by Rook', 'remove Ann by Rook'])
  })

  it('draws a leave before the add that brings the member back', async () => {
    const { logs, space } = await made()
    const first = await addAnn(space, logs, 'one', 20)
    const leave = await tomb(ann, first.space, ann.id, first.inc, 21)
    const again = await addAnn(first.space, logs, 'two', 22)
    const { lines } = await linesOf(again.space, logs, [leave])
    expect(lines).toEqual(['open', 'add Ann by Rook', 'leave Ann by Ann', 'add Ann by Rook'])
  })

  it('draws nothing while the group waits for its owner', async () => {
    const { logs, space } = await made()
    const added = await addAnn(space, logs, 'one', 20)
    const view = await spaceView(crypto, added.space, logs)
    expect(groupEvents({ ...view, status: 'waiting' }, () => 'Ann')).toEqual([])
  })
})
