import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type TextareaHTMLAttributes } from "react";
import type { ParticipantInfo } from "../../server/contract.js";
import { CloseIcon, EditIcon, PlusIcon } from "./icons.js";
import { useMentionPicker } from "./Mentions.js";
import { classes, FOR_CODELEAD_TAG } from "./model.js";

/**
 * Editing a card is per field (spec 6.2), never a form that replaces the whole card. Each editor
 * keeps what the card said of its part when editing began (its base) and sends it with the save: the
 * board refuses the save only when someone else changed that very part meanwhile, never because
 * something else on the card changed (a comment, an attachment, a tag, a move). Then the editor shows
 * the other version above the person's text, which stays, and the person keeps theirs or takes the
 * other (`ConflictNotice`). Any other refusal's words show under the editor, the text still in it.
 * A re-read of the card or a line of the live stream never replaces an open editor's text.
 * ⌘↵ (or Ctrl+Enter) saves, Esc cancels.
 */

/** What a save came to: null when it was written; a refusal's words; or `conflict` (the parts) when the part being saved was changed by someone else meanwhile, and nothing was written. */
export type SaveAnswer = null | string | { conflict: string[] };

/** A save of one part: the value, what the card said of the part when editing began (`base`, as the card keeps it), and the card's `updated` the editor knows. */
export type Save<T> = (value: T, base: unknown, expectUpdated: string) => Promise<SaveAnswer>;

/** Two values of a part as the card keeps them are the same (no value and null alike). */
export function samePart(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/**
 * One editor's save: `current` is the part as the card keeps it now (`updated` its time). Editing
 * begins from it (the base); a save sends the base, and while the card still says what the editor
 * began from, the editor takes the card's newest `updated` as the one it read (the page's own writes
 * to other parts, anyone's, do not make it stale). After a conflict the person has the other version
 * in front of them: saving again (Keep mine) puts the person's text in its place.
 */
export function useEdit<T>(updated: string, current: unknown, save: Save<T>) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = useRef<unknown>(current);
  const since = useRef(updated);
  const latest = useRef({ updated, current });
  latest.current = { updated, current };
  const sending = useRef(false);
  const close = (): void => {
    setEditing(false);
    setError(null);
    setConflict(false);
  };
  return {
    editing,
    error,
    conflict,
    busy,
    start: (): void => {
      base.current = current;
      since.current = updated;
      setError(null);
      setConflict(false);
      setEditing(true);
    },
    cancel: close,
    /** The other version is taken: the editor closes on what the card says now. */
    takeTheirs: close,
    commit: async (value: T): Promise<void> => {
      if (sending.current) return;
      if (conflict) base.current = latest.current.current;
      if (samePart(latest.current.current, base.current)) since.current = latest.current.updated;
      sending.current = true;
      setBusy(true);
      let answer: SaveAnswer;
      try {
        answer = await save(value, base.current, since.current);
      } finally {
        sending.current = false;
        setBusy(false);
      }
      if (answer === null) close();
      else if (typeof answer === "string") setError(answer);
      else {
        setConflict(true);
        setError(null);
      }
    }
  };
}

/** An open editor, as the panel keeps it: its words ("the description"), whether it holds text not saved, and the part it edits. */
export interface DraftReport {
  label: string;
  dirty: boolean;
  part?: string;
}

/**
 * Where an editor tells its panel it is open (and whether its text is saved). `watch` gives the panel a
 * way to read the editor as it is at this moment (the page asks before it closes a card on text not
 * saved, and must not ask about text saved a moment ago); `report` tells it in time for the panel to
 * keep an open editor on screen.
 */
export interface Drafts {
  watch: (editor: string, read: () => DraftReport | null) => () => void;
  report: (editor: string, report: DraftReport | null) => void;
}

export const DraftsContext = createContext<Drafts | null>(null);

/** Tells the panel this editor is open (`open`), and whether it holds text not saved (`dirty`). */
export function useDraft(open: boolean, dirty: boolean, label: string, part?: string): void {
  const drafts = useContext(DraftsContext);
  const id = useId();
  // The editor as it was last drawn: what the panel reads when the page asks.
  const now = useRef<DraftReport | null>(null);
  now.current = open ? { label, dirty, ...(part !== undefined ? { part } : {}) } : null;
  useEffect(() => drafts?.watch(id, () => now.current), [drafts, id]);
  useEffect(() => {
    drafts?.report(id, open ? { label, dirty, ...(part !== undefined ? { part } : {}) } : null);
  }, [drafts, id, open, dirty, label, part]);
  useEffect(() => () => drafts?.report(id, null), [drafts, id]);
}

