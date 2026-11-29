// Groups in the Messenger (#309, ADR-0067): New Group, and a group's window, laid out as a
// friend's conversation is (menus, toolbar, the "To:" line, the chat, the compose box and a
// status bar), with who's in it, Add and Remove in a drawer the toolbar opens. Rename, Mute and
// Leave or Close are small windows of their own, Leave and Close asking first. The window has
// the notice that someone added you, the check after an owner recovery, and the chat in #237's
// panels (#313, group-chat.ts): each member in their colour, a mark on each message of yours that
// opens who has it (#311), the group's changes as lines, one envelope for letters that came
// while you were away, and who's typing. A closed group's chat is kept to read.
import type { PeerId } from '@pigeon/core'
import { createEffect, createMemo, createSignal, For, type JSX, on, Show, untrack } from 'solid-js'
import { literalText } from '../../../ui/access-key/access-key.tsx'
import { Avatar } from '../../../ui/avatar/avatar.tsx'
import { Button } from '../../../ui/button/button.tsx'
import { Check } from '../../../ui/check/check.tsx'
import { classes } from '../../../ui/classes/classes.ts'
import { tango, tangoIcon } from '../../../ui/icons/icons.ts'
import { useLayout } from '../../../ui/layout/layout.ts'
import type { MenuEntry } from '../../../ui/menu/menu.tsx'
import { MenuBar } from '../../../ui/menu-bar/menu-bar.tsx'
import { MessageBox } from '../../../ui/message-box/message-box.tsx'
import { Select } from '../../../ui/select/select.tsx'
import { StatusBar } from '../../../ui/status-bar/status-bar.tsx'
import { TextField } from '../../../ui/text-field/text-field.tsx'
import { Toolbar, ToolbarButton, ToolbarSeparator } from '../../../ui/toolbar/toolbar.tsx'
import type { TranscriptEntry } from '../../../ui/transcript/entries.ts'
import { Transcript } from '../../../ui/transcript/transcript.tsx'
import chat from '../conversation/conversation.module.css'
import { FriendAvatar } from '../friend-avatar/friend-avatar.tsx'
import { Dialog } from '../friend-dialogs/friend-dialogs.tsx'
import { letterSections, readAtOpen } from '../live-conversation/panels.ts'
import { MUTED_FOREVER } from '../service/friends.ts'
import type { GroupError, GroupView } from '../service/group-spaces.ts'
import type { Messenger } from '../service/messenger.ts'
import { groupChat, groupMuted, memberColours, typingText } from './group-chat.ts'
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

/** You can leave it from here, or as its owner close it. */
export const canLeaveGroup = (view: GroupView): boolean =>
  view.status !== 'closed' && (view.live || view.isOwner)

/** Everyone in it but you who's online now. */
const othersOnline = (view: GroupView) =>
  view.members.filter((member) => !member.you && member.online).length

interface GroupDialogProps {
  messenger: Messenger
  id: string
  onClose: () => void
}

const GroupGone = (props: { onClose: () => void }) => (
  <MessageBox
    kind="information"
    buttons={[{ label: 'OK', isDefault: true, onClick: props.onClose }]}
  >
    <p>This group is no longer here.</p>
  </MessageBox>
)

/** Re&name Group...: a new name for everyone in it. */
export function RenameGroup(props: GroupDialogProps) {
  const view = () => props.messenger.group(props.id)
  const [name, setName] = createSignal(untrack(view)?.name ?? '')
  const [error, setError] = createSignal<string | undefined>()
  const wide = useLayout() === 'phone' ? styles.wide : undefined
  const save = async () => {
    if (name().trim() === '') return
    const result = await props.messenger.renameGroup(props.id, name())
    if (result.ok) props.onClose()
    else setError(groupErrorText(result.error))
  }
  return (
    <Show when={view()} fallback={<GroupGone onClose={props.onClose} />}>
      <Dialog
        buttons={
          <>
            <Button
              label="OK"
              isDefault
              disabled={name().trim() === ''}
              onClick={() => void save()}
              class={wide}
            />
            <Button label="Cancel" onClick={props.onClose} class={wide} />
          </>
        }
      >
        <TextField
          label="Group &name:"
          value={name()}
          stacked
          onInput={setName}
          onSubmit={() => void save()}
        />
        <p class={styles.note}>Everyone in the group sees the new name.</p>
        <Show when={error()}>{(text) => <p class={styles.error}>{text()}</p>}</Show>
      </Dialog>
    </Show>
  )
}

