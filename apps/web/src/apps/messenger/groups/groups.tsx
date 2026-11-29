// Groups in the Messenger (#309, ADR-0067): New Group, and a group's window with who's in it,
// Add, Remove, Rename, Leave or Close, the notice that someone added you, the hint on the
// owner's other devices, the check after an owner recovery, and the chat in #237's panels
// (#313, group-chat.ts): each member in their colour, a mark on each message of yours that
// opens who has it (#311), the group's changes as lines, one envelope for letters that came
// while you were away, and who's typing. A closed group's chat is kept to read.
import type { PeerId } from '@pigeon/core'
import { createEffect, createMemo, createSignal, For, type JSX, on, Show, untrack } from 'solid-js'
import { literalText } from '../../../ui/access-key/access-key.tsx'
import { Button } from '../../../ui/button/button.tsx'
import { Check } from '../../../ui/check/check.tsx'
import { classes } from '../../../ui/classes/classes.ts'
import { tango } from '../../../ui/icons/icons.ts'
import { Select } from '../../../ui/select/select.tsx'
import { TextField } from '../../../ui/text-field/text-field.tsx'
import type { TranscriptEntry } from '../../../ui/transcript/entries.ts'
import { Transcript } from '../../../ui/transcript/transcript.tsx'
import { FriendAvatar } from '../friend-avatar/friend-avatar.tsx'
import { letterSections, readAtOpen } from '../live-conversation/panels.ts'
import type { GroupError, GroupView } from '../service/group-spaces.ts'
import type { Messenger } from '../service/messenger.ts'
import { groupChat, memberColours, typingText } from './group-chat.ts'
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
                label={literalText(view.name)}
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
              label={`${literalText(added.name)}, added ${shortDate(added.at)}`}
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
  // What was read when the window opened, so letters that came while you were away stay in
  // their envelope while it's open.
  const readBefore = untrack(() => {
    const opened = view()
    return opened === undefined ? new Set<string>() : readAtOpen(opened, props.messenger.isMine)
  })
  const entries = createMemo((): readonly TranscriptEntry[] => {
    const current = view()
    if (current === undefined) return []
    const chat = letterSections(
      groupChat(current, {
        self: props.messenger.self,
        selfName: props.messenger.profile().handle,
        isMine: props.messenger.isMine,
        deliveryOf: (entry) => props.messenger.groupDelivery(props.id, entry),
      }),
      readBefore,
    )
    const typing = typingText(current)
    return typing === '' ? chat : [...chat, { kind: 'typing', id: 'typing', text: typing }]
  })
  const colours = createMemo(() => {
    const current = view()
    return current === undefined ? new Map<PeerId, string>() : memberColours(current)
  })
  // A member's bird beside their runs; the group's own icon for a letter from several people.
  const bird = (author?: string) =>
    author === undefined ? (
      <img src={tango('network-workgroup', 32)} width={32} height={32} alt="" />
    ) : (
      <FriendAvatar messenger={props.messenger} id={author} name="" size={32} decorative />
    )
  /** Why nothing can be written here, in place of the compose box. */
  const readOnlyText = (current: GroupView) => {
    if (current.status === 'closed')
      return 'This group is closed. Its chat stays here to read, and nobody can write in it.'
    if (!current.live) return "You're no longer in this group. Its chat stays here to read."
    if (current.review !== undefined)
      return 'Check everyone in it above to open the group again. You can write once it opens.'
    if (current.status === 'waiting')
      return `Waiting for ${current.isOwner ? 'your' : `${current.ownerName}'s`} new device. You can write again once it opens the group.`
    return "You can't write in this group from this device yet."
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
                    <span style={{ color: colours().get(member.id) }}>{member.name}</span>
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
          <div class={classes(styles.chat, !current().canChat && styles.readOnly)}>
            <Transcript label={`Chat in ${current().name}`} entries={entries()} bird={bird} />
          </div>
          <Show
            when={current().canChat}
            fallback={
              <p class={styles.readOnlyBar} role="status">
                <img src={tango('dialog-information', 16)} width={16} height={16} alt="" />
                {readOnlyText(current())}
              </p>
            }
          >
            <div class={styles.compose}>
              <TextField
                label={`Message to ${literalText(current().name)}`}
                labelHidden
                rows={3}
                value={draft()}
                onInput={(text) => {
                  setDraft(text)
                  props.messenger.typingGroup(props.id, text.trim() !== '')
                }}
                onSubmit={send}
                class={styles.grow}
              />
              <Button label="&Send" isDefault onClick={send} class={styles.send} />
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
