// Groups in the Messenger (#309, ADR-0067), kept minimal: New Group, and a group's window with
// who's in it, Add, Remove, Rename, Leave or Close, the notice that someone added you, the hint
// on the owner's other devices, the check after an owner recovery, and a plain chat with who's
// typing and, under each of your messages, who has it by letter or room and who it isn't mailed
// to yet (#311). The chat in Panels is #313.
import type { PeerId } from '@pigeon/core'
import { createEffect, createSignal, For, type JSX, on, Show } from 'solid-js'
import { Button } from '../../../ui/button/button.tsx'
import { Check } from '../../../ui/check/check.tsx'
import { Select } from '../../../ui/select/select.tsx'
import { TextField } from '../../../ui/text-field/text-field.tsx'
import { clockTime } from '../live-conversation/clock-text.ts'
import type { GroupDelivery } from '../service/group-letters.ts'
import { authorOf, type GroupError, type GroupView } from '../service/group-spaces.ts'
import type { Messenger } from '../service/messenger.ts'
import styles from './groups.module.css'

/** What a change that didn't go through says. */
export function groupErrorText(error: GroupError): string {
  switch (error) {
    case 'not-writer':
      return 'Only the device that made your list can do that.'
    case 'too-many-members':
      return 'A group holds at most 12 people.'
    case 'closed':
      return 'This group is closed.'
    case 'waiting':
      return "This group waits for its owner's new device."
    case 'full':
      return 'This group has had too many changes. Make a new one.'
    case 'not-friend':
      return 'You can only add your friends.'
    default:
      return "That didn't work."
  }
}

/** "Nov 24". */
const shortDate = (at: number) =>
  new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

function Notice(props: { children: JSX.Element }) {
  return (
    <div class={styles.notice} role="status">
      {props.children}
    </div>
  )
}

export function NewGroup(props: {
  messenger: Messenger
  onCreated: (id: string) => void
  onClose: () => void
}) {
  const [name, setName] = createSignal('')
  const [picked, setPicked] = createSignal<ReadonlySet<PeerId>>(new Set())
  const [error, setError] = createSignal<string | undefined>()
  const friends = () => props.messenger.friends().filter((view) => view.removedYouAt === undefined)
  const writer = () => props.messenger.devices().find((device) => device.writer)?.name
  const create = async () => {
    if (name().trim() === '') return
    const made = await props.messenger.createGroup(name(), [...picked()])
    if (!made.ok) {
      setError(groupErrorText(made.error))
      return
    }
    props.onCreated(made.value)
  }
  return (
    <div class={styles.dialog}>
      <Show
        when={props.messenger.isFirstDevice()}
        fallback={
          <p class={styles.note}>
            Groups are made on the device that made your list
            {writer() === undefined ? '' : `, ${writer()}`}.
          </p>
        }
      >
        <TextField
          label="Group &name:"
          value={name()}
          stacked
          onInput={setName}
          onSubmit={create}
        />
        <p class={styles.lead}>Add friends:</p>
        <fieldset class={styles.picks} aria-label="Friends to add">
          <For each={friends()} fallback={<p class={styles.note}>Add a friend first.</p>}>
            {(view) => (
              <Check
                label={view.name}
                checked={picked().has(view.id)}
                onChange={(on) => {
                  const next = new Set(picked())
                  if (on) next.add(view.id)
                  else next.delete(view.id)
                  setPicked(next)
                }}
              />
            )}
          </For>
        </fieldset>
        <Show when={error()}>{(text) => <p class={styles.error}>{text()}</p>}</Show>
      </Show>
      <div class={styles.buttons}>
        <Button
          label="&Create"
          isDefault
          disabled={!props.messenger.isFirstDevice() || name().trim() === ''}
          onClick={() => void create()}
        />
        <Button label="Cancel" onClick={props.onClose} />
      </div>
    </div>
  )
}

/** Who wrote a message, by the device that signed it. */
const authorName = (view: GroupView, author: PeerId) =>
  authorOf(view, author)?.name ?? 'Someone who left'