/** Who changed a part last, and when, as the card's events say it ("Claude Code", "at 14:02Z"). */
export interface ChangedBy {
  who: string;
  at: string;
}

/** The words that name a part in the notice: "this description", or a field's name in quotes. */
function thisPart(label: string): string {
  return label.startsWith("the ") ? `this ${label.slice(4)}` : `“${label}”`;
}

/**
 * Someone else changed the part being edited while the person was writing: nothing was saved, the
 * person's text stays in the editor below, and the other version shows here. Keep mine saves the
 * person's text over it; Take theirs drops the person's text (after asking, when there is any).
 */
export function ConflictNotice({
  label,
  changedBy,
  theirs,
  mineEmpty,
  busy,
  onKeepMine,
  onTakeTheirs
}: {
  label: string;
  changedBy?: ChangedBy | undefined;
  theirs: ReactNode;
  /** The person's text is empty, or the other version already: taking theirs loses nothing, so it asks nothing. */
  mineEmpty: boolean;
  busy: boolean;
  onKeepMine: () => void;
  onTakeTheirs: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const what = thisPart(label);
  return (
    <div className="conflict" role="status" data-testid="conflict">
      <p className="conflict-words">
        {changedBy ? `${changedBy.who} changed ${what} ${changedBy.at} while you were writing.` : `Someone changed ${what} while you were writing.`} Yours is kept below.
      </p>
      <div className="conflict-theirs">
        <span className="conflict-label">Theirs, on the card now</span>
        <div className="conflict-text" data-testid="conflict-theirs">
          {theirs}
        </div>
      </div>
      {asking ? (
        <div className="conflict-actions">
          <span className="conflict-ask">Drop your text and take theirs?</span>
          <button type="button" className="secondary small" onClick={onTakeTheirs} data-testid="conflict-drop">
            Drop mine
          </button>
          <button type="button" className="text-button" onClick={() => setAsking(false)}>
            Keep writing
          </button>
        </div>
      ) : (
        <div className="conflict-actions">
          <button type="button" className="primary small" onClick={onKeepMine} disabled={busy} data-testid="conflict-keep">
            Keep mine
          </button>
          <button type="button" className="secondary small" onClick={() => (mineEmpty ? onTakeTheirs() : setAsking(true))} data-testid="conflict-take">
            Take theirs
          </button>
        </div>
      )}
    </div>
  );
}

/** A text as the other version shows it: as written, or "(empty)". */
function theirText(text: string): ReactNode {
  return text.trim() === "" ? <span className="empty-words">(empty)</span> : text;
}

function editKeys(onSave: () => void, onCancel: () => void) {
  return (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSave();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  };
}

/**
 * A textarea that grows with its text, up to a limit. With `mentions` (the board's participants),
 * typing `@` offers their names (Mentions.tsx): where a mention addresses someone, in a comment or
 * a description.
 */
export function GrowingText({
  value,
  onChange,
  minRows = 3,
  maxRows = 18,
  mentions,
  viewer,
  ...rest
}: { value: string; onChange: (value: string) => void; minRows?: number; maxRows?: number; mentions?: ParticipantInfo[] | undefined; viewer?: string | undefined } & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useMentionPicker({ textarea: ref, value, onChange, participants: mentions, viewer });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.style.height = "auto";
    const line = parseFloat(getComputedStyle(node).lineHeight) || 20;
    const padding = node.offsetHeight - node.clientHeight + parseFloat(getComputedStyle(node).paddingTop) + parseFloat(getComputedStyle(node).paddingBottom);
    node.style.height = `${Math.min(Math.max(node.scrollHeight, minRows * line + padding), maxRows * line + padding)}px`;
  }, [value, minRows, maxRows, rest.hidden]);
  const area = (
    <textarea
      ref={ref}
      value={value}
      onChange={(event) => {
        onChange(event.target.value);
        picker.changed(event.target.value, event.target.selectionStart);
      }}
      {...rest}
      {...picker.bind(rest)}
    />
  );
  if (!mentions) return area;
  return (
    <div className={classes("mention-host", rest.hidden && "pane-hidden")}>
      {area}
      {picker.list}
    </div>
  );
}

