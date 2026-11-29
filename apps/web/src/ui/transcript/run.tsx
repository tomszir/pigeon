// A run of one sender's messages, drawn as panels: yours on the right in Luna blue, theirs on
// the left in warm grey with their bird beside the last. A panel carries the time (on the last
// of each minute) and, when it has one, its mark; a note under it says what it waits for. In a
// group, each sender's name sits over their run in their colour, and a mark opens the list of
// where the message stands with each member.
import { createMemo, createSignal, createUniqueId, For, type JSX, Show } from 'solid-js'
import { classes } from '../classes/classes.ts'
import type { MessageEntry, MessageMark } from './entries.ts'
import styles from './run.module.css'

function Mark(props: {
  message: MessageEntry
  /** For a group's mark: whether its list is open, and the list's id. */
  listed?: boolean
  listId?: string
  onToggle?: () => void
}) {
  const icon = (mark: MessageMark) => classes(styles.mark, styles[mark.state])
  return (
    <Show when={props.message.mark}>
      {(mark) => (
        <Show
          when={mark().people !== undefined && props.onToggle}
          fallback={
            <span class={icon(mark())} title={mark().detail ?? mark().text} aria-hidden="true" />
          }
        >
          <button
            type="button"
            class={styles.markButton}
            title={mark().detail ?? mark().text}
            aria-label={`${mark().text}: who has it`}
            aria-expanded={props.listed === true}
            aria-controls={props.listId}
            onClick={() => props.onToggle?.()}
            onKeyDown={(event) => {
              // Escape closes an open list.
              if (event.key === 'Escape' && props.listed === true) props.onToggle?.()
            }}
          >
            <span class={icon(mark())} aria-hidden="true" />
          </button>
        </Show>
      )}
    </Show>
  )
}

function Panel(props: {
  message: MessageEntry
  first: boolean
  last: boolean
  /** Whether the time shows: the last of its minute, or any with a mark. */
  meta: boolean
  /** Where it comes in when a letter opens, so panels appear one after another. */
  order?: number | undefined
}) {
  const note = () => props.message.note
  const people = () => props.message.mark?.people
  const [listed, setListed] = createSignal(false)
  const listId = createUniqueId()
  return (
    <div
      class={classes(
        styles.panel,
        props.first && styles.first,
        props.last && styles.last,
        props.order !== undefined && styles.arriving,
        props.message.accent !== undefined && !props.message.own && styles.accented,
      )}
      style={{
        ...(props.order === undefined ? {} : { '--order': props.order }),
        ...(props.message.accent === undefined ? {} : { '--accent': props.message.accent }),
      }}
    >
      <p
        class={styles.text}
        style={props.message.color === undefined ? {} : { color: props.message.color }}
      >
        {props.message.text}
        <Show when={props.message.mark && note() === undefined}>
          <span class={styles.words}> {props.message.mark?.text}.</span>
        </Show>
      </p>
      <Show when={note()}>
        {(line) => (
          <p class={classes(styles.note, line().bad && styles.bad)}>
            {line().text}
            <Show when={line().action}>
              {(action) => (
                <>
                  {' '}
                  <button type="button" class={styles.action} onClick={() => action().run()}>
                    {action().label}
                  </button>
                </>
              )}
            </Show>
          </p>
        )}
      </Show>
      <Show
        when={props.meta && (props.message.time !== undefined || props.message.mark !== undefined)}
      >
        <span class={styles.meta}>
          <Show when={props.message.time}>
            {(time) => (
              <time
                title={props.message.when}
                {...(props.message.at === undefined
                  ? {}
                  : { datetime: new Date(props.message.at).toISOString() })}
              >
                {time()}
              </time>
            )}
          </Show>
          <Mark
            message={props.message}
            listed={listed()}
            listId={listId}
            onToggle={() => setListed((open) => !open)}
          />
        </span>
      </Show>
      <Show when={people()}>
        {(list) => (
          <ul id={listId} class={styles.people} aria-label="Who has it" hidden={!listed()}>
            <For each={list()}>
              {(person) => (
                <li>
                  <b style={person.accent === undefined ? {} : { color: person.accent }}>
                    {person.name}
                  </b>{' '}
                  {person.text}
                </li>
              )}
            </For>
          </ul>
        )}
      </Show>
    </div>
  )
}

export function Run(props: {
  from: string
  entries: readonly MessageEntry[]
  /** The friend's bird, beside the last panel of theirs. */
  bird?: ((author?: string) => JSX.Element) | undefined
  /** Set inside an opening letter: the position of this run's first panel among its panels. */
  firstOrder?: number | undefined
}) {
  const own = () => props.entries[0]?.own === true
  /** A group sender's colour: their name is drawn over the run. */
  const accent = () => (own() ? undefined : props.entries[0]?.accent)
  const lastOfMinute = (index: number) =>
    index === props.entries.length - 1 ||
    props.entries[index + 1]?.time !== props.entries[index]?.time
  // Panels are kept by message id, not by the objects a redraw hands over, so a panel keeps its
  // node (and the focus on its Try Again) while the chat changes around it.
  const ids = createMemo(() => props.entries.map((entry) => entry.id))
  const byId = createMemo(() => new Map(props.entries.map((entry) => [entry.id, entry])))
  return (
    <div class={classes(styles.run, own() && styles.mine)}>
      <Show when={!own() && props.bird}>
        {(bird) => <span class={styles.bird}>{bird()(props.entries[0]?.author)}</span>}
      </Show>
      <div class={styles.column}>
        <Show when={accent()} fallback={<p class={styles.words}>{props.from} says:</p>}>
          {(colour) => (
            <p class={styles.name} style={{ color: colour() }}>
              {props.from}
              <span class={styles.words}> says:</span>
            </p>
          )}
        </Show>
        <For each={ids()}>
          {(id, index) => {
            let latest = byId().get(id) as MessageEntry
            const message = () => {
              latest = byId().get(id) ?? latest
              return latest
            }
            return (
              <Panel
                message={message()}
                first={index() === 0}
                last={index() === props.entries.length - 1}
                meta={lastOfMinute(index()) || message().mark !== undefined}
                order={props.firstOrder === undefined ? undefined : props.firstOrder + index()}
              />
            )
          }}
        </For>
      </div>
    </div>
  )
}

/** The friend writing: "Rook is writing a message...", as a faint panel of theirs. */
export function TypingPanel(props: {
  text: string
  bird?: ((author?: string) => JSX.Element) | undefined
}) {
  return (
    <div class={styles.run}>
      <Show when={props.bird}>{(bird) => <span class={styles.bird}>{bird()()}</span>}</Show>
      <div class={styles.column}>
        <div class={classes(styles.panel, styles.first, styles.last, styles.typing)}>
          <p class={styles.text}>{props.text}</p>
        </div>
      </div>
    </div>
  )
}