/** "Ann", "Ann and Ben", "Ann, Ben and Cat". */
export function namesText(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/**
 * What a message of yours says of its way: who has it, who it's mailed to, who it isn't mailed
 * to yet, and who joined after it was written. Nothing once everyone has it.
 */
export function deliveryText(view: GroupView, delivery: GroupDelivery | undefined): string {
  if (delivery === undefined) return ''
  if (delivery.sealing === true) return 'Sealing a letter...'
  const name = (id: PeerId) => view.members.find((member) => member.id === id)?.name ?? 'Someone'
  const others = view.members.filter((member) => !member.you)
  const lines: string[] = []
  if (others.length > 0 && delivery.has.length === others.length) return 'Everyone has it.'
  if (delivery.has.length > 0)
    lines.push(
      `${namesText(delivery.has.map(name))} ${delivery.has.length === 1 ? 'has' : 'have'} it.`,
    )
  if (delivery.mailed.length > 0) lines.push(`Mailed to ${namesText(delivery.mailed.map(name))}.`)
  if (delivery.notMailed.length > 0)
    lines.push(`Not mailed to ${namesText(delivery.notMailed.map(name))} yet.`)
  if (delivery.joinedAfter.length > 0)
    lines.push(`Written before ${namesText(delivery.joinedAfter.map(name))} joined.`)
  return lines.join(' ')
}

/** "Ann is typing...", "Ann and Ben are typing...". */
export function typingText(view: GroupView): string {
  const names = view.members.filter((member) => member.typing === true).map((one) => one.name)
  if (names.length === 0) return ''
  return `${namesText(names)} ${names.length === 1 ? 'is' : 'are'} typing...`
}

/** A member's presence, when it's other than online. */
const presenceText = (status: string | undefined) =>
  status === 'away' ? ' (away)' : status === 'busy' ? ' (busy)' : ''

function Review(props: { messenger: Messenger; view: GroupView }) {
  const [out, setOut] = createSignal<ReadonlySet<PeerId>>(new Set())
  return (
    <Notice>
      <p>
        Your Pigeon was recovered onto this device. Before <strong>{props.view.name}</strong> opens
        again, check everyone in it. Anyone you don't recognise is taken out.
      </p>
      <fieldset class={styles.picks} aria-label="Members to keep">
        <For each={props.view.review ?? []}>
          {(added) => (
            <Check
              label={`${added.name}, added ${shortDate(added.at)}`}
              checked={!out().has(added.id)}
              onChange={(on) => {
                const next = new Set(out())
                if (on) next.delete(added.id)
                else next.add(added.id)
                setOut(next)
              }}
            />
          )}
        </For>
      </fieldset>
      <Button
        label="&Open the group"
        isDefault
        disabled={props.view.reviewHead === undefined}
        onClick={() => {
          const head = props.view.reviewHead
          if (head !== undefined) void props.messenger.pinGroup(props.view.id, [...out()], head)
        }}
      />
    </Notice>
  )
}

export function GroupWindow(props: { messenger: Messenger; id: string; onClose: () => void }) {
  const view = () => props.messenger.group(props.id)
  const [draft, setDraft] = createSignal('')
  const [rename, setRename] = createSignal<string | undefined>()
  const [adding, setAdding] = createSignal('')
  const [error, setError] = createSignal<string | undefined>()
  const done = (result: { ok: true } | { ok: false; error: GroupError }) => {
    setError(result.ok ? undefined : groupErrorText(result.error))
  }
  const addable = (current: GroupView) =>
    props.messenger
      .friends()
      .filter(
        (friend) =>
          friend.removedYouAt === undefined &&
          !current.members.some((member) => member.id === friend.id),
      )
  const send = () => {
    const text = draft()
    if (text.trim() === '') return
    setDraft('')
    props.messenger.typingGroup(props.id, false)
    void props.messenger.sendGroup(props.id, text)
  }
  // A message that comes while the window is open is read.
  createEffect(
    on(
      () => view()?.log.entries.length,
      () => props.messenger.markGroupRead(props.id),
      { defer: true },
    ),
  )
  return (
    <Show when={view()} fallback={<p class={styles.note}>This group is no longer here.</p>}>
      {(current) => (
        <div class={styles.window}>
          <div class={styles.head}>
            <strong>{current().name}</strong>
            <span class={styles.note}>
              {current().members.length} {current().members.length === 1 ? 'member' : 'members'}
              {current().status === 'closed' ? ' (closed)' : ''}
              {current().status === 'waiting' ? " (waiting for the owner's new device)" : ''}
            </span>
          </div>
          <Show when={current().addedBy}>
            {(owner) => (
              <Notice>
                <p>
                  {owner()} added you to <strong>{current().name}</strong>.
                </p>
                <div class={styles.buttons}>
                  <Button
                    label="OK"
                    onClick={() => void props.messenger.dismissGroupNotice(props.id)}
                  />
                  <Button
                    label="&Leave"
                    onClick={() => void props.messenger.leaveGroup(props.id).then(done)}
                  />
                </div>
              </Notice>
            )}
          </Show>
          <Show when={current().review !== undefined}>
            <Review messenger={props.messenger} view={current()} />
          </Show>
          <Show when={current().writerDevice}>
            {(device) => (
              <p class={styles.note}>
                Add people, rename and close this group from {device()}, the device that made your
                list. You can remove people from here.
              </p>
            )}
          </Show>
          <ul class={styles.members} aria-label="Members">
            <For each={current().members}>
              {(member) => (
                <li class={styles.member}>
                  <span class={member.online ? styles.online : styles.offline} aria-hidden="true" />
                  <span class={styles.memberName}>
                    {member.name}
                    {member.owner ? ' (owner)' : ''}
                    {member.you ? ' (you)' : ''}
                    {presenceText(member.presence?.status)}
                  </span>
                  <Show when={current().isOwner && !member.you && current().status !== 'closed'}>
                    <Button
                      label="Remove"
                      onClick={() =>
                        void props.messenger.removeGroupMember(props.id, member.id).then(done)
                      }
                    />
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <Show when={current().canWrite && current().status === 'open'}>
            <div class={styles.row}>
              <Select
                label="A&dd:"
                options={[
                  { value: '', label: 'Pick a friend' },
                  ...addable(current()).map((friend) => ({ value: friend.id, label: friend.name })),
                ]}
                value={adding()}
                onChange={setAdding}
              />
              <Button
                label="Add"
                disabled={adding() === ''}
                onClick={() => {
                  const friend = adding()
                  setAdding('')
                  void props.messenger.addGroupMember(props.id, friend).then(done)
                }}
              />
            </div>
            <Show
              when={rename() !== undefined}
              fallback={
                <div class={styles.row}>
                  <Button label="Re&name..." onClick={() => setRename(current().name)} />
                </div>
              }
            >
              <div class={styles.row}>
                <TextField
                  label="New name:"
                  value={rename() ?? ''}
                  onInput={setRename}
                  onSubmit={() => {
                    void props.messenger.renameGroup(props.id, rename() ?? '').then(done)
                    setRename(undefined)
                  }}
                />
                <Button
                  label="OK"
                  onClick={() => {
                    void props.messenger.renameGroup(props.id, rename() ?? '').then(done)
                    setRename(undefined)
                  }}
                />
              </div>
            </Show>
          </Show>
          <Show when={error()}>{(text) => <p class={styles.error}>{text()}</p>}</Show>
          <ol class={styles.chat} aria-label="Chat">
            <For each={current().log.entries}>
              {(entry) => (
                <li>
                  <span class={styles.note}>{clockTime(entry.at)}</span>{' '}
                  <strong>
                    {props.messenger.isMine(entry.author)
                      ? 'You'
                      : authorName(current(), entry.author)}
                    :
                  </strong>{' '}
                  <span data-selectable>{entry.text}</span>
                  <Show
                    when={
                      entry.author === props.messenger.device &&
                      deliveryText(current(), props.messenger.groupDelivery(props.id, entry))
                    }
                  >
                    {(text) => <span class={styles.delivery}>{text()}</span>}
                  </Show>
                </li>
              )}
            </For>
          </ol>
          <p class={styles.note} aria-live="polite">
            {typingText(current())}
          </p>
          <Show when={current().canChat}>
            <div class={styles.row}>
              <TextField
                label="Message"
                labelHidden
                rows={2}
                value={draft()}
                onInput={(text) => {
                  setDraft(text)
                  props.messenger.typingGroup(props.id, text.trim() !== '')
                }}
                onSubmit={send}
                class={styles.grow}
              />
              <Button label="&Send" onClick={send} />
            </div>
          </Show>
          <div class={styles.buttons}>
            <Show when={current().status !== 'closed' && (current().live || current().isOwner)}>
              <Button
                label={current().isOwner ? 'Close &group' : '&Leave group'}
                disabled={current().isOwner && !current().canWrite}
                onClick={() => void props.messenger.leaveGroup(props.id).then(done)}
              />
            </Show>
            <Button label="Close" onClick={props.onClose} />
          </div>
        </div>
      )}
    </Show>
  )
}