const MUTE_CHOICES = [
  { id: 'hour', label: 'For &1 hour', ms: 60 * 60 * 1000 },
  { id: 'eight', label: 'For &8 hours', ms: 8 * 60 * 60 * 1000 },
  { id: 'day', label: 'For a &day', ms: 24 * 60 * 60 * 1000 },
  { id: 'forever', label: '&Until I unmute it', ms: undefined },
] as const

/** M&ute...: how long the group stays quiet, as Mute Friend asks. */
export function MuteGroup(props: GroupDialogProps & { now: () => number }) {
  const [choice, setChoice] = createSignal<(typeof MUTE_CHOICES)[number]['id']>('hour')
  const wide = useLayout() === 'phone' ? styles.wide : undefined
  const save = () => {
    const picked = MUTE_CHOICES.find((option) => option.id === choice())
    const until = picked?.ms === undefined ? MUTED_FOREVER : props.now() + picked.ms
    void props.messenger.muteGroup(props.id, until).then(props.onClose)
  }
  return (
    <Show when={props.messenger.group(props.id)} fallback={<GroupGone onClose={props.onClose} />}>
      {(view) => (
        <Dialog
          buttons={
            <>
              <Button label="&Mute" isDefault onClick={save} class={wide} />
              <Button label="Cancel" onClick={props.onClose} class={wide} />
            </>
          }
        >
          <p class={styles.lead}>
            Messages in {view().name} still arrive, but no balloons pop up for them.
          </p>
          <div class={styles.choices} role="radiogroup" aria-label="Mute for">
            <For each={MUTE_CHOICES}>
              {(option) => (
                <Check
                  kind="radio"
                  name="mute-group-for"
                  label={option.label}
                  checked={choice() === option.id}
                  onChange={(on) => {
                    if (on) setChoice(option.id)
                  }}
                />
              )}
            </For>
          </div>
        </Dialog>
      )}
    </Show>
  )
}

/** &Leave Group... or, for its owner, Close &Group...: asked first, never on one click. */
export function LeaveGroup(props: GroupDialogProps) {
  const [error, setError] = createSignal<string | undefined>()
  const go = async () => {
    const result = await props.messenger.leaveGroup(props.id)
    if (result.ok) props.onClose()
    else setError(groupErrorText(result.error))
  }
  return (
    <Show when={props.messenger.group(props.id)} fallback={<GroupGone onClose={props.onClose} />}>
      {(view) => (
        <MessageBox
          kind="warning"
          buttons={[
            { label: view().isOwner ? 'Close &Group' : '&Leave Group', onClick: () => void go() },
            { label: 'Cancel', isDefault: true, onClick: props.onClose },
          ]}
        >
          <Show
            when={view().isOwner}
            fallback={
              <p>
                Leave <strong>{view().name}</strong>? Its new messages stop coming to you, and only{' '}
                {view().ownerName} can add you again. Its chat stays here to read.
              </p>
            }
          >
            <p>
              Close <strong>{view().name}</strong> for everyone in it? Nobody can write in it again,
              and it can't be opened again. Its chat stays to read.
            </p>
          </Show>
          <Show when={error()}>{(text) => <p class={styles.error}>{text()}</p>}</Show>
        </MessageBox>
      )}
    </Show>
  )
}

export interface GroupWindowProps {
  messenger: Messenger
  id: string
  onClose: () => void
  onAbout?: (() => void) | undefined
  /** Re&name Group...: the small window that renames it. */
  onRename?: (() => void) | undefined
  /** M&ute...: the small window that asks for how long. */
  onMute?: (() => void) | undefined
  /** &Leave Group... or Close &Group...: the small window that asks first. */
  onLeave?: (() => void) | undefined
  /** Now, for whether it's muted. */
  now?: (() => number) | undefined
}

