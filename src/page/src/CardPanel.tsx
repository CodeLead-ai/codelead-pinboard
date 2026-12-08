import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import type { BoardPayload, CardBaseInput, CardChangesInput, CardColor, CardDetail, EventItem, WritePayload } from "../../server/contract.js";
import type { Refused } from "./api.js";
import { AttachDialog, AttachmentAdder, AttachmentTiles, DropTarget, hostOf, PasteHint, useAttachments } from "./Attachments.js";
import {
  DecidedEditor,
  DraftsContext,
  EditableList,
  EditableText,
  GrowingText,
  PreviewModes,
  PreviewPane,
  SizePicker,
  TagEditor,
  useDraft,
  usePreviewMode,
  type ChangedBy,
  type Decided,
  type DraftReport,
  type Drafts,
  type Save,
  type SaveAnswer
} from "./Editors.js";
import { ActivityIcon, ArchiveIcon, ChevronDown, ChevronLeft, CloseIcon, TypeChip } from "./icons.js";
import { Markdown } from "./Markdown.js";
import { ago, claimLine, classes, clock, columnName, FIELD_LABELS, hasReadyFields, isAgent, LIST_FIELDS, offersCodeLead, MARKDOWN_FIELDS, participantName, plural, readyFieldNames, RELATION_WORDS, type ReadyRefusal } from "./model.js";
import { ReadyCheck, ReadyFields, type ReadyAnswer } from "./Ready.js";

/** A decision's ask is shown at the top of its panel, not among the decision's other fields. */
const ASK = "ask";

export interface PanelActions {
  /**
   * A change that only adds or removes (a tag, a relation, an attachment): it overwrites nothing anyone
   * else wrote, so it is sent without the card's `updated` and is never refused because the card
   * changed meanwhile; the words of a refusal.
   */
  update: (id: string, changes: CardChangesInput) => Promise<string | null>;
  /**
   * A change of parts of the card (its title, its description, a field, its type…), with what the
   * person read of each (`base`): written unless someone else changed one of those parts meanwhile
   * (`conflict`; the card is read again first), whatever else changed on the card.
   */
  save: (id: string, changes: CardChangesInput, base: CardBaseInput, expectUpdated: string) => Promise<SaveAnswer>;
  /** A write of the card's attachments (a link, a copy, an upload): applied to the page, or the refusal with its code (a copy's guard, its size). */
  write: (id: string, work: () => Promise<WritePayload>) => Promise<Refused | null>;
  /** Shows a refusal of a one-click action (no editor around it to show it in). */
  say: (words: string) => void;
  /** Says what happened when it is no refusal (a file shown in its folder rather than opened). */
  tell: (words: string) => void;
  /** A comment (appended: never stale), or a comment and a move in one step from `column`, the column the person saw the card in. */
  comment: (id: string, body: string, moveTo?: string, column?: string) => Promise<string | null>;
  /** A move from `column`, the column the person saw the card in: refused only when the card is in another one now. */
  move: (id: string, to: string, column: string) => Promise<string | null>;
  archive: (id: string) => void;
  /** Brings an archived card back to the board (its column), as the person. */
  unarchive: (id: string) => void;
  /** The Ready check's "Save and move to Ready": writes the changed fields (each with its base), then moves the card. */
  makeReady: (id: string, fields: Record<string, unknown>, base: Record<string, unknown>) => Promise<ReadyAnswer>;
  /** Puts away the Ready check of a card ("Not now"). */
  dismissReady: (id: string) => void;
  openRelated: (id: string) => void;
  back: () => void;
  crumb: (index: number) => void;
  close: () => void;
  /**
   * How the page reads, at the moment it would close the card, the words of the panel's editors that
   * hold text not saved (it asks once before closing on them); null once the panel is gone.
   */
  drafts: (id: string, unsaved: (() => string[]) | null) => void;
}