function EditorButtons({ busy, onSave, onCancel, error, saveWords = "Save" }: { busy: boolean; onSave: () => void; onCancel: () => void; error: string | null; saveWords?: string }) {
  return (
    <>
      {error ? (
        <p className="refusal" role="alert">
          {error}
        </p>
      ) : null}
      <div className="editor-actions">
        <button type="button" className="primary small" onClick={onSave} disabled={busy}>
          {saveWords}
        </button>
        <button type="button" className="text-button" onClick={onCancel}>
          Cancel
        </button>
        <span className="hint">⌘↵ saves · Esc cancels</span>
      </div>
    </>
  );
}

export function EditButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="icon-button small edit-button" onClick={onClick} aria-label={`Edit ${label}`} title={`Edit ${label}`}>
      <EditIcon size={13} />
    </button>
  );
}

/** How a markdown text is edited: the source alone, its rendering alone, or the two side by side. */
export type PreviewMode = "write" | "preview" | "split";
const PREVIEW_MODES: Array<[PreviewMode, string]> = [
  ["write", "Write"],
  ["preview", "Preview"],
  ["split", "Side by side"]
];

/** An editor opens on the source, or side by side when that is how the person left the last one; the rendering alone is a look, not a way to open. */
function readPreviewMode(): PreviewMode {
  try {
    return localStorage.getItem("pinboard.preview") === "split" ? "split" : "write";
  } catch {
    return "write";
  }
}

/**
 * The mode a markdown text is seen in while it is written, kept across editors and comment boxes (card #284: the reply box
 * previews the same way as the description): "write" or "split" is remembered for the next one, "preview" is a look.
 */
export function usePreviewMode(): [PreviewMode, (next: PreviewMode) => void] {
  const [mode, setMode] = useState<PreviewMode>(readPreviewMode);
  const choose = (next: PreviewMode): void => {
    setMode(next);
    if (next === "preview") return;
    try {
      localStorage.setItem("pinboard.preview", next);
    } catch {
      // No storage: the choice lasts as long as the page.
    }
  };
  return [mode, choose];
}

/** The strip of the three modes: Write, Preview, Side by side. */
export function PreviewModes({ shown, onChoose, testId = "preview" }: { shown: PreviewMode; onChoose: (next: PreviewMode) => void; testId?: string }) {
  return (
    <div className="segmented preview-modes" role="group" aria-label="Write, or see it rendered" data-testid={`${testId}-modes`}>
      {PREVIEW_MODES.map(([entry, words]) => (
        <button key={entry} type="button" aria-pressed={shown === entry} className={classes(shown === entry && "on")} onClick={() => onChoose(entry)} data-testid={`${testId}-${entry}`}>
          {words}
        </button>
      ))}
    </div>
  );
}

/** The rendering of a draft beside or in place of its source; empty words when nothing is written yet. */
export function PreviewPane({ draft, preview, testId = "preview" }: { draft: string; preview: (draft: string) => ReactNode; testId?: string }) {
  return (
    <div className="preview-pane" data-testid={`${testId}-pane`} aria-label="How it will read">
      {draft.trim() === "" ? <p className="empty-words">Nothing written yet.</p> : preview(draft)}
    </div>
  );
}

/**
 * A text field: one line, or markdown over several; shown as `display` until edited. With `preview`,
 * the markdown can be seen rendered while it is edited. `base` is the part as the card keeps it, when
 * that is not the text itself (a field's value, null when the card has none); `changedBy` who changed
 * it last, for the notice of a conflict.
 */
