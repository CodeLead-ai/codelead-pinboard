import type { YamlMap, YamlValue } from "./yaml.js";

/** The value of `schema` in every board.json this core reads and writes. */
export const BOARD_SCHEMA = "codelead.board/1";

/** Where a new board goes in a repository, unless a host names its own folder (`BoardHost.folder`). */
export const NEW_BOARD_FOLDER = "docs/pinboard";

/** Where boards were made before `docs/pinboard`: such a board is still found there, and nothing in it is moved. */
export const EARLIER_BOARD_FOLDER = "docs/codelead/board";

/** Every folder a board is looked for in, in a repository, in this order (a host's own folder goes first: `boardFolders`). */
export const BOARD_FOLDERS: readonly string[] = [NEW_BOARD_FOLDER, EARLIER_BOARD_FOLDER];

/** The words a person types for the board's commands when no host names its own: the package's bin. */
export const PACKAGE_COMMAND = "pinboard";

export interface BoardColumn {
  id: string;
  name: string;
  /** `"person"`: only a person moves cards into this column. */
  owner?: "person";
  limit?: number;
  [key: string]: unknown;
}

export interface Participant {
  id: string;
  kind: "person" | "agent";
  name: string;
  [key: string]: unknown;
}

/** One document the import has turned into cards: the marker that keeps it from running twice. */
export interface ImportMarker {
  source: string;
  at: string;
  by: string;
  sha256: string;
  cards: CardId[];
  [key: string]: unknown;
}

export interface BoardConfig {
  schema: string;
  name: string;
  columns: BoardColumn[];
  types: string[];
  tagNamespaces: string[];
  participants: Participant[];
  agents: { mayMoveTo: string[]; mayCreate: boolean; [key: string]: unknown };
  check?: { intervalMinutes: number; [key: string]: unknown };
  nextId?: number;
  imports?: ImportMarker[];
  /** The folder of the repositories a card may cite as `<repository>:<path>`, relative to the repository; `..` (its parent) when not given. */
  workspace?: string;
  /** How the board gives Ready cards to agents (dispatch.ts): how many an agent holds at a time, and how long a claim lasts. */
  dispatch?: DispatchSettings;
  [key: string]: unknown;
}

/**
 * board.json's `dispatch`, each key optional: `perAgent` (how many cards an agent holds at a time; 1
 * when not given), `leaseMinutes` (how long a claim lasts before it is renewed; 30), `maxLeaseMinutes`
 * (the longest lease a take or a renewal may ask for; 240).
 */
export interface DispatchSettings {
  perAgent?: number;
  leaseMinutes?: number;
  maxLeaseMinutes?: number;
  [key: string]: unknown;
}

/** A card's id: a number today; the format allows a string id (`robin-12`, a ULID) for later. */
export type CardId = number | string;

/** The kinds of relation a card states, in its own front matter. */
export const RELATION_KINDS = ["parent-of", "child-of", "related", "blocks", "blocked-by", "duplicate-of", "follows"] as const;

/** How a relation reads from the other card, which does not state it: shown, never written. */
export const RELATION_SEEN_FROM_TARGET: Record<string, string> = {
  "parent-of": "child-of",
  "child-of": "parent-of",
  related: "related",
  blocks: "blocked-by",
  "blocked-by": "blocks",
  "duplicate-of": "duplicated-by",
  follows: "followed-by"
};

export interface Relation {
  kind: string;
  to: CardId;
  [key: string]: YamlValue;
}

export interface Attachment {
  /**
   * A path in the repository, `<repository>:<path>` for another repository of the workspace (or a
   * project a host knows), or `<home>/<path>` for a file under the home folder outside the workspace
   * (attachments.ts).
   */
  path: string;
  lines?: string;
  [key: string]: YamlValue | undefined;
}

export interface Comment {
  author: string;
  at: string;
  body: string;
}

/** A card as its file says it: the front matter's keys, the description and the thread. */
export interface CardData {
  id: CardId;
  type: string;
  title: string;
  column: string;
  tags: string[];
  author: string;
  created: string;
  updated: string;
  relations: Relation[];
  attachments: Attachment[];
  fields: YamlMap;
  session?: string;
  /** The person's colour mark: one of CARD_COLORS, by its hex in lower case (`"#b33f40"`). */
  color?: string;
  /** A one-line account of where the card stands, beside its column ("landed, waiting on the regression"). */
  status?: string;
  /** When the card left the board; it stays in its file and stays searchable. */
  archived?: string;
  /** The agent the board gave the card to from Ready, and until when it holds it (a lease it renews while it works). */
  claim?: Claim;
  /** The schedule that made the card, whose schedule it is, and the time it was due (written by the board alone). */
  schedule?: ScheduledBy;
  /** Front-matter keys this core does not know, as read: kept in the file, never dropped. */
  extra: YamlMap;
  description: string;
  thread: Comment[];
}

