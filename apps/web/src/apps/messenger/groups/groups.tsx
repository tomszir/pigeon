// Groups in the Messenger (#309, ADR-0067), kept minimal: New Group, and a group's window with
// who's in it, Add, Remove, Rename, Leave or Close, the notice that someone added you, the hint
// on the owner's other devices, the check after an owner recovery, and a plain chat. The chat in
// Panels is #313; group letters are #311.
import type { PeerId } from '@pigeon/core'
import { createSignal, For, type JSX, Show } from 'solid-js'
import { Button } from '../../../ui/button/button.tsx'
import { Check } from '../../../ui/check/check.tsx'
import { Select } from '../../../ui/select/select.tsx'
import { TextField } from '../../../ui/text-field/text-field.tsx'
import { clockTime } from '../live-conversation/clock-text.ts'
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
    void props.messenger.sendGroup(props.id, text)
  }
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
                </li>
              )}
            </For>
          </ol>
          <Show when={current().live && current().status === 'open'}>
            <div class={styles.row}>
              <TextField
                label="Message"
                labelHidden
                rows={2}
                value={draft()}
                onInput={setDraft}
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