export function EditableText({
  label,
  value,
  base,
  part,
  changedBy,
  updated,
  onSave,
  multiline = false,
  display,
  emptyWords,
  className,
  testId,
  preview,
  minRows = 4,
  mentions,
  viewer
}: {
  label: string;
  value: string;
  base?: unknown;
  /** The part it edits, as the panel names it (`fields.ask`): the panel keeps the editor on screen while it is open. */
  part?: string;
  changedBy?: ChangedBy | undefined;
  updated: string;
  onSave: Save<string>;
  multiline?: boolean;
  display: ReactNode;
  emptyWords: string;
  className?: string;
  testId?: string;
  /** Renders the draft as the card will show it (the same renderer as `display`). */
  preview?: (draft: string) => ReactNode;
  minRows?: number;
  /** The board's participants, offered after `@` (a description: a mention there addresses them). */
  mentions?: ParticipantInfo[];
  /** The page's person, last in that list. */
  viewer?: string;
}) {
  const edit = useEdit(updated, base === undefined ? value : base, onSave);
  const [draft, setDraft] = useState(value);
  const [mode, choose] = usePreviewMode();
  const begunWith = useRef(value);
  const input = useRef<HTMLInputElement>(null);
  useDraft(edit.editing, draft !== begunWith.current, label, part);
  useEffect(() => {
    if (edit.editing) input.current?.focus();
  }, [edit.editing]);
  const begin = (): void => {
    begunWith.current = value;
    setDraft(value);
    edit.start();
  };
  const save = (): void => {
    void edit.commit(draft);
  };
  if (edit.editing) {
    const previewing = multiline && preview !== undefined;
    const shown = previewing ? mode : "write";
    return (
      <div className={classes("editor", className, previewing && `editor-${shown}`)} data-testid={testId ? `${testId}-editor` : undefined} onKeyDown={previewing ? editKeys(save, edit.cancel) : undefined}>
        {edit.conflict ? (
          <ConflictNotice label={label} changedBy={changedBy} theirs={theirText(value)} mineEmpty={draft.trim() === "" || draft === value} busy={edit.busy} onKeepMine={save} onTakeTheirs={edit.takeTheirs} />
        ) : null}
        {previewing ? <PreviewModes shown={shown} onChoose={choose} /> : null}
        {multiline ? (
          <div className="editor-panes">
            <GrowingText
              className={classes("field-input", shown === "preview" && "pane-hidden")}
              value={draft}
              onChange={setDraft}
              onKeyDown={previewing ? undefined : editKeys(save, edit.cancel)}
              autoFocus
              aria-label={label}
              minRows={minRows}
              hidden={shown === "preview"}
              mentions={mentions}
              viewer={viewer}
            />
            {previewing && shown !== "write" ? <PreviewPane draft={draft} preview={preview} /> : null}
          </div>
        ) : (
          <input ref={input} className="field-input" value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={editKeys(save, edit.cancel)} aria-label={label} />
        )}
        <EditorButtons busy={edit.busy} onSave={save} onCancel={edit.cancel} error={edit.error} />
      </div>
    );
  }
  return (
    <div className={classes("editable", className)} data-testid={testId}>
      <div className="editable-value">{value.trim() === "" ? <p className="empty-words">{emptyWords}</p> : display}</div>
      <EditButton label={label} onClick={begin} />
    </div>
  );
}

/** A list field (options, what landed): one item per line when edited. `base`: the field as the card keeps it (null when it has none). */
export function EditableList({
  label,
  value,
  base,
  part,
  changedBy,
  updated,
  onSave,
  numbered,
  emptyWords,
  render
}: {
  label: string;
  value: string[];
  base?: unknown;
  part?: string;
  changedBy?: ChangedBy | undefined;
  updated: string;
  onSave: Save<string[]>;
  numbered: boolean;
  emptyWords: string;
  render: (item: string) => ReactNode;
}) {
  const edit = useEdit(updated, base === undefined ? value : base, onSave);
  const [draft, setDraft] = useState(value.join("\n"));
  const begunWith = useRef(value.join("\n"));
  useDraft(edit.editing, draft !== begunWith.current, label, part);
  const begin = (): void => {
    begunWith.current = value.join("\n");
    setDraft(value.join("\n"));
    edit.start();
  };
  const save = (): void => {
    void edit.commit(
      draft
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
    );
  };
  if (edit.editing) {
    const theirs = value.join("\n");
    return (
      <div className="editor">
        {edit.conflict ? (
          <ConflictNotice label={label} changedBy={changedBy} theirs={theirText(theirs)} mineEmpty={draft.trim() === "" || draft.trim() === theirs} busy={edit.busy} onKeepMine={save} onTakeTheirs={edit.takeTheirs} />
        ) : null}
        <GrowingText className="field-input" value={draft} onChange={setDraft} onKeyDown={editKeys(save, edit.cancel)} autoFocus aria-label={label} minRows={3} placeholder="One per line" />
        <EditorButtons busy={edit.busy} onSave={save} onCancel={edit.cancel} error={edit.error} />
      </div>
    );
  }
  return (
    <div className="editable">
      <div className="editable-value">
        {value.length === 0 ? (
          <p className="empty-words">{emptyWords}</p>
        ) : (
          <ol className={classes("field-list", numbered && "numbered")}>
            {value.map((item, index) => (
              <li key={`${index}-${item}`}>
                {numbered ? <span className="option-number">({index + 1})</span> : null}
                {render(item)}
              </li>
            ))}
          </ol>
        )}
      </div>
      <EditButton label={label} onClick={begin} />
    </div>
  );
}