export interface Card extends CardData {
  /** The card's file, relative to the board folder, with "/" (`items/0042-w5-wp6-composer.md`). */
  file: string;
  /** A digest of the file's text as it was read: what a write compares before it replaces the file. */
  hash: string;
}

/**
 * A claim: the card was given to an agent from Ready (`take`), and the agent holds it while it works.
 * It is a lease, not a flag: `until` is when it runs out unless the agent renews it, and a claim that
 * ran out is ended at the next take, which returns the card to Ready. Front-matter key `claim`.
 */
export interface Claim {
  /** The agent that holds the card (a participant's id). */
  by: string;
  /** When the board gave it the card (UTC). */
  since: string;
  /** When the claim runs out unless it is renewed (UTC). */
  until: string;
}

/**
 * A card a schedule made (schedules.ts): the schedule's name, the person whose schedule it is (the
 * card's ask is theirs, and its author), and the time it was due (UTC). Front-matter key `schedule`,
 * written by the board alone when the card is made.
 */
export interface ScheduledBy {
  name: string;
  by: string;
  due: string;
}

/**
 * The colours a card may carry, the person's own colour coding (front-matter key `color`, stored by
 * its hex): the "Matte Rainbow" palette, in its order.
 */
export const CARD_COLORS: ReadonlyArray<{ hex: string; name: string }> = [
  { hex: "#b33f40", name: "red" },
  { hex: "#ed944d", name: "orange" },
  { hex: "#edd94c", name: "yellow" },
  { hex: "#48a14d", name: "green" },
  { hex: "#6577b3", name: "blue" }
];

/**
 * The tag that hands a card to CodeLead (its queue). The queue is the person's to fill: an agent's
 * write that adds the tag is refused, unless the agent is CodeLead itself (`CODELEAD_PARTICIPANT_ID`).
 */
export const FOR_CODELEAD_TAG = "for:codelead";

/** The participant CodeLead takes part as, on a board it joined (an agent). */
export const CODELEAD_PARTICIPANT_ID = "codelead";

/** The decision asked of the person, on a decision card (`fields.ask`): what is decided, the options, the recommendation. */
export const ASK_FIELD = "ask";

/** An ask is one to three sentences; the details belong in the description. */
export const ASK_LIMIT = 600;

/** The person's answer on a decision card (`fields.decided`): which option, by whom, on which day. */
export const DECIDED_FIELD = "decided";

/**
 * A decision as the board records it, in a card's `fields.decided` and in the `data.decided` of the
 * `item.updated` that set it: the option chosen, who decided (a participant's id) and the day
 * (`2026-10-05`).
 */
export interface Decision {
  option: string;
  by: string;
  on: string;
}

/** The typed fields of each card type (spec section 5), by the names the files use. */
export const TYPE_FIELDS: Record<string, string[]> = {
  question: ["askedBy", "answer"],
  decision: [ASK_FIELD, "options", "recommendation", DECIDED_FIELD, "consequences"],
  task: ["definitionOfDone", "size", "landed"],
  idea: ["hypothesis", "worthItIf"],
  review: ["toReview", "verdict"],
  note: []
};

export const EVENT_KINDS = [
  "item.created",
  "item.updated",
  "item.moved",
  "item.archived",
  "item.unarchived",
  "comment.added",
  "relation.added",
  "relation.removed",
  "tag.added",
  "tag.removed",
  "attachment.added",
  "attachment.removed",
  // A claim (dispatch.ts): the board gave the card to an agent from Ready; the agent renewed it; gave it back to Ready; it ran
  // out and the card went back to Ready; it ended (handed to For review, or the person moved or archived the card).
  "claim.taken",
  "claim.renewed",
  "claim.released",
  "claim.expired",
  "claim.ended",
  // A schedule (schedules.ts): the person made, changed, paused, resumed or removed it; at its time it put its card in Ready
  // (written just after the card's item.created); or it was due and made no card, and why (its last card still open).
  "schedule.added",
  "schedule.changed",
  "schedule.paused",
  "schedule.resumed",
  "schedule.removed",
  "schedule.ran",
  "schedule.skipped"
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

/** One line of events.jsonl. Unknown keys are kept as read. */
export interface BoardEvent {
  at: string;
  by: string;
  item?: CardId;
  kind: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Who wrote an event that nobody wrote: the change of a card's file without an event line. */
export const UNKNOWN_PARTICIPANT = "unknown";

/** What a participant has seen (`cursors/<participant>.json`). Unknown keys are kept as read. */
export interface Cursor {
  /** The time of the participant's last acknowledged check. */
  seen?: string;
  /** How many lines of events.jsonl the participant has seen: the exact place of the cursor. */
  lines?: number;
  /** Per card id, when the participant last opened the card: its events before that are seen. */
  opened?: Record<string, string>;
  [key: string]: unknown;
}