/** The words of the parts a refusal names ("the type", "the colour", "the field size"). */
function partWords(parts: string[]): string {
  const words = parts.map((part) => (part === "color" ? "the colour" : part === "fields.ask" ? "the ask" : part.startsWith("fields.") ? `the field ${part.slice(7)}` : `the ${part}`));
  return words.length <= 1 ? (words[0] ?? "it") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]!}`;
}

export interface CardPanelProps {
  board: BoardPayload;
  id: string;
  detail: CardDetail | undefined;
  error: string | undefined;
  /** How far below the top of the stack this panel is (0: the top, the one in use). */
  below: number;
  crumbs: Array<{ id: string; title: string }>;
  cards: ReadonlySet<string>;
  knownTags: string[];
  now: number;
  /** Scroll to the thread once loaded (opened from a notification about a comment). */
  toThread: boolean;
  onThreadShown: () => void;
  actions: PanelActions;
  /** A move of this card to Ready that the board refused: the check shows beside the card, with what to fill in. */
  readyRefusal?: ReadyRefusal | undefined;
}

function Section({ title, children, aside, testId }: { title: ReactNode; children: ReactNode; aside?: ReactNode; testId?: string }) {
  return (
    <section className="panel-section" data-testid={testId}>
      <div className="section-head">
        <h3>{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function textOf(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function listOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(textOf);
  if (value === undefined || value === null || value === "") return [];
  return [textOf(value)];
}

function decidedOf(value: unknown): Decided | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return typeof value === "string" && value !== "" ? { option: value, by: "", on: "" } : undefined;
  const entry = value as Record<string, unknown>;
  return { option: textOf(entry.option), by: textOf(entry.by), on: textOf(entry.on) };
}

/** The card (spec 6.2): a panel over the board, in reading order, every field edited on its own. */
export function CardPanel({ board, id, detail, error, below, crumbs, cards, knownTags, now, toThread, onThreadShown, actions, readyRefusal }: CardPanelProps) {
  const top = below === 0;
  const threadRef = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const aside = useRef<HTMLElement>(null);
  // The host's bridge (a desktop app's), read once: its preload runs before the page.
  const host = useMemo(() => hostOf(), []);
  const attaching = useAttachments({ id, top, host, actions: { write: actions.write, say: actions.say, tell: actions.tell }, panel: aside });

  useEffect(() => {
    if (!toThread || !detail) return;
    threadRef.current?.scrollIntoView({ block: "start" });
    onThreadShown();
  }, [toThread, detail, onThreadShown]);

  useEffect(() => {
    if (top) scroller.current?.focus({ preventScroll: true });
  }, [top, id]);

  // The panel's open editors (DraftsContext): the page asks before it closes the card on text not saved
  // (reading each editor as it is at that moment), and an open editor stays on screen whatever the card
  // becomes meanwhile (another type, out of Ready).
  const [drafts, setDrafts] = useState<Record<string, DraftReport>>({});
  const watched = useRef(new Map<string, () => DraftReport | null>());
  const keeper: Drafts = useMemo(
    () => ({
      watch: (editor, read) => {
        watched.current.set(editor, read);
        return () => {
          watched.current.delete(editor);
        };
      },
      report: (editor, entry) => {
        setDrafts((previous) => {
          const had = previous[editor];
          if (entry === null) {
            if (!had) return previous;
            const { [editor]: _gone, ...rest } = previous;
            return rest;
          }
          if (had && had.label === entry.label && had.dirty === entry.dirty && had.part === entry.part) return previous;
          return { ...previous, [editor]: entry };
        });
      }
    }),
    []
  );
  const tellDrafts = useRef(actions.drafts);
  tellDrafts.current = actions.drafts;
  useEffect(() => {
    tellDrafts.current(id, () => [...watched.current.values()].flatMap((read) => {
      const draft = read();
      return draft?.dirty ? [draft.label] : [];
    }));
    return () => tellDrafts.current(id, null);
  }, [id]);
  const open = new Set(Object.values(drafts).flatMap((entry) => (entry.part !== undefined ? [entry.part] : [])));

  const card = detail?.card;
  const lastColumn = board.columns[board.columns.length - 1]?.id;
  const type = card?.type ?? "";
  const typed = board.typeFields[type] ?? [];
  const readyNames = readyFieldNames(board);
  // An editor that is open keeps its field on screen when the card's type changes meanwhile.
  const isDecision = typed.includes(ASK) || open.has(`fields.${ASK}`);
  const heldFields = [...open].filter((part) => part.startsWith("fields.")).map((part) => part.slice("fields.".length)).filter((name) => name !== ASK && !typed.includes(name) && !readyNames.includes(name));
  const shownFields = [...typed.filter((name) => name !== ASK), ...heldFields];
  // Fields the card keeps from another type (an idea that became a task keeps its hypothesis); the Ready fields have a section of their own.
  const otherFields = card ? Object.keys(card.fields).filter((name) => !typed.includes(name) && !readyNames.includes(name) && !heldFields.includes(name)) : [];
  const inReady = card !== undefined && board.ready.column !== undefined && card.column === board.ready.column;
  const readyHeld = readyNames.some((name) => open.has(`fields.${name}`));
  const ask = card ? textOf(card.fields[ASK]) : "";
  const markdown = (text: string, className?: string): ReactNode => (
    <Markdown text={text} mentions={detail?.mentions} cards={cards} onOpenCard={actions.openRelated} {...(className ? { className } : {})} />
  );
  /** A description: where a mention addresses a participant, it shows as their chip. */
  const addressing = (text: string): ReactNode => (
    <Markdown text={text} mentions={detail?.mentions} cards={cards} participants={board.participants} viewer={board.person.id} onOpenCard={actions.openRelated} />
  );
  /** A field's save: the value (an empty one removes the field) and the field as the editor began from it (null: the card had none). */
  const saveField =
    (name: string): Save<unknown> =>
    (value, base, expectUpdated) =>
      actions.save(id, { fields: { [name]: value === "" ? null : value } }, { fields: { [name]: base ?? null } }, expectUpdated);
  /**
   * Who changed a part last, as the card's events say it, for the notice of a conflict. The events name
   * a type's other fields together ("fields"), so for those (and for a change without an event) the
   * notice says "Someone".
   */
  const changedBy = (part: string): ChangedBy | undefined => {
    const name = part === `fields.${ASK}` ? ASK : part.startsWith("fields.") ? undefined : part;
    if (!detail || name === undefined) return undefined;
    const event = detail.activity.find((entry) => entry.kind === "item.updated" && Array.isArray(entry.data?.fields) && (entry.data.fields as unknown[]).includes(name));
    if (!event || event.by === "unknown") return undefined;
    return { who: event.by === board.person.id ? "You (in another window)" : event.byName, at: `at ${clock(event.at, now)}` };
  };
  /** A one-click change of a part (the type, the colour, a field taken off), made on what the panel shows: a refusal, or a change someone made meanwhile, goes to the message bar. */
  const act = async (changes: CardChangesInput, base: CardBaseInput): Promise<void> => {
    if (!card) return;
    const answer = await actions.save(id, changes, base, card.updated);
    if (answer === null) return;
    actions.say(typeof answer === "string" ? answer : `Someone changed ${partWords(answer.conflict)} of #${id} meanwhile, so nothing was written; the card shows theirs now.`);
  };
  /** A one-click change that only removes (a relation, an attachment): its refusal, if any, goes to the message bar. */
  const take = async (changes: CardChangesInput): Promise<void> => {
    const refused = await actions.update(id, changes);
    if (refused) actions.say(refused);
  };

  return (
    <DraftsContext.Provider value={keeper}>
    <aside
      className={classes("panel", top && "panel-top", attaching.dragging && "panel-dragging")}
      style={{ ["--below" as string]: below }}
      aria-label={card ? `Card #${id}: ${card.title}` : `Card #${id}`}
      inert={!top}
      data-testid={top ? "panel" : "panel-below"}
      data-card={id}
      ref={aside}
      {...(card ? attaching.dropHandlers : {})}
    >
      {attaching.dragging ? <DropTarget id={id} host={host} /> : null}
      {top && card ? <AttachDialog attaching={attaching} /> : null}
      <div className="panel-scroll" ref={scroller} tabIndex={-1}>
        {top ? <PasteHint attaching={attaching} scroller={scroller} /> : null}
        <div className="panel-bar">
          {crumbs.length > 1 ? (
            <nav className="crumbs" aria-label="The cards open on top of each other">
              <button type="button" className="back" onClick={actions.back} title="Back to the card below (Esc)">
                <ChevronLeft size={14} /> Back
              </button>
              {crumbs.map((crumb, index) =>
                index < crumbs.length - 1 ? (
                  <span key={crumb.id} className="crumb">
                    <button type="button" onClick={() => actions.crumb(index)}>
                      #{crumb.id} {crumb.title}
                    </button>
                    <span className="crumb-sep" aria-hidden="true">
                      ›
                    </span>
                  </span>
                ) : (
                  <span key={crumb.id} className="crumb crumb-here" aria-current="page">
                    #{crumb.id}
                  </span>
                )
              )}
            </nav>
          ) : null}
          <div className="panel-controls">
            {card ? (
              <>
                <label className="select select-small type-select" title="The card's type">
                  <TypeChip type={card.type} types={board.types} size={12} small />
                  <select value={card.type} onChange={(event) => void act({ type: event.target.value }, { type: card.type })} aria-label="Type" data-testid="panel-type">
                    {board.types.map((entry) => (
                      <option key={entry} value={entry}>
                        {entry}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={12} className="select-chevron" />
                </label>
                <span className="panel-id">#{id}</span>
                <label className="select select-small column-select" title="Move the card: it moves behind the panel (m)">
                  <select value={card.column} onChange={(event) => void actions.move(id, event.target.value, card.column)} aria-label="Column" data-testid="panel-column">
                    {board.columns.map((column) => (
                      <option key={column.id} value={column.id}>
                        {column.name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown size={12} className="select-chevron" />
                </label>
              </>
            ) : (
              <span className="panel-id">#{id}</span>
            )}
            <span className="grow" />
            {card && card.column === lastColumn && !card.archived ? (
              <button type="button" className="secondary small" onClick={() => actions.archive(id)} title="Archive: it leaves the board and stays in its file" data-testid="archive">
                <ArchiveIcon size={14} /> Archive
              </button>
            ) : null}
            <button type="button" className="icon-button" onClick={actions.close} aria-label="Close the card" title="Close (Esc closes the top card)" data-testid="panel-close">
              <CloseIcon size={16} />
            </button>
          </div>
        </div>

        {!card ? (
          <div className="panel-body">{error ? <p className="refusal">{error}</p> : <p className="loading">Reading card #{id}…</p>}</div>
        ) : (
          <div className="panel-body">
            <TagEditor
              tags={card.tags}
              offerCodeLead={offersCodeLead(board, card.tags)}
              known={knownTags.filter((tag) => !card.tags.includes(tag))}
              onAdd={(tag) => actions.update(id, { addTags: [tag] })}
              onRemove={(tag) => actions.update(id, { removeTags: [tag] })}
            />
            <ColorPicker colors={board.colors} value={card.color} onPick={(color) => act({ color }, { color: card.color ?? null })} />

            <EditableText
              label="the title"
              value={card.title}
              part="title"
              changedBy={changedBy("title")}
              updated={card.updated}
              onSave={(value, base, expectUpdated) => actions.save(id, { title: value }, { title: String(base) }, expectUpdated)}
              display={<h1 className="panel-title">{card.title}</h1>}
              emptyWords="No title."
              className="title-edit"
              testId="panel-title"
            />

            {isDecision ? (
              <section className={classes("ask-block", ask === "" && "ask-block-missing")} data-testid="panel-ask" aria-label="The decision asked of you">
                <div className="ask-label">Asked of you</div>
                <EditableText
                  label="the ask"
                  value={ask}
                  base={card.fields[ASK] ?? null}
                  part={`fields.${ASK}`}
                  changedBy={changedBy(`fields.${ASK}`)}
                  updated={card.updated}
                  multiline
                  minRows={3}
                  onSave={(value, base, expectUpdated) => actions.save(id, { fields: { [ASK]: value.trim() === "" ? null : value } }, { fields: { [ASK]: base ?? null } }, expectUpdated)}
                  display={markdown(ask, "ask-text")}
                  preview={(draft) => markdown(draft, "ask-text")}
                  emptyWords="Ask not written yet: in one to three sentences, what is decided, the options and the recommendation."
                  testId="panel-ask-text"
                />
              </section>
            ) : null}

            {readyRefusal ? (
              // No key from the refusal's words: a new refusal changes the words and the marks, never what the person typed.
              <ReadyCheck board={board} fields={card.fields} refusal={readyRefusal} onSave={(fields, base) => actions.makeReady(id, fields, base)} onDismiss={() => actions.dismissReady(id)} />
            ) : null}

            <dl className="front-matter" aria-label="The card's front matter">
              <div>
                <dt>Author</dt>
                <dd>
                  {participantName(board, card.author)}
                  {isAgent(board, card.author) ? <span className="badge">agent</span> : null}
                </dd>
              </div>
              <div>
                <dt>Created</dt>
                <dd>
                  <time dateTime={card.created} title={card.created}>
                    {clock(card.created, now)}
                  </time>
                </dd>
              </div>
              <div>
                <dt>Updated</dt>
                <dd>
                  <time dateTime={card.updated} title={card.updated}>
                    {ago(card.updated, now)}
                  </time>
                </dd>
              </div>
              {card.claim ? (
                <div className="wide" data-testid="panel-claim">
                  <dt>Held by</dt>
                  <dd>
                    {participantName(board, card.claim.by)}
                    {" · "}
                    <time dateTime={card.claim.until} title={card.claim.until}>
                      {claimLine(board, card.claim, now).ranOut ? `its claim ran out at ${clock(card.claim.until, now)}` : `until ${clock(card.claim.until, now)}`}
                    </time>
                  </dd>
                </div>
              ) : null}
              {card.schedule ? (
                <div className="wide" data-testid="panel-schedule">
                  <dt>Made</dt>
                  <dd>
                    by the schedule <b>{card.schedule.name}</b>, {participantName(board, card.schedule.by)}'s ask{" · due "}
                    <time dateTime={card.schedule.due} title={card.schedule.due}>
                      {clock(card.schedule.due, now)}
                    </time>
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>Status</dt>
                <dd>
                  <EditableText
                    label="the status"
                    value={card.status ?? ""}
                    base={card.status ?? null}
                    part="status"
                    changedBy={changedBy("status")}
                    updated={card.updated}
                    onSave={(value, base, expectUpdated) => actions.save(id, { status: value.trim() === "" ? null : value }, { status: typeof base === "string" ? base : null }, expectUpdated)}
                    display={<span>{card.status}</span>}
                    emptyWords="—"
                  />
                </dd>
              </div>
              {card.session ? (
                <div className="wide">
                  <dt>Session</dt>
                  <dd className="mono" title="The agent session the card came from">
                    {card.session}
                  </dd>
                </div>
              ) : null}
              <div className="wide">
                <dt>File</dt>
                <dd className="mono">{card.file}</dd>
              </div>
              {Object.entries(card.extra).map(([key, value]) => (
                <div key={key} className="wide">
                  <dt>{key}</dt>
                  <dd className="mono">{textOf(value)}</dd>
                </div>
              ))}
            </dl>

            {detail.problems.length > 0 ? (
              <p className="banner banner-warn" role="alert">
                This card's file has problems, so writes to it are refused until they are fixed: {detail.problems.join("; ")}. `{board.command} validate` lists them.
              </p>
            ) : null}
            {card.archived ? (
              <p className="banner banner-archived">
                Archived {clock(card.archived, now)}: off the board, kept in its file.{" "}
                <button type="button" className="text-button" onClick={() => actions.unarchive(id)} data-testid="unarchive">
                  Bring it back to the board
                </button>
              </p>
            ) : null}

            <Section title="Description" testId="panel-description">
              <EditableText
                label="the description"
                value={card.description}
                part="description"
                changedBy={changedBy("description")}
                updated={card.updated}
                multiline
                onSave={(value, base, expectUpdated) => actions.save(id, { description: value }, { description: String(base) }, expectUpdated)}
                display={addressing(card.description)}
                preview={(draft) => addressing(draft)}
                emptyWords="No description yet."
                mentions={board.participants}
                viewer={board.person.id}
              />
            </Section>

            {shownFields.length > 0 || otherFields.length > 0 ? (
              <Section title={type.charAt(0).toUpperCase() + type.slice(1)} testId="panel-fields">
                <div className="fields">
                  {shownFields.map((name) => {
                    const value = card.fields[name];
                    const label = FIELD_LABELS[name] ?? name;
                    let editor: ReactNode;
                    if (name === "decided") {
                      editor = (
                        <DecidedEditor
                          value={decidedOf(value)}
                          base={value ?? null}
                          options={listOf(card.fields.options)}
                          people={board.participants}
                          person={board.person.id}
                          updated={card.updated}
                          onSave={saveField("decided")}
                          describe={(decided) => (
                            <p className="decided">
                              <b>{decided.option}</b>
                              {decided.by ? ` · by ${participantName(board, decided.by)}` : ""}
                              {decided.on ? ` · on ${decided.on}` : ""}
                            </p>
                          )}
                        />
                      );
                    } else if (name === "size") {
                      editor = <SizePicker value={textOf(value) || undefined} base={value ?? null} updated={card.updated} onSave={saveField("size")} />;
                    } else if (LIST_FIELDS.has(name)) {
                      editor = (
                        <EditableList
                          label={label.toLowerCase()}
                          value={listOf(value)}
                          base={value ?? null}
                          part={`fields.${name}`}
                          changedBy={changedBy(`fields.${name}`)}
                          updated={card.updated}
                          numbered={name === "options"}
                          onSave={(items, base, expectUpdated) => saveField(name)(items.length === 0 ? null : items, base, expectUpdated)}
                          emptyWords={name === "options" ? "No options listed." : "Nothing landed yet."}
                          render={(item) => <Markdown text={item} mentions={detail.mentions} cards={cards} onOpenCard={actions.openRelated} className="md-inline" />}
                        />
                      );
                    } else {
                      const multiline = MARKDOWN_FIELDS.has(name);
                      editor = (
                        <EditableText
                          label={label.toLowerCase()}
                          value={textOf(value)}
                          base={value ?? null}
                          part={`fields.${name}`}
                          changedBy={changedBy(`fields.${name}`)}
                          updated={card.updated}
                          multiline={multiline}
                          onSave={saveField(name)}
                          display={multiline ? markdown(textOf(value)) : <p>{textOf(value)}</p>}
                          {...(multiline ? { preview: (draft: string) => markdown(draft) } : {})}
                          emptyWords="—"
                        />
                      );
                    }
                    return (
                      <div key={name} className="field-row">
                        <div className="field-name">{label}</div>
                        <div className="field-value">{editor}</div>
                      </div>
                    );
                  })}
                  {otherFields.map((name) => (
                    <div key={name} className="field-row field-other">
                      <div className="field-name" title={`Not a field of ${/^[aeiou]/i.test(type) ? "an" : "a"} ${type}; the card keeps it from before.`}>
                        {FIELD_LABELS[name] ?? name}
                      </div>
                      <div className="field-value editable">
                        <div className="editable-value">
                          <p className="mono">{listOf(card.fields[name]).join(" · ")}</p>
                        </div>
                        <button
                          type="button"
                          className="chip-x"
                          aria-label={`Remove the field ${name}`}
                          title="Remove this field"
                          onClick={() => void act({ fields: { [name]: null } }, { fields: { [name]: card.fields[name] ?? null } })}
                        >
                          <CloseIcon size={10} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            ) : null}

            {(!readyRefusal && (inReady || hasReadyFields(board, card.fields))) || readyHeld ? (
              <ReadyFields board={board} fields={card.fields} updated={card.updated} shownElsewhere={shownFields} inReady={inReady} onSave={saveField} changedBy={changedBy} />
            ) : null}

            <div className="panel-pair">
              <Section title={`Related (${detail.relations.length})`} testId="panel-related">
                {detail.relations.length === 0 ? <p className="empty-words">No related cards.</p> : null}
                <ul className="relations">
                  {detail.relations.map((relation) => (
                    <li key={`${relation.kind}-${String(relation.to)}-${String(relation.statedBy)}`}>
                      <span className="rel-kind">{RELATION_WORDS[relation.kind] ?? relation.kind}</span>
                      <button type="button" className="rel-card" onClick={() => actions.openRelated(String(relation.to))} disabled={relation.title === undefined} title={relation.title ? "Open it on top" : "Not on the board"}>
                        {relation.type ? <TypeChip type={relation.type} types={board.types} size={11} small /> : null}
                        <span className="rel-id">#{String(relation.to)}</span>
                        <span className="rel-title">{relation.title ?? "not on the board"}</span>
                      </button>
                      <span className="rel-column">{relation.archived ? "archived" : relation.column ? columnName(board, relation.column) : ""}</span>
                      {relation.own ? (
                        <button type="button" className="chip-x" aria-label={`Remove the relation ${relation.kind} #${String(relation.to)}`} title="Remove the relation" onClick={() => void take({ removeRelations: [{ kind: relation.kind, to: relation.to }] })}>
                          <CloseIcon size={10} />
                        </button>
                      ) : (
                        <span className="rel-stated" title={`Card #${String(relation.statedBy)} states this relation; it is changed there.`}>
                          stated by #{String(relation.statedBy)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <RelationAdder board={board} id={id} kinds={board.relationKinds} onAdd={(kind, to) => actions.update(id, { addRelations: [{ kind, to }] })} />
              </Section>

              <Section title={`Attachments (${detail.attachments.length})`} testId="panel-attachments">
                <AttachmentTiles
                  cardId={id}
                  attachments={detail.attachments}
                  host={host}
                  onRemove={(attachment) => void take({ removeAttachments: [{ path: attachment.path, ...(attachment.lines ? { lines: attachment.lines } : {}) }] })}
                  onCopy={(attachment) => void attaching.copyLink(attachment)}
                  say={actions.say}
                  tell={actions.tell}
                />
                <AttachmentAdder
                  host={host}
                  onTyped={(path, lines) => actions.update(id, { addAttachments: [{ path, ...(lines ? { lines } : {}) }] })}
                  onPaths={attaching.attachPaths}
                  onFiles={attaching.attachFiles}
                />
              </Section>
            </div>

            <div ref={threadRef} className="thread-anchor" />
            <Section title={`Thread (${card.thread.length})`} testId="panel-thread">
              {card.thread.length === 0 ? <p className="empty-words">No comments yet. Write the first one below; an agent sees it on its next check.</p> : null}
              <ol className="thread">
                {threadItems(card.thread, detail.activity).map((item, index) => {
                  if (item.event) {
                    // A claim's event, in plain words, where it happened among the comments.
                    const event = item.event;
                    return (
                      <li key={`event-${event.position ?? index}`} className="thread-event" data-testid="thread-event">
                        <b>{event.byName}</b> {event.text}
                        <time dateTime={event.at} title={event.at}>
                          {clock(event.at, now)}
                        </time>
                      </li>
                    );
                  }
                  const comment = item.comment!;
                  const agent = isAgent(board, comment.author);
                  const name = participantName(board, comment.author);
                  return (
                    <li key={`${comment.at}-${index}`} className={classes("comment", agent && "comment-agent")} data-testid="comment">
                      <div className="comment-head">
                        <span className={classes("avatar", agent ? "avatar-agent" : "avatar-person")} aria-hidden="true">
                          {name.charAt(0).toUpperCase()}
                        </span>
                        <b className="comment-who">{name}</b>
                        {agent ? <span className="badge">agent</span> : null}
                        <time dateTime={comment.at} title={comment.at}>
                          {clock(comment.at, now)}
                        </time>
                      </div>
                      <Markdown
                        text={comment.body}
                        mentions={detail.mentions}
                        cards={cards}
                        participants={board.participants}
                        viewer={board.person.id}
                        onOpenCard={actions.openRelated}
                        className="comment-body"
                      />
                    </li>
                  );
                })}
              </ol>
              <Reply
                board={board}
                column={card.column}
                onSend={(body, moveTo) => actions.comment(id, body, moveTo, card.column)}
                preview={(draft) => (
                  <Markdown text={draft} mentions={detail.mentions} cards={cards} participants={board.participants} viewer={board.person.id} onOpenCard={actions.openRelated} className="comment-body" />
                )}
              />
            </Section>

            <details className="panel-more" data-testid="panel-activity">
              <summary>
                <ActivityIcon size={14} /> Activity ({plural(detail.activity.length, "event")})
              </summary>
              <ol className="activity">
                {detail.activity.map((event, index) => (
                  <li key={`${event.position ?? index}`}>
                    <b className={event.by === "unknown" ? "note-unknown" : undefined}>{event.byName}</b> {event.text}
                    <time dateTime={event.at} title={event.at}>
                      {clock(event.at, now)}
                    </time>
                  </li>
                ))}
              </ol>
            </details>
          </div>
        )}
      </div>
    </aside>
    </DraftsContext.Provider>
  );
}

/**
 * The thread as the panel shows it: the comments, and between them the events of the card's claims
 * (given from Ready, renewed, given back, ran out, ended) and of the schedule that made it (put it in
 * Ready; due again while it was open), each where it happened; a comment written in the same second as
 * an event comes first (a release's reason, then the release).
 */
function threadItems(thread: Array<{ author: string; at: string; body: string }>, activity: EventItem[]): Array<{ comment?: { author: string; at: string; body: string }; event?: EventItem }> {
  const events = activity.filter((event) => event.kind.startsWith("claim.") || event.kind.startsWith("schedule.")).reverse();
  const items: Array<{ comment?: { author: string; at: string; body: string }; event?: EventItem }> = [];
  let next = 0;
  for (const comment of thread) {
    while (next < events.length && Date.parse(events[next]!.at) < Date.parse(comment.at)) items.push({ event: events[next++]! });
    items.push({ comment });
  }
  while (next < events.length) items.push({ event: events[next++]! });
  return items;
}

/**
 * The reply box (spec 6.2): Comment, or Comment & move in one step ("answered, to Done"). The comment is seen rendered while it is
 * written, alone or side by side, as the description is (card #284), with the thread's own renderer.
 */
function Reply({
  board,
  column,
  onSend,
  preview
}: {
  board: BoardPayload;
  column: string;
  onSend: (body: string, moveTo?: string) => Promise<string | null>;
  /** Renders the draft as the thread will show it. */
  preview: (draft: string) => ReactNode;
}) {
  const [text, setText] = useState("");
  const [mode, choose] = usePreviewMode();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useDraft(text.trim() !== "", text.trim() !== "", "your comment");
  useEffect(() => {
    if (!menu) return;
    const away = (event: PointerEvent): void => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenu(false);
    };
    // Esc closes the menu, not the card.
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", escape, true);
    };
  }, [menu]);
  const send = async (moveTo?: string): Promise<void> => {
    if (text.trim() === "" || busy) return;
    setBusy(true);
    const refused = await onSend(text, moveTo);
    setBusy(false);
    setMenu(false);
    if (refused) setError(refused);
    else {
      setText("");
      setError(null);
    }
  };
  const empty = text.trim() === "";
  const sendKeys = (event: { key: string; metaKey: boolean; ctrlKey: boolean; preventDefault: () => void }): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  };
  return (
    <div className={classes("reply", `editor-${mode}`)} data-testid="reply" onKeyDown={mode === "preview" ? sendKeys : undefined}>
      <PreviewModes shown={mode} onChoose={choose} testId="reply-preview" />
      <div className="editor-panes">
        <GrowingText
          className={classes("field-input", mode === "preview" && "pane-hidden")}
          value={text}
          onChange={setText}
          minRows={3}
          maxRows={14}
          placeholder="Write a comment (markdown); type @ to address someone…"
          aria-label="Write a comment"
          mentions={board.participants}
          viewer={board.person.id}
          hidden={mode === "preview"}
          onKeyDown={sendKeys}
          data-testid="reply-text"
        />
        {mode !== "write" ? <PreviewPane draft={text} preview={preview} testId="reply-preview" /> : null}
      </div>
      {error ? (
        <p className="refusal" role="alert">
          {error}
        </p>
      ) : null}
      <div className="reply-actions">
        <span className="hint">Markdown · ⌘↵ sends</span>
        <span className="grow" />
        <button type="button" className="primary" onClick={() => void send()} disabled={empty || busy} data-testid="reply-send">
          Comment
        </button>
        <div className="split" ref={menuRef}>
          <button type="button" className="secondary" onClick={() => setMenu(!menu)} disabled={empty || busy} aria-expanded={menu} aria-haspopup="menu" data-testid="reply-move">
            Comment &amp; move <ChevronDown size={13} />
          </button>
          {menu ? (
            <div className="popover move-menu" role="menu">
              <div className="popover-title">Comment, then move to</div>
              {board.columns
                .filter((entry) => entry.id !== column)
                .map((entry) => (
                  <button key={entry.id} type="button" role="menuitem" className="move-option" onClick={() => void send(entry.id)}>
                    {entry.name}
                  </button>
                ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * The person's colour mark (below the tags): five swatches of the "Matte Rainbow" palette and none.
 * The one the card carries is ringed; it shows on the card's tile as a small circle.
 */
function ColorPicker({ colors, value, onPick }: { colors: CardColor[]; value: string | undefined; onPick: (color: string | null) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const pick = async (color: string | null): Promise<void> => {
    if (busy || (color ?? undefined) === value) return;
    setBusy(true);
    await onPick(color);
    setBusy(false);
  };
  const current = colors.find((color) => color.hex === value);
  return (
    <div className="color-row" role="group" aria-label="The card's colour" data-testid="panel-colors">
      <span className="color-label">Colour</span>
      {colors.map((color) => (
        <button
          key={color.hex}
          type="button"
          className={classes("swatch", value === color.hex && "on")}
          style={{ "--swatch": color.hex } as CSSProperties}
          aria-pressed={value === color.hex}
          aria-label={color.name}
          title={value === color.hex ? `Marked ${color.name}` : `Mark it ${color.name}`}
          onClick={() => void pick(color.hex)}
          data-color={color.hex}
        />
      ))}
      <button type="button" className={classes("swatch", "swatch-none", value === undefined && "on")} aria-pressed={value === undefined} aria-label="no colour" title="No colour" onClick={() => void pick(null)} data-color="none" />
      <span className="color-name" aria-live="polite">
        {current ? current.name : value ? value : "none"}
      </span>
    </div>
  );
}

function RelationAdder({ board, id, kinds, onAdd }: { board: BoardPayload; id: string; kinds: string[]; onAdd: (kind: string, to: string | number) => Promise<string | null> }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState("related");
  const [target, setTarget] = useState("");
  const [error, setError] = useState<string | null>(null);
  useDraft(open, target.trim() !== "", "a related card");
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const match = /^#?(\d+|[A-Za-z0-9][A-Za-z0-9._-]*)/.exec(target.trim());
    if (!match) {
      setError("Name the card by its number, like 42.");
      return;
    }
    const to = /^\d+$/.test(match[1]!) ? Number(match[1]) : match[1]!;
    const refused = await onAdd(kind, to);
    setError(refused);
    if (!refused) {
      setTarget("");
      setOpen(false);
    }
  };
  if (!open) {
    return (
      <button type="button" className="text-button add-line" onClick={() => setOpen(true)}>
        + Relate a card
      </button>
    );
  }
  return (
    <form
      className="adder"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <label className="select select-small">
        <select value={kind} onChange={(event) => setKind(event.target.value)} aria-label="Kind of relation">
          {kinds.map((entry) => (
            <option key={entry} value={entry}>
              {RELATION_WORDS[entry] ?? entry}
            </option>
          ))}
        </select>
      </label>
      <input className="field-input" list={`cards-for-${id}`} value={target} onChange={(event) => setTarget(event.target.value)} placeholder="card number" autoFocus aria-label="The card to relate" />
      <datalist id={`cards-for-${id}`}>
        {board.cards
          .filter((entry) => String(entry.id) !== id && entry.archived === undefined)
          .map((entry) => (
            <option key={String(entry.id)} value={`${String(entry.id)} ${entry.title}`} />
          ))}
      </datalist>
      <button type="submit" className="secondary small">
        Relate
      </button>
      {error ? (
        <p className="refusal" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