export interface Decided {
  option: string;
  by: string;
  on: string;
}

/** The decision's `decided` (spec 5): which option, by whom, on which day. `base`: the field as the card keeps it (null when it has none). */
export function DecidedEditor({
  value,
  base,
  changedBy,
  options,
  people,
  person,
  updated,
  onSave,
  describe
}: {
  value: Decided | undefined;
  base: unknown;
  changedBy?: ChangedBy | undefined;
  options: string[];
  people: Array<{ id: string; name: string }>;
  person: string;
  updated: string;
  onSave: Save<Decided | null>;
  describe: (decided: Decided) => ReactNode;
}) {
  const edit = useEdit(updated, base, onSave);
  const today = new Date().toISOString().slice(0, 10);
  const [draft, setDraft] = useState<Decided>(value ?? { option: options[0] ?? "", by: person, on: today });
  const begunWith = useRef(JSON.stringify(draft));
  useDraft(edit.editing, JSON.stringify(draft) !== begunWith.current, "the decision", "fields.decided");
  const begin = (): void => {
    const start = value ?? { option: options[0] ?? "", by: person, on: today };
    begunWith.current = JSON.stringify(start);
    setDraft(start);
    edit.start();
  };
  const save = (): void => {
    void edit.commit({ ...draft, option: draft.option.trim() });
  };
  if (edit.editing) {
    const listed = options.includes(draft.option);
    return (
      <div className="editor decided-editor" onKeyDown={editKeys(save, edit.cancel)}>
        {edit.conflict ? (
          <ConflictNotice
            label="the decision"
            changedBy={changedBy}
            theirs={value ? describe(value) : <span className="empty-words">Not decided.</span>}
            mineEmpty={value !== undefined && value.option === draft.option.trim() && value.by === draft.by && value.on.slice(0, 10) === draft.on.slice(0, 10)}
            busy={edit.busy}
            onKeepMine={save}
            onTakeTheirs={edit.takeTheirs}
          />
        ) : null}
        <div className="decided-row">
          <label className="mini-field">
            <span>option</span>
            {options.length > 0 ? (
              <select className="field-input" value={listed ? draft.option : "__other"} onChange={(event) => setDraft({ ...draft, option: event.target.value === "__other" ? "" : event.target.value })}>
                {options.map((option, index) => (
                  <option key={option} value={option}>
                    ({index + 1}) {option.length > 60 ? `${option.slice(0, 59)}…` : option}
                  </option>
                ))}
                <option value="__other">another answer…</option>
              </select>
            ) : null}
            {!listed || options.length === 0 ? <input className="field-input" value={draft.option} onChange={(event) => setDraft({ ...draft, option: event.target.value })} placeholder="The answer" autoFocus /> : null}
          </label>
          <label className="mini-field">
            <span>by</span>
            <select className="field-input" value={draft.by} onChange={(event) => setDraft({ ...draft, by: event.target.value })}>
              {people.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
          <label className="mini-field">
            <span>on</span>
            <input className="field-input" type="date" value={draft.on.slice(0, 10)} onChange={(event) => setDraft({ ...draft, on: event.target.value })} />
          </label>
        </div>
        <EditorButtons busy={edit.busy} onSave={save} onCancel={edit.cancel} error={edit.error} saveWords="Record the decision" />
        {value ? (
          <button type="button" className="text-button danger" onClick={() => void edit.commit(null)}>
            Remove the decision
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="editable">
      <div className="editable-value">{value ? describe(value) : <p className="empty-words">Not decided yet.</p>}</div>
      {value ? (
        <EditButton label="the decision" onClick={begin} />
      ) : (
        <button type="button" className="secondary small" onClick={begin}>
          Record the decision
        </button>
      )}
    </div>
  );
}

/**
 * The task's size: S, M or L; a click sets it, a click on the one set clears it. The click is made on
 * the size shown (`base`, the field as the card keeps it): when someone else changed it meanwhile, the
 * click writes nothing and says so.
 */
export function SizePicker({ value, base, updated, onSave }: { value: string | undefined; base: unknown; updated: string; onSave: Save<string | null> }) {
  const [error, setError] = useState<string | null>(null);
  const pick = async (size: string): Promise<void> => {
    const answer = await onSave(value === size ? null : size, base, updated);
    setError(answer === null ? null : typeof answer === "string" ? answer : "Someone changed the size meanwhile: it shows theirs now. Pick again to change it.");
  };
  return (
    <div>
      <div className="segmented" role="group" aria-label="Size">
        {["S", "M", "L"].map((size) => (
          <button key={size} type="button" aria-pressed={value === size} className={classes(value === size && "on")} onClick={() => void pick(size)}>
            {size}
          </button>
        ))}
      </div>
      {error ? (
        <p className="refusal" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Tags as chips (spec 6.2), each removable, and one more added with Enter. A tag added or removed
 * overwrites nothing anyone else wrote: it is sent without the card's `updated`, and never refused
 * because something else on the card changed.
 */
export function TagEditor({
  tags,
  known,
  onAdd,
  onRemove,
  offerCodeLead = false
}: {
  tags: string[];
  known: string[];
  onAdd: (tag: string) => Promise<string | null>;
  onRemove: (tag: string) => Promise<string | null>;
  /** Show Send to CodeLead (or Take back): only on a board CodeLead takes part in, or for a card that carries its tag (model.tsx `offersCodeLead`). */
  offerCodeLead?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  useDraft(adding, draft.trim() !== "", "a new tag");
  const forCodeLead = tags.includes(FOR_CODELEAD_TAG);
  const toggleCodeLead = async (): Promise<void> => {
    if (sending) return;
    setSending(true);
    try {
      setError(await (forCodeLead ? onRemove : onAdd)(FOR_CODELEAD_TAG));
    } finally {
      setSending(false);
    }
  };
  const add = async (): Promise<void> => {
    const tag = draft.trim();
    if (tag === "") return;
    const refused = await onAdd(tag);
    setError(refused);
    if (!refused) {
      setDraft("");
      setAdding(false);
    }
  };
  return (
    <div className="tag-editor">
      {offerCodeLead ? (
        <button type="button" className="secondary small" disabled={sending} onClick={() => void toggleCodeLead()} title={forCodeLead ? "Remove for:codelead; keep the card in this column" : "Add for:codelead; keep the card in this column"}>
          {forCodeLead ? "Take back from CodeLead" : "Send to CodeLead"}
        </button>
      ) : null}
      {tags.map((tag) => (
        <span key={tag} className={classes("chip", tag.startsWith("repo:") && "chip-repo-plain", tag.startsWith("by:") && "chip-by", tag === FOR_CODELEAD_TAG && "chip-codelead")}>
          {tag === FOR_CODELEAD_TAG ? "CodeLead" : tag}
          <button type="button" className="chip-x" aria-label={`Remove the tag ${tag}`} title={`Remove ${tag}`} onClick={async () => setError(await onRemove(tag))}>
            <CloseIcon size={10} />
          </button>
        </span>
      ))}
      {adding ? (
        <span className="tag-add">
          <input
            className="field-input tag-input"
            list="pinboard-known-tags"
            value={draft}
            autoFocus
            placeholder="tag, or repo:name"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void add();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setAdding(false);
                setDraft("");
              }
            }}
            onBlur={() => {
              if (draft.trim() === "") setAdding(false);
            }}
            aria-label="New tag"
          />
          <datalist id="pinboard-known-tags">
            {known.map((tag) => (
              <option key={tag} value={tag} />
            ))}
          </datalist>
        </span>
      ) : (
        <button type="button" className="chip chip-add" onClick={() => setAdding(true)} aria-label="Add a tag">
          <PlusIcon size={11} /> tag
        </button>
      )}
      {error ? (
        <p className="refusal" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