/**
 * A group's window, laid out as a friend's conversation is: menus, toolbar, the "To:" line, the
 * chat and the compose box, with who's in it in a drawer the toolbar opens.
 */
export function GroupWindow(props: GroupWindowProps) {
  const phone = useLayout() === 'phone'
  const view = () => props.messenger.group(props.id)
  const [draft, setDraft] = createSignal('')
  const [membersOpen, setMembersOpen] = createSignal(false)
  const [adding, setAdding] = createSignal('')
  const [error, setError] = createSignal<string | undefined>()
  let addRow: HTMLDivElement | undefined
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
  const edit = (text: string) => {
    setDraft(text)
    props.messenger.typingGroup(props.id, text.trim() !== '')
  }
  const send = () => {
    const text = draft()
    if (text.trim() === '') return
    setDraft('')
    props.messenger.typingGroup(props.id, false)
    void props.messenger.sendGroup(props.id, text)
  }
  /** Invite, Add Friend...: the drawer open, on its friend picker. */
  const invite = () => {
    setMembersOpen(true)
    queueMicrotask(() => addRow?.querySelector('button')?.focus())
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
    const panels = letterSections(
      groupChat(current, {
        self: props.messenger.self,
        selfName: props.messenger.profile().handle,
        isMine: props.messenger.isMine,
        deliveryOf: (entry) => props.messenger.groupDelivery(props.id, entry),
      }),
      readBefore,
    )
    const typing = typingText(current)
    return typing === '' ? panels : [...panels, { kind: 'typing', id: 'typing', text: typing }]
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
  /** How the group is reached now, under the "To:" line. */
  const routeText = (current: GroupView) => {
    if (current.status === 'waiting') return "waiting for owner's new device"
    const online = othersOnline(current)
    return online > 0 ? `${online} online, encrypted` : 'offline'
  }
  /** The status bar: how what you write travels, or where the group's changes are made. */
  const statusText = (current: GroupView) => {
    if (current.writerDevice !== undefined)
      return `Add people, rename and close this group from ${current.writerDevice}, the device that made your list. You can remove people from here.`
    if (!current.canChat) return 'Read only.'
    return othersOnline(current) > 0
      ? "Messages go straight to who's here and wait as letters for the rest."
      : "Messages wait at members' Lighthouses as letters."
  }
  const changeable = (current: GroupView) => current.canWrite && current.status === 'open'
  const actions = (current: GroupView): readonly MenuEntry[] => [
    { label: '&Members...', onSelect: () => setMembersOpen(!membersOpen()) },
    ...(changeable(current)
      ? [
          { label: 'A&dd Friend...', onSelect: invite },
          {
            label: 'Re&name Group...',
            disabled: props.onRename === undefined,
            onSelect: () => props.onRename?.(),
          },
        ]
      : []),
    { kind: 'separator' },
    groupMuted(current, props.now?.() ?? Date.now())
      ? { label: '&Unmute', onSelect: () => void props.messenger.muteGroup(props.id, undefined) }
      : {
          label: 'M&ute...',
          disabled: props.onMute === undefined,
          onSelect: () => props.onMute?.(),
        },
    ...(canLeaveGroup(current)
      ? [
          { kind: 'separator' } as const,
          current.isOwner
            ? {
                label: 'Close &Group...',
                disabled: !current.canWrite || props.onLeave === undefined,
                onSelect: () => props.onLeave?.(),
              }
            : {
                label: '&Leave Group...',
                disabled: props.onLeave === undefined,
                onSelect: () => props.onLeave?.(),
              },
        ]
      : []),
  ]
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
        <>
          <MenuBar
            label="Group"
            menus={[
              { label: '&File', entries: [{ label: 'C&lose', onSelect: props.onClose }] },
              {
                label: '&Edit',
                entries: [{ label: '&Clear my draft', onSelect: () => edit('') }],
              },
              { label: '&Actions', entries: actions(current()) },
              { label: '&Tools', entries: [{ label: '&Font...', disabled: true }] },
              {
                label: '&Help',
                entries: [{ label: '&About Pigeon', onSelect: () => props.onAbout?.() }],
              },
            ]}
          />
          <Toolbar label="Group actions">
            <ToolbarButton
              icon={tangoIcon('network-workgroup', 22)}
              label="&Members"
              pressed={membersOpen()}
              onClick={() => setMembersOpen(!membersOpen())}
            />
            <Show when={changeable(current())}>
              <ToolbarButton icon={tangoIcon('contact-new', 22)} label="&Invite" onClick={invite} />
            </Show>
            {/* What isn't built yet sits greyed on the desktop, as in a friend's chat. */}
            <Show when={!phone}>
              <ToolbarSeparator />
              <ToolbarButton icon={tangoIcon('mail-attachment', 22)} label="Send &Files" disabled />
            </Show>
          </Toolbar>
          <div class={chat.header}>
            <Avatar
              traits={undefined}
              size={32}
              name={current().name}
              decorative
              status={othersOnline(current()) > 0 ? 'online' : 'offline'}
              placeholder={
                <img src={tango('network-workgroup', 32)} alt="" width={32} height={32} />
              }
            />
            <div class={chat.lines}>
              <p class={chat.to}>
                To: <strong>{current().name}</strong> ({current().members.length}{' '}
                {current().members.length === 1 ? 'member' : 'members'})
                {current().status === 'closed' ? ' (closed)' : ''}
              </p>
              <p
                class={
                  current().status !== 'waiting' && othersOnline(current()) > 0
                    ? chat.route
                    : chat.offline
                }
              >
                {routeText(current())}
              </p>
            </div>
          </div>
          <div class={styles.sheets}>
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
                      label="&Leave..."
                      disabled={props.onLeave === undefined}
                      onClick={() => props.onLeave?.()}
                    />
                  </div>
                </Notice>
              )}
            </Show>
            <Show when={current().review !== undefined}>
              <Review messenger={props.messenger} view={current()} />
            </Show>
            <Show when={membersOpen()}>
              <div class={styles.drawer}>
                <ul class={styles.members} aria-label="Members">
                  <For each={current().members}>
                    {(member) => (
                      <li class={styles.member}>
                        <span
                          class={member.online ? styles.online : styles.offline}
                          aria-hidden="true"
                        />
                        <span class={styles.memberName}>
                          <span style={{ color: colours().get(member.id) }}>{member.name}</span>
                          {member.owner ? ' (owner)' : ''}
                          {member.you ? ' (you)' : ''}
                          {presenceText(member.presence?.status)}
                        </span>
                        <Show
                          when={current().isOwner && !member.you && current().status !== 'closed'}
                        >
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
                <Show when={changeable(current())}>
                  <div class={styles.row} ref={addRow}>
                    <Select
                      label="A&dd:"
                      options={[
                        { value: '', label: 'Pick a friend' },
                        ...addable(current()).map((friend) => ({
                          value: friend.id,
                          label: friend.name,
                        })),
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
                </Show>
              </div>
            </Show>
            <Show when={error()}>{(text) => <p class={styles.error}>{text()}</p>}</Show>
          </div>
          <div class={classes(chat.transcript, !current().canChat && styles.readOnly)}>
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
            <div class={chat.compose}>
              <TextField
                label={`Message to ${literalText(current().name)}`}
                labelHidden
                rows={phone ? 3 : 4}
                value={draft()}
                onInput={edit}
                onSubmit={send}
                class={chat.draft}
              />
              <div class={chat.send}>
                <Button label="&Send" isDefault onClick={send} class={chat.sendButton} />
              </div>
            </div>
          </Show>
          <StatusBar fields={[{ content: statusText(current()), grow: true }]} />
        </>
      )}
    </Show>
  )
}
