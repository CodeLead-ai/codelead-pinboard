import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import {
  addComment,
  archiveCard,
  attachmentWhere,
  boardContext,
  bulkWrite,
  viewAttachment,
  workspaceOf,
  DEFAULT_CHECK_MINUTES,
  boardFolders,
  boardLocation,
  BoardRefusal,
  checkBoard,
  colorName,
  columnOf,
  createBatch,
  createCards,
  decisionOf,
  defaultParticipants,
  describeDecision,
  describeEvent,
  eventLines,
  exitCodeOfRefusal,
  getCard,
  initBoard,
  isBoardRefusal,
  isIsoTime,
  isoSeconds,
  listCards,
  markOpened,
  moveCard,
  parseCardId,
  addReadyColumn,
  READY_FIELDS,
  readBoard,
  readBoardConfig,
  refusalReason,
  relationsOf,
  releaseCard,
  renewClaim,
  takeCard,
  TYPE_FIELDS,
  unarchiveCard,
  updateCard,
  validateBoard,
  addSchedule,
  bothWords,
  changeSchedule,
  checkedZone,
  clockOf,
  everyOf,
  listSchedules,
  localTimeAt,
  localTimeOf,
  localWords,
  machineZone,
  pauseSchedule,
  removeSchedule,
  resumeSchedule,
  ruleWords,
  runSchedules,
  scheduleCardOf,
  utcWords,
  weekdaysOf,
  twoBoardsWords,
  PACKAGE_COMMAND,
  type ScheduleCardInput,
  type ScheduleChanges,
  type ScheduleRule,
  type Attachment,
  type BoardConfig,
  type BoardContext,
  type BoardEvent,
  type BulkCardResult,
  type BulkOperation,
  type Card,
  type CardChanges,
  type CardId,
  type CheckGroup,
  type Participant,
  type SanitizerFactory,
  type WriteResult,
  type YamlValue
} from "../core/index.js";
import { withArticle } from "../core/text.js";
import { formatImportMapping, formatTidy, importDocuments, tidyImported } from "../import/index.js";
import { createBoardServer, ensurePageBuilt, pageLocation, personOf, type ScheduleTimers } from "../server/index.js";
import { consoleLog, type BoardLog } from "./log.js";

/**
 * `pinboard …` (or a host's `board …`, as `acme board …`): Pinboard from a terminal, for a
 * person or an agent. Every command reads and writes the board's files through the core
 * (src/core), the same way the page does, and refuses what the board's rules refuse. It never calls
 * a model and never runs code.
 *
 * Exit 0 when done; 1 when a rule of the board refused the write (or `validate` found problems);
 * 2 when the command cannot run as written: a missing or malformed argument, an unknown option, no
 * board, no such card (`exitCodeOfRefusal`; the parser's own refusals exit 2 too).
 */
export interface BoardCliDependencies {
  cwd?: () => string;
  /** The words a person types for this command, as `init` quotes them in what to tell the agent and a refusal names them: `pinboard` when not given, or a host's (`acme board`). */
  command?: string;
  /**
   * The host's own folder for a board, relative to the repository's root (`docs/codelead/board`): a
   * new board goes there, and a board is looked for there first, then in `docs/pinboard` and
   * `docs/codelead/board`. `docs/pinboard` when not given.
   */
  folder?: string;
  /** Where the command's words go, line by line; the log's `say` when not given. */
  output?: (line: string) => void;
  now?: () => Date;
  /** The home folder the machine-path rule uses; the user's when not given. */
  home?: string;
  /** The host's log: `say` for the command's words; the console when not given. */
  log?: BoardLog;
  /** The host's sanitizer for the guard (secrets, machine paths); the board's own when not given. */
  sanitizer?: SanitizerFactory;
  /** This machine's time zone, which a schedule made now writes down; the system's when not given. */
  zone?: string;
}

interface Common {
  board?: string;
  json?: boolean;
}

export interface BoardInitOptions extends Common {
  name?: string;
  person?: string[];
  agent?: string[];
}
export interface BoardCheckOptions extends Common {
  as?: string;
  ack?: boolean;
  /** Look from this time (a UTC time, or a day) instead of the cursor, which stays where it is. */
  since?: string;
}
export interface BoardListOptions extends Common {
  column?: string;
  tag?: string[];
  type?: string;
  repo?: string;
  archived?: boolean;
}
export interface BoardShowOptions extends Common {
  as?: string;
}
/**
 * `--rewrite-paths`: a path under the home folder, outside the workspace, is written as `<home>/…`
 * instead of refused. A path under the repository or the workspace needs no flag: every write cites
 * it as its path there, losing nothing.
 */
interface PathOptions {
  rewritePaths?: boolean;
}
export interface BoardNewOptions extends Common, PathOptions {
  as?: string;
  type?: string;
  title?: string;
  column?: string;
  tag?: string[];
  body?: string;
  bodyFile?: string;
  relate?: string[];
  session?: string;
  /** `name=value`: a field of the card's type (a decision's `ask="…"`). */
  field?: string[];
  /** A markdown file of several cards, each a heading `## <title>`, a YAML block and its description: all are created, or none. */
  batch?: string;
  /** Say what would be created, and write nothing. */
  dryRun?: boolean;
}
export interface BoardReplyOptions extends Common, PathOptions {
  as?: string;
  text?: string;
  file?: string;
  ifUpdated?: string;
}
export interface BoardMoveOptions extends Common, PathOptions {
  as?: string;
  to?: string;
  comment?: string;
  ifUpdated?: string;
}
export interface BoardSetOptions extends Common, PathOptions {
  as?: string;
  /** The card's new title (one card only). */
  title?: string;
  /** The card's new description (one card only); an empty text empties it. */
  body?: string;
  /** The card's new description, from a file (one card only). */
  bodyFile?: string;
  /** The card's new type, one of the board's (the card keeps the fields of its old type). */
  type?: string;
  /**
   * `path` or `path:lines` (`docs/plan.md:40-60`, `<repository>:<path>`, or an absolute path of this
   * machine in the workspace or under the home folder, written `<home>/…`): an attachment to add.
   */
  attach?: string[];
  /** `path` or `path:lines`, as the card keeps it: an attachment to take off. */
  detach?: string[];
  /** Each --attach is copied into the board (`attachments/<id>/`) and attached as its copy. */
  copy?: boolean;
  /** Confirms a copy from the size that asks for it (COPY_LIMITS.warnBytes). */
  large?: boolean;
  tag?: string[];
  untag?: string[];
  relate?: string[];
  unrelate?: string[];
  status?: string;
  /** One of the five colours (its hex, with or without "#", or its name), or "none". */
  color?: string;
  /** `name=value`: a field of the card's type (a decision's `ask="…"`). */
  field?: string[];
  /** A field to remove (one the card keeps from another type, too). */
  unsetField?: string[];
  ifUpdated?: string;
}
export interface BoardArchiveOptions extends Common {
  as?: string;
  ifUpdated?: string;
}
export interface BoardTakeOptions extends Common {
  as?: string;
  /** How long to hold the card, in minutes (the board's lease when not given). */
  lease?: string;
}
export interface BoardRenewOptions extends Common {
  as?: string;
  lease?: string;
}
export interface BoardReleaseOptions extends Common, PathOptions {
  as?: string;
  reason?: string;
}
export interface BoardTidyOptions extends Common {
  imported?: boolean;
  as?: string;
  dryRun?: boolean;
}
export interface BoardImportOptions extends Common {
  from?: string;
  as?: string;
  plan?: string;
  section?: string;
  repo?: string;
  workspace?: string;
  dryRun?: boolean;
}
export interface BoardServeOptions extends Common {
  port?: string;
  open?: boolean;
}
/** `schedules add <name>` and `schedules change <name>`: when it is due, its zone, and its card. */
export interface BoardScheduleOptions extends Common {
  as?: string;
  /** `30m`, `2h`, `1d`: every N minutes, hours or days, from `--from`. */
  every?: string;
  /** The local time an `--every` rule starts from (`2026-11-23 09:00`); now when not given. */
  from?: string;
  daily?: boolean;
  /** The days of a weekly rule (`mon,thu`). */
  weekly?: string;
  /** The local time of day of a daily or weekly rule (`09:00`). */
  at?: string;
  /** The time zone the rule is read in; this machine's when not given. */
  zone?: string;
  type?: string;
  title?: string;
  body?: string;
  bodyFile?: string;
  tag?: string[];
  untag?: string[];
  /** The agent the card is for: the tag `for:<agent>`. */
  for?: string;
  /** `name=value`: one of the fields Ready asks for. */
  field?: string[];
  unsetField?: string[];
  /** Take the card from a card of the board: its type, title, description, tags and Ready fields. */
  fromCard?: string;
  dryRun?: boolean;
}
export interface BoardScheduleNameOptions extends Common {
  as?: string;
}
export interface BoardServeDependencies extends BoardCliDependencies {
  /** The built page to serve; the package's page (dist/page), built when missing or stale, when not given. */
  pageDir?: string;
  /** Stops the board when aborted; Ctrl+C (or a stop signal) otherwise. */
  signal?: AbortSignal;
  /** Told the board's address once it is served. */
  started?: (url: string) => void;
  /** Opens an address in the browser (`--open`); the system's opener when not given. */
  openUrl?: (url: string) => void;
  /** How long a card file must be quiet before a change without an event is announced (the process's default when not given). */
  settleMs?: number;
  /** The process's stdin: when it is a pipe from a parent program, its end stops the board. The real one when not given. */
  stdin?: { isTTY?: boolean; once(event: "end" | "close", listener: () => void): unknown; resume(): unknown };
  /** Whether stdin is a pipe or a socket from a parent program (never a terminal or /dev/null). `fstat(0)` when not given. */
  stdinIsPipe?: () => boolean;
  /** How often the page's process makes the cards of the schedules that are due, in ms (its default when not given; 0: never). */
  schedulesEveryMs?: number;
  /** The timer it does so on (Node's when not given). */
  timers?: ScheduleTimers;
}

/** True when file descriptor 0 is a pipe or a socket: a parent program holds its other end. */
function stdinIsPipe(): boolean {
  try {
    const stat = fs.fstatSync(0);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}

/** The port `serve` tries first, so that a bookmarked filter keeps working; a free one when it is taken. */
export const DEFAULT_BOARD_PORT = 7414;

class UsageError extends Error {}

/**
 * What a command does with the board it finds, for the rule on two boards in one repository: `read`
 * reads it (list, show, validate, the list of schedules); `write` may write to it (every other
 * command, `check` too: it records what it saw); `init` makes one.
 */
type BoardUse = "read" | "write" | "init";

/**
 * The board a command works on: `--board` when given, else the board of the repository the command
 * runs in (`boardLocation`: the host's folder first when it names one, then docs/pinboard, then
 * docs/codelead/board; where none holds a board, the first of them, where `init` makes one).
 *
 * When two of those folders hold a board and no `--board` is given, nothing is picked silently: a
 * command that reads reads the first and says so on the log's warning line; a command that may write
 * is refused (`two-boards`, exit 2), with the words of how to choose.
 */
function contextFor(options: Common, dependencies: BoardCliDependencies, use: BoardUse = "write"): BoardContext {
  const cwd = dependencies.cwd?.() ?? process.cwd();
  const command = dependencies.command ?? PACKAGE_COMMAND;
  let found: { dir: string; root?: string };
  if (options.board) found = { dir: path.resolve(cwd, options.board) };
  else {
    const location = boardLocation(cwd, dependencies.folder !== undefined ? { folder: dependencies.folder } : {});
    if (!location.found && use !== "init") {
      const folders = boardFolders(dependencies.folder).join(" or ");
      throw new BoardRefusal("no-board", `No board here: there is no board.json in ${folders} of ${location.root}. Run \`${command} init\` there to make one, or give --board <folder> to name a board's folder.`);
    }
    if (location.others.length > 0 && use !== "init") {
      if (use === "write") throw new BoardRefusal("two-boards", twoBoardsWords(location, { command, read: false, from: cwd }));
      (dependencies.log ?? consoleLog).warn(twoBoardsWords(location, { command, read: true, from: cwd }));
    }
    found = { dir: location.dir, root: location.root };
  }
  return boardContext({
    dir: found.dir,
    ...(found.root !== undefined ? { root: found.root } : {}),
    ...(dependencies.home ? { home: dependencies.home } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
    ...(dependencies.sanitizer ? { sanitizer: dependencies.sanitizer } : {}),
    ...(dependencies.zone ? { zone: dependencies.zone } : {}),
    command
  });
}

/** Where a command's words go: the dependencies' output, else the log's `say`. */
function outputOf(dependencies: BoardCliDependencies): (line: string) => void {
  if (dependencies.output) return dependencies.output;
  const log = dependencies.log ?? consoleLog;
  return (line) => log.say(line);
}

/** Runs a command: a refusal is printed in its own words (JSON with --json) and becomes the exit code. */
async function run(options: Common, dependencies: BoardCliDependencies, work: (ctx: BoardContext, output: (line: string) => void) => number, use: BoardUse = "write"): Promise<number> {
  const output = outputOf(dependencies);
  try {
    return work(contextFor(options, dependencies, use), output);
  } catch (error) {
    if (error instanceof UsageError) {
      output(options.json ? JSON.stringify({ refused: "usage", message: error.message }) : error.message);
      return 2;
    }
    if (isBoardRefusal(error)) {
      output(options.json ? JSON.stringify({ refused: error.code, message: error.message, ...(error.details ?? {}) }) : error.message);
      return exitCodeOfRefusal(error.code);
    }
    throw error;
  }
}

function need<T>(value: T | undefined, words: string): T {
  if (value === undefined || value === "") throw new UsageError(words);
  return value;
}

function cardIdOf(text: string): CardId {
  const id = parseCardId(text);
  if (id === undefined) throw new UsageError(`"${text}" is not a card id (42 or #42).`);
  return id;
}

/** `path` or `path:lines`, as `--attach docs/plan.md:40-60` writes an attachment (the page's "Attach a file" reads it the same way). */
function attachmentOf(text: string, option = "--attach"): Attachment {
  const value = text.trim();
  if (value === "") throw new UsageError(`${option} needs a file: docs/plan.md, docs/plan.md:40-60 or <repository>:<path>.`);
  const lined = /^(.*?):(\d+(?:-\d+)?)$/.exec(value);
  return lined ? { path: lined[1]!, lines: lined[2]! } : { path: value };
}

/** The options of `set` that give one card its own text, with how the refusal of several ids names them. */
const ONE_CARD_SET_OPTIONS: Array<[keyof BoardSetOptions, string, string]> = [
  ["title", "--title", "title"],
  ["body", "--body", "description"],
  ["bodyFile", "--body-file", "description"]
];

/** `<kind>:<id>`, as `--relate child-of:7` writes it. */
function relationOf(text: string): { kind: string; to: CardId } {
  const at = text.lastIndexOf(":");
  if (at <= 0) throw new UsageError(`"${text}" is not a relation; write <kind>:<card id>, for example child-of:7.`);
  return { kind: text.slice(0, at).trim(), to: cardIdOf(text.slice(at + 1)) };
}

function readText(file: string, dependencies: BoardCliDependencies): string {
  const full = path.resolve(dependencies.cwd?.() ?? process.cwd(), file);
  try {
    return fs.readFileSync(full, "utf8");
  } catch {
    throw new UsageError(`Cannot read ${file}.`);
  }
}

/** `id` or `id:Display name`, as `--person robin:Robin` writes a participant. */
function participantOf(text: string, kind: Participant["kind"]): Participant {
  const at = text.indexOf(":");
  const id = (at === -1 ? text : text.slice(0, at)).trim();
  const name = at === -1 ? id.charAt(0).toUpperCase() + id.slice(1) : text.slice(at + 1).trim();
  return { id, kind, name };
}

function columnName(config: BoardConfig, id: string): string {
  return columnOf(config, id)?.name ?? id;
}

function cardLine(card: Card): string {
  return `#${String(card.id).padEnd(4)} ${card.type.padEnd(8)} ${card.title}${card.tags.length > 0 ? `  [${card.tags.join(", ")}]` : ""}`;
}

function isYamlValue(value: unknown): value is YamlValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isYamlValue);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).every(isYamlValue);
  return false;
}

/**
 * `name=value`, as `--field ask="…"` writes a field. A value that reads as a JSON list or mapping
 * is one (`--field options='["a TTL", "a version key"]'`); any other value is the text as given.
 */
function fieldOf(text: string): [string, YamlValue] {
  const at = text.indexOf("=");
  if (at <= 0) throw new UsageError(`"${text}" is not a field; write <name>=<value>, for example ask="Pick the cache: a TTL or a version key; I recommend the TTL."`);
  const name = text.slice(0, at).trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) throw new UsageError(`"${name}" is not a field name (a word of letters, digits, "_" and "-").`);
  const raw = text.slice(at + 1);
  if (/^\s*[[{]/.test(raw)) {
    try {
      const value: unknown = JSON.parse(raw);
      if (isYamlValue(value)) return [name, value];
    } catch {
      // Not JSON: the text as it was given.
    }
  }
  return [name, raw];
}

/** The fields to set, each one of the type's own or one any card carries for Ready (a typo is refused, not written as a new field). */
function typedFields(texts: string[], type: string): Record<string, YamlValue> {
  const known = TYPE_FIELDS[type];
  const fields: Record<string, YamlValue> = {};
  for (const text of texts) {
    const [name, value] = fieldOf(text);
    if (known && !known.includes(name) && !READY_FIELDS.includes(name)) {
      throw new UsageError(
        known.length === 0
          ? `${withArticle(type).replace(/^a/, "A")} has no fields; "${name}" is not one.`
          : `"${name}" is not a field of ${withArticle(type)} (${known.join(", ")}); change the card's type first if it should have it.`
      );
    }
    fields[name] = value;
  }
  return fields;
}

/**
 * A check's events as lines: a comment and a move written in one step are one line. The lines of
 * the events addressed to the participant come first, each part in its order.
 */
function eventLinesOf(events: BoardEvent[], config: BoardConfig, addressed: BoardEvent[] = []): string[] {
  const lines = eventLines(events, config);
  const toYou = (line: (typeof lines)[number]): boolean => line.events.some((event) => addressed.includes(event));
  return [...lines.filter(toYou), ...lines.filter((line) => !toYou(line))].map((line) => `${line.events[0]!.by} · ${line.events[0]!.at}  ${line.text}`);
}

/** The paths of this machine a write rewrote, as its events list them (`data.rewritten`), each once. */
function rewrittenBy(events: BoardEvent[]): string[] {
  const out: string[] = [];
  for (const event of events) {
    const listed = event.data?.rewritten;
    if (!Array.isArray(listed)) continue;
    for (const entry of listed) if (typeof entry === "string" && !out.includes(entry)) out.push(entry);
  }
  return out;
}

/** What a write says of each path it rewrote, a line each, as the import says it. */
function rewriteLines(events: BoardEvent[]): string[] {
  return rewrittenBy(events).map((entry) => `a path of this machine is written as ${entry}`);
}

/** A write's answer: its words and a line for each path it rewrote; with --json, the card, the events and the rewrites. */
function writeSummary(result: WriteResult, json: boolean | undefined, words: string): string {
  const rewritten = rewrittenBy(result.events);
  if (json) return JSON.stringify({ card: result.card, events: result.events, ...(rewritten.length > 0 ? { rewritten } : {}) }, null, 2);
  return [words, ...rewriteLines(result.events)].join("\n");
}

/** The core's option for --rewrite-paths: nothing to add when it was not given. */
function homePaths(options: PathOptions): { rewriteHomePaths?: true } {
  return options.rewritePaths ? { rewriteHomePaths: true } : {};
}

/** The ids a command was given: one (`move 3`) or several (`move 3 4 7`), each a card id. */
function idsOf(given: string | string[]): CardId[] {
  const list = Array.isArray(given) ? given : [given];
  if (list.length === 0) throw new UsageError("Name a card: its id (42 or #42), or several ids.");
  return list.map(cardIdOf);
}

/** --if-updated names one card's `updated`: it goes with one id only. */
function oneCardOnly(ids: CardId[], options: { ifUpdated?: string }): void {
  if (ids.length > 1 && options.ifUpdated) throw new UsageError("--if-updated names one card's updated time; give it with one id, not several.");
}

/**
 * The answer of a command given several ids: a heading, then a line per card (what was done, nothing
 * to do, or the refusal in the core's words); with --json, every card's result. The exit code: 0 when
 * nothing was refused, 2 when every refusal is that the card is not there, 1 otherwise.
 */
function bulkSummary(results: BulkCardResult[], json: boolean | undefined, heading: string, line: (result: BulkCardResult) => string, output: (line: string) => void): number {
  const refused = results.filter((result) => result.outcome === "refused");
  if (json) {
    output(
      JSON.stringify(
        {
          results: results.map((result) => ({
            id: result.id,
            outcome: result.outcome,
            ...(result.write && result.outcome !== "refused" ? { card: result.write.card, events: result.write.events } : {}),
            ...(result.refusal ? { refused: result.refusal.code, message: result.refusal.message, ...(result.refusal.details ?? {}) } : {})
          }))
        },
        null,
        2
      )
    );
  } else {
    const changed = results.filter((result) => result.outcome === "changed").length;
    const counts = [`${changed} changed`, ...(results.length - changed - refused.length > 0 ? [`${results.length - changed - refused.length} unchanged`] : []), ...(refused.length > 0 ? [`${refused.length} refused`] : [])];
    output([`${heading} (${counts.join(", ")}):`, ...results.map((result) => `  #${String(result.id)} ${result.outcome === "refused" ? `refused: ${result.refusal!.message}` : line(result)}`), ...rewriteLines(results.flatMap((result) => result.write?.events ?? []))].join("\n"));
  }
  if (refused.length === 0) return 0;
  return refused.every((result) => exitCodeOfRefusal(result.refusal!.code) === 2) ? 2 : 1;
}

// ---------------------------------------------------------------------------------------------

export async function runBoardInit(options: BoardInitOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const persons = (options.person ?? []).map((text) => participantOf(text, "person"));
    const agents = (options.agent ?? []).map((text) => participantOf(text, "agent"));
    const defaults = defaultParticipants();
    const participants = [...(persons.length > 0 ? persons : defaults.filter((entry) => entry.kind === "person")), ...(agents.length > 0 ? agents : defaults.filter((entry) => entry.kind === "agent"))];
    // AGENTS.md names the same commands as the paragraph for the agent: the words of the program that runs init.
    const command = dependencies.command ?? PACKAGE_COMMAND;
    const written = initBoard(ctx, { ...(options.name ? { name: options.name } : {}), participants, command });
    const where = path.relative(dependencies.cwd?.() ?? process.cwd(), ctx.dir) || ".";
    const tell = tellTheAgent(path.relative(ctx.root, ctx.dir).split(path.sep).join("/"), participants.filter((entry) => entry.kind === "agent"), DEFAULT_CHECK_MINUTES, command);
    output(
      options.json
        ? JSON.stringify({ dir: ctx.dir, written, tellTheAgent: tell }, null, 2)
        : [
            `Board created in ${where}: ${written.join(", ")}.`,
            `Participants: ${participants.map((entry) => `${entry.id} (${entry.kind})`).join(", ")}. Agents read ${path.join(where, "AGENTS.md")}.`,
            "",
            "Tell the agent, once, in the file it reads at the start of every session (CLAUDE.md, a root AGENTS.md or the like):",
            `  ${tell.paragraph}`,
            `Before that file says it, the first session starts with one sentence to the agent: "${tell.firstSentence}"`
          ].join("\n")
    );
    return 0;
  }, "init");
}

/**
 * What the person tells the agent so that the board's cycle starts by itself (the README's step 2):
 * the paragraph for the file the agent reads at the start of every session, and the one sentence
 * that starts the first session, before that file says it. The periodic check is said with its
 * condition: an agent has no timer of its own, so the paragraph names the one the person starts
 * (Claude Code's `/loop`), and without one the check is at the start of the session and when asked.
 */
export function tellTheAgent(boardPath: string, agents: Array<{ id: string; name?: string }>, minutes: number, command: string): { paragraph: string; firstSentence: string } {
  const one = agents.length === 1 ? agents[0] : undefined;
  const as = one !== undefined ? one.id : "<you>";
  const takePart =
    one !== undefined
      ? `take part as \`${one.id}\``
      : `take part under your own id (${agents.map((agent) => `\`${agent.id}\`${agent.name !== undefined ? ` for ${agent.name}` : ""}`).join(", ")})`;
  const check = `${command} check --as ${as}`;
  return {
    paragraph: `This repository has a Pinboard in ${boardPath}. Read ${boardPath}/AGENTS.md once per session, ${takePart}, and run \`${check}\` at the start of the session and whenever asked; check again every ${minutes} minutes while the session runs where you have a timer (Claude Code: \`/loop ${minutes}m ${check}\`).`,
    firstSentence: one !== undefined ? `Read ${boardPath}/AGENTS.md and check the board as ${one.id}.` : `Read ${boardPath}/AGENTS.md and check the board under your own id.`
  };
}

/** `--since`: a UTC time (2026-10-06T09:00:00Z), or a day (2026-10-06: from its first second, UTC). */
function sinceOf(text: string): string {
  const trimmed = text.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed) && isIsoTime(`${trimmed}T00:00:00Z`)) return `${trimmed}T00:00:00Z`;
  if (isIsoTime(trimmed)) return isoSeconds(new Date(Date.parse(trimmed)));
  throw new UsageError(`"${text}" is not a time: give a UTC time like 2026-10-06T09:00:00Z, or a day like 2026-10-06.`);
}

export async function runBoardCheck(options: BoardCheckOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    const as = options.as ?? config.participants.find((entry) => entry.kind === "person")?.id ?? config.participants[0]!.id;
    if (options.since !== undefined && options.ack) throw new UsageError("check takes --since or --ack, not both: --since looks from a time and leaves the cursor where it is.");
    const from = options.since === undefined ? undefined : sinceOf(options.since);
    const result = checkBoard(ctx, { as, ...(options.ack ? { ack: true } : {}), ...(from !== undefined ? { since: from } : {}) });
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return 0;
    }
    const since = result.since !== undefined ? `since ${result.since}` : result.cursor.seen ? `since ${result.cursor.seen}` : "since the board began (no cursor yet)";
    const next = `Next check in ${result.intervalMinutes} minutes.`;
    const moved = result.acknowledged ? `Cursor moved to the end of the log (${result.acknowledged.lines} line${result.acknowledged.lines === 1 ? "" : "s"}).` : "";
    if (result.notifications.length === 0) {
      output(`${as}: nothing new ${since}.${moved ? ` ${moved}` : ""} ${next}`);
      return 0;
    }
    const cards = new Set(result.groups.map((group) => String(group.item ?? "")));
    const toYou = result.addressed.length;
    const decided = result.decided.length;
    const lines = [`${as}: ${result.notifications.length} new on ${cards.size} card${cards.size === 1 ? "" : "s"} ${since}${toYou > 0 ? `, ${toYou} addressed to you` : ""}${decided > 0 ? `, ${decided} decided` : ""}.`];
    // What is addressed to the participant comes first: those cards, each with its mentions first.
    // Then the decisions the person recorded in a card's fields, a line a card. An event that changed
    // nothing but the decision is said there, not again among the card's events; one that changed
    // more (or addresses the participant) keeps its line there too, so that nothing goes unsaid.
    const decidedCards = new Set(result.decided.map((event) => String(event.item)));
    const onlyTheFields = (event: BoardEvent): boolean => {
      const fields = event.data?.fields;
      return Array.isArray(fields) && fields.every((name) => name === "fields");
    };
    const saidAsDecided = (event: BoardEvent): boolean =>
      event.item !== undefined && decidedCards.has(String(event.item)) && decisionOf(event) !== undefined && onlyTheFields(event) && !result.addressed.includes(event);
    const eventsOf = (group: CheckGroup): BoardEvent[] => group.events.filter((event) => !saidAsDecided(event));
    const addressedHere = (group: CheckGroup): boolean => group.events.some((event) => result.addressed.includes(event));
    const printGroup = (group: CheckGroup): void => {
      lines.push("");
      lines.push(group.item === undefined ? "The board" : `#${String(group.item)} ${group.title ?? "(no such card now)"}${group.type ? `  (${group.type} · ${columnName(config, group.column ?? "")})` : ""}`);
      for (const line of eventLinesOf(eventsOf(group), config, result.addressed)) lines.push(`  ${line}`);
    };
    const first = result.groups.filter(addressedHere);
    const rest = result.groups.filter((group) => !addressedHere(group) && eventsOf(group).length > 0);
    if (first.length > 0) {
      lines.push("", `Addressed to you (${toYou})`);
      for (const group of first) printGroup(group);
    }
    if (decided > 0) {
      lines.push("", `Decided (${decided})`, "");
      for (const group of result.groups) {
        const event = result.decided.find((entry) => String(entry.item) === String(group.item));
        const decision = event ? decisionOf(event) : undefined;
        if (decision) lines.push(`#${String(group.item)} ${group.title ?? "(no such card now)"}: ${describeDecision(decision)}`);
      }
    }
    if ((first.length > 0 || decided > 0) && rest.length > 0) lines.push("", "Also new");
    for (const group of rest) printGroup(group);
    lines.push("");
    lines.push(moved ? `${moved} ${next}` : `Run again with --ack once these are dealt with. ${next}`);
    output(lines.join("\n"));
    return 0;
  });
}

export async function runBoardList(options: BoardListOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const filter = {
      ...(options.column ? { column: options.column } : {}),
      ...(options.tag && options.tag.length > 0 ? { tags: options.tag } : {}),
      ...(options.type ? { type: options.type } : {}),
      ...(options.repo ? { repo: options.repo } : {}),
      ...(options.archived ? { archived: true } : {})
    };
    const { view, cards } = listCards(ctx, filter);
    const filtered = Object.keys(filter).some((key) => key !== "archived");
    const columns = view.config.columns.map((column) => {
      const all = view.cards.filter((card) => card.column === column.id && (options.archived || card.archived === undefined));
      return { id: column.id, name: column.name, total: all.length, cards: cards.filter((card) => card.column === column.id) };
    });
    if (options.json) {
      output(
        JSON.stringify(
          {
            columns: columns.map((column) => ({
              ...column,
              cards: column.cards.map(({ id, type, title, column: where, tags, updated, status, color, file }) => ({ id, type, title, column: where, tags, updated, ...(status ? { status } : {}), ...(color ? { color } : {}), file }))
            })),
            unreadable: view.unreadable
          },
          null,
          2
        )
      );
      return 0;
    }
    const lines: string[] = [];
    for (const column of columns) {
      if (options.column && column.cards.length === 0 && columnOf(view.config, options.column)?.id !== column.id) continue;
      lines.push(`${column.name} (${filtered ? `${column.cards.length} of ${column.total}` : column.total})`);
      for (const card of column.cards) lines.push(`  ${cardLine(card)}`);
    }
    for (const entry of view.unreadable) lines.push(`Not a card the board can read: ${entry.file} (${entry.problems.join("; ")})`);
    output(lines.join("\n"));
    return 0;
  }, "read");
}

export async function runBoardShow(id: string, options: BoardShowOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const cardId = cardIdOf(id);
    const { card, problems } = getCard(ctx, cardId);
    const view = readBoard(ctx);
    const relations = relationsOf(view.cards, card.id);
    if (options.as) markOpened(ctx, options.as, card.id);
    // Each attachment with its place on this computer, so that an agent can open it: the file's path here, or "not here".
    const places = { root: ctx.root, workspace: workspaceOf(ctx.root, view.config), home: ctx.home, board: ctx.dir };
    const attachments = card.attachments.map((attachment) => {
      const seen = viewAttachment(places, attachment);
      return {
        path: attachment.path,
        ...(attachment.lines ? { lines: attachment.lines } : {}),
        label: seen.label,
        kind: seen.kind,
        where: attachmentWhere(seen),
        exists: seen.exists,
        ...(seen.place === "board" ? { copy: true } : {}),
        ...(seen.absolute ? { file: seen.absolute } : {})
      };
    });
    if (options.json) {
      output(JSON.stringify({ card, relations, problems, attachments }, null, 2));
      return 0;
    }
    const titleOf = (target: CardId): string => {
      const other = view.cards.find((entry) => String(entry.id) === String(target));
      return other ? `(${columnName(view.config, other.column)}) ${other.title}` : "(not on the board)";
    };
    const lines = [`#${String(card.id)} · ${card.type} · ${columnName(view.config, card.column)}${card.archived ? ` · archived ${card.archived}` : ""}`, card.title];
    if (problems.length > 0) lines.push(`Problems: ${problems.join("; ")}`);
    if (card.tags.length > 0) lines.push(`tags: ${card.tags.join(", ")}`);
    lines.push(`by ${card.author} · created ${card.created} · updated ${card.updated}`);
    lines.push(`file: ${card.file}`);
    if (card.status) lines.push(`status: ${card.status}`);
    if (card.color) lines.push(`color: ${card.color} (${colorName(card.color)})`);
    if (card.session) lines.push(`session: ${card.session}`);
    if (relations.length > 0) {
      lines.push("relations:");
      for (const relation of relations) lines.push(`  ${relation.kind} #${String(relation.to)} ${titleOf(relation.to)}${String(relation.statedBy) !== String(card.id) ? `  (stated by #${String(relation.statedBy)})` : ""}`);
    }
    if (attachments.length > 0) {
      lines.push("attachments:");
      for (const attachment of attachments) lines.push(`  ${attachment.label}  ${attachment.copy ? "(copy in the board) " : ""}${attachment.file ?? "not here"}`);
    }
    const fieldNames = Object.keys(card.fields);
    if (fieldNames.length > 0) {
      lines.push("fields:");
      for (const name of fieldNames) lines.push(`  ${name}: ${typeof card.fields[name] === "string" ? String(card.fields[name]) : JSON.stringify(card.fields[name])}`);
    }
    if (card.description) lines.push("", card.description);
    lines.push("", `Thread (${card.thread.length})`);
    for (const comment of card.thread) lines.push("", `### ${comment.author} · ${comment.at}`, comment.body);
    output(lines.join("\n"));
    return 0;
  }, options.as === undefined ? "read" : "write");
}

/** The options of `new` that make one card; a batch takes them from its file. */
const ONE_CARD_OPTIONS: Array<[keyof BoardNewOptions, string]> = [
  ["type", "--type"],
  ["title", "--title"],
  ["body", "--body"],
  ["bodyFile", "--body-file"],
  ["relate", "--relate"],
  ["field", "--field"]
];

/** A card as a batch lists it: its id, type, column, title and tags, and its relations on a line of their own. */
function batchLines(card: Card, config: BoardConfig): string[] {
  const lines = [`  #${String(card.id)} (${card.type}) in ${columnName(config, card.column)}: ${card.title}${card.tags.length > 0 ? `  [${card.tags.join(", ")}]` : ""}`];
  if (card.relations.length > 0) lines.push(`      ${card.relations.map((relation) => `${relation.kind} #${String(relation.to)}`).join(", ")}`);
  return lines;
}

/**
 * `new --batch <file>`: every card of a markdown file, or none (the core's `createBatch`). The
 * command's --column, --tag and --session apply to every card that does not give its own; the
 * options of one card (--type, --title, …) are refused, since each card gives them in the file.
 */
function newBatch(ctx: BoardContext, as: string, file: string, options: BoardNewOptions, dependencies: BoardCliDependencies, output: (line: string) => void): number {
  const oneCard = ONE_CARD_OPTIONS.find(([name]) => options[name] !== undefined);
  if (oneCard) {
    throw new UsageError(`new --batch takes each card's type, title, description, relations and fields from the file, so ${oneCard[1]} goes with a card made alone; --column, --tag and --session apply to every card of the batch.`);
  }
  const result = createBatch(ctx, as, readText(file, dependencies), {
    source: file,
    defaults: { ...(options.column ? { column: options.column } : {}), ...(options.tag ? { tags: options.tag } : {}), ...(options.session ? { session: options.session } : {}) },
    ...(options.dryRun ? { dryRun: true } : {}),
    ...homePaths(options)
  });
  if (options.json) {
    output(JSON.stringify(result, null, 2));
    return 0;
  }
  const { config } = readBoardConfig(ctx.dir, ctx.command);
  const count = `${result.cards.length} card${result.cards.length === 1 ? "" : "s"}`;
  const lines = [result.dryRun ? `Would create ${count} from ${file}; nothing was written:` : `Created ${count} from ${file}:`];
  for (const card of result.cards) lines.push(...batchLines(card, config));
  lines.push(...rewriteLines(result.events));
  if (result.dryRun) lines.push("Run it again without --dry-run to create them.");
  output(lines.join("\n"));
  return 0;
}

export async function runBoardNew(options: BoardNewOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const as = need(options.as, "new needs --as <participant>: who creates the card.");
    if (options.batch !== undefined) return newBatch(ctx, as, need(options.batch, "new --batch needs the file of the cards."), options, dependencies, output);
    const type = need(options.type, "new needs --type <type>: question, decision, task, idea, review or note.");
    const title = need(options.title, "new needs --title <text>.");
    if (options.body !== undefined && options.bodyFile !== undefined) throw new UsageError("new takes --body or --body-file, not both.");
    const description = options.bodyFile !== undefined ? readText(options.bodyFile, dependencies) : options.body;
    const fields = options.field && options.field.length > 0 ? typedFields(options.field, type) : undefined;
    const input = {
      type,
      title,
      ...(options.column ? { column: options.column } : {}),
      ...(options.tag ? { tags: options.tag } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(options.relate ? { relations: options.relate.map(relationOf) } : {}),
      ...(options.session ? { session: options.session } : {}),
      ...(fields ? { fields } : {})
    };
    const result = createCards(ctx, as, [input], { ...(options.dryRun ? { dryRun: true } : {}), ...homePaths(options) })[0]!;
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    const made = `#${String(result.card.id)} (${result.card.type}) in ${columnName(config, result.card.column)}: ${result.card.title}`;
    if (options.dryRun) {
      const rewritten = rewrittenBy(result.events);
      output(
        options.json
          ? JSON.stringify({ dryRun: true, card: result.card, events: result.events, ...(rewritten.length > 0 ? { rewritten } : {}) }, null, 2)
          : [`Would create ${made}; nothing was written.`, ...rewriteLines(result.events)].join("\n")
      );
      return 0;
    }
    output(writeSummary(result, options.json, `Created ${made}\n${path.relative(dependencies.cwd?.() ?? process.cwd(), path.join(ctx.dir, result.card.file))}`));
    return 0;
  });
}

export async function runBoardReply(id: string, options: BoardReplyOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const cardId = cardIdOf(id);
    const as = need(options.as, "reply needs --as <participant>: who writes the comment.");
    if ((options.text === undefined) === (options.file === undefined)) throw new UsageError("reply needs the comment: --text <markdown> or --file <path> (one of them).");
    const body = options.file !== undefined ? readText(options.file, dependencies) : options.text!;
    const result = addComment(ctx, cardId, { as, body, ...(options.ifUpdated ? { expectUpdated: options.ifUpdated } : {}), ...homePaths(options) });
    output(writeSummary(result, options.json, `Commented on #${String(result.card.id)} as ${as} (${result.events[0]?.at ?? ""}).`));
    return 0;
  });
}

export async function runBoardMove(id: string | string[], options: BoardMoveOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const ids = idsOf(id);
    oneCardOnly(ids, options);
    const to = need(options.to, "move needs --to <column>.");
    const as = need(options.as, "move needs --as <participant>: who moves the card.");
    if (ids.length > 1) {
      // Several cards: each moved through the core, in order; they keep that order in the column.
      const { config } = readBoardConfig(ctx.dir, ctx.command);
      const operation: BulkOperation = { kind: "move", to, ...(options.comment !== undefined ? { comment: options.comment } : {}) };
      const results = bulkWrite(ctx, { as, operation, ids, ...homePaths(options) });
      const target = columnName(config, columnOf(config, to)?.id ?? to);
      return bulkSummary(results, options.json, `Moved to ${target}`, (result) => {
        const moved = result.write!.events.some((event) => event.kind === "item.moved");
        const commented = result.write!.events.some((event) => event.kind === "comment.added");
        if (moved) return `from ${columnName(config, result.before?.column ?? "")}${commented ? ", with the comment" : ""}`;
        return `already in ${target}${commented ? "; the comment was added" : "; nothing was written"}`;
      }, output);
    }
    const cardId = ids[0]!;
    const before = getCard(ctx, cardId).card.column;
    const result = moveCard(ctx, cardId, {
      as,
      to,
      ...(options.comment !== undefined ? { comment: options.comment } : {}),
      ...(options.ifUpdated ? { expectUpdated: options.ifUpdated } : {}),
      ...homePaths(options)
    });
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    const moved = result.events.some((event) => event.kind === "item.moved");
    const commented = result.events.some((event) => event.kind === "comment.added");
    const words = moved
      ? `Moved #${String(result.card.id)} from ${columnName(config, before)} to ${columnName(config, result.card.column)}${commented ? ", with the comment" : ""}.`
      : `#${String(result.card.id)} is already in ${columnName(config, result.card.column)}${commented ? "; the comment was added" : "; nothing was written"}.`;
    output(writeSummary(result, options.json, words));
    return 0;
  });
}

/** `--lease <minutes>`: a number of minutes above 0 (the board says how many at most). */
function leaseOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  if (!/^\s*\d+(\.\d+)?\s*$/.test(text) || !(Number(text) > 0)) throw new UsageError(`"${text}" is not a lease: give a number of minutes above 0 (30, or 1.5).`);
  return Number(text);
}

/** A Ready field's value as a line says it: a text, or a list joined with commas. */
function fieldLine(value: YamlValue | undefined): string {
  if (value === undefined || value === null) return "";
  return Array.isArray(value) ? value.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join(", ") : typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * `take --as <agent>`: the agent asks the board for its card (the core's `takeCard`). The board gives
 * the next Ready card it may work, moved to In progress and held for it, or none, and says why. Exit 0
 * either way (`--json`: `given` says which); 1 when a rule refuses the ask (a person asks, a lease too
 * long, the board busy).
 */
export async function runBoardTake(options: BoardTakeOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const as = need(options.as, "take needs --as <agent>: the agent that asks for its card.");
    const lease = leaseOf(options.lease);
    const result = takeCard(ctx, { as, ...(lease !== undefined ? { leaseMinutes: lease } : {}) });
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return 0;
    }
    const command = dependencies.command ?? PACKAGE_COMMAND;
    const lines = result.swept.map((entry) => `Back to Ready first: #${String(entry.card)} ${entry.title} (the claim of ${entry.holder} ran out at ${entry.until}).`);
    if (!result.given) {
      output([...lines, result.message].join("\n"));
      return 0;
    }
    const { card, claim } = result;
    const limits = [
      ...(card.limitMinutes !== undefined ? [`${fieldLine(card.limitMinutes)} minutes`] : []),
      ...(card.limitMoney !== undefined ? [`${fieldLine(card.limitMoney)} in money`] : [])
    ];
    lines.push(
      `Took #${String(card.id)} (${card.type}): ${card.title}`,
      `${claim.by} holds it until ${claim.until} (${result.minutes} minutes): renew it while you work (\`${command} renew ${String(card.id)} --as ${claim.by}\`), and hand it to For review when it is done.`,
      `Done when: ${fieldLine(card.definitionOfDone)}`,
      `May touch: ${fieldLine(card.mayTouch)}`,
      `Limit: ${limits.join(", ")}`,
      path.relative(dependencies.cwd?.() ?? process.cwd(), path.join(ctx.dir, card.file))
    );
    output(lines.join("\n"));
    return 0;
  });
}

/** `renew <id> --as <agent>`: the agent that holds the card extends its claim while it works (the core's `renewClaim`). */
export async function runBoardRenew(id: string, options: BoardRenewOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const cardId = cardIdOf(id);
    const as = need(options.as, "renew needs --as <agent>: the agent that holds the card.");
    const lease = leaseOf(options.lease);
    const result = renewClaim(ctx, cardId, { as, ...(lease !== undefined ? { leaseMinutes: lease } : {}) });
    if (options.json) {
      output(JSON.stringify({ card: result.card, claim: result.claim, minutes: result.minutes, events: result.events }, null, 2));
      return 0;
    }
    output(`#${String(result.card.id)}: ${result.claim.by} holds it until ${result.claim.until} (${result.minutes} minutes).`);
    return 0;
  });
}

/** `release <id> --as <agent> --reason <text>`: the agent that holds the card gives it back to Ready, with the reason in its thread (the core's `releaseCard`). */
export async function runBoardRelease(id: string, options: BoardReleaseOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const cardId = cardIdOf(id);
    const as = need(options.as, "release needs --as <agent>: the agent that holds the card.");
    const reason = need(options.reason, 'release needs --reason <text>: why the card goes back (the person reads it in the card\'s thread), as --reason "The tests need a database this machine does not have."');
    const result = releaseCard(ctx, cardId, { as, reason, ...homePaths(options) });
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    output(writeSummary(result, options.json, `Gave #${String(result.card.id)} back to ${columnName(config, result.card.column)}, with the reason in its thread.`));
    return 0;
  });
}

/** `archive <ids…>` (a person only): each card leaves the board and stays in its file; `unarchive` brings it back. */
export async function runBoardArchive(id: string | string[], options: BoardArchiveOptions, dependencies: BoardCliDependencies = {}, back = false): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const ids = idsOf(id);
    oneCardOnly(ids, options);
    const verb = back ? "unarchive" : "archive";
    const as = need(options.as, `${verb} needs --as <person>: who ${back ? "brings the card back" : "archives the card"} (a person; agents do not).`);
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    if (ids.length > 1) {
      const results = bulkWrite(ctx, { as, operation: { kind: back ? "unarchive" : "archive" }, ids });
      return bulkSummary(results, options.json, back ? "Brought back to the board" : "Archived", (result) => {
        if (result.outcome === "unchanged") return back ? "is not archived; nothing was written" : "was archived already; nothing was written";
        return back ? `back in ${columnName(config, result.write!.card.column)}` : `archived from ${columnName(config, result.write!.card.column)}`;
      }, output);
    }
    const input = { as, ...(options.ifUpdated ? { expectUpdated: options.ifUpdated } : {}) };
    const result = back ? unarchiveCard(ctx, ids[0]!, input) : archiveCard(ctx, ids[0]!, input);
    const card = `#${String(result.card.id)}`;
    const words =
      result.events.length === 0
        ? back
          ? `${card} is not archived; nothing was written.`
          : `${card} was archived already; nothing was written.`
        : back
          ? `Brought ${card} back to the board, in ${columnName(config, result.card.column)}.`
          : `Archived ${card}: it left the board and stays in its file (\`list --archived\` shows it).`;
    output(writeSummary(result, options.json, words));
    return 0;
  });
}

export async function runBoardSet(id: string | string[], options: BoardSetOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const ids = idsOf(id);
    oneCardOnly(ids, options);
    const as = need(options.as, "set needs --as <participant>: who changes the card.");
    // A title and a description are one card's own: the same text on several cards is a slip.
    const own = ONE_CARD_SET_OPTIONS.find(([name]) => options[name] !== undefined);
    if (own && ids.length > 1) throw new UsageError(`${own[1]} gives one card its ${own[2]}; give it with one id, not several.`);
    if (options.body !== undefined && options.bodyFile !== undefined) throw new UsageError("set takes --body or --body-file, not both.");
    const description = options.bodyFile !== undefined ? readText(options.bodyFile, dependencies) : options.body;
    const fields: Record<string, YamlValue | null> = {};
    // Each field must be one of every named card's type (the new one, with --type): a typo is refused, not written as a new field.
    if (options.field && options.field.length > 0) for (const cardId of ids) Object.assign(fields, typedFields(options.field, options.type ?? getCard(ctx, cardId).card.type));
    for (const name of options.unsetField ?? []) {
      if (Object.prototype.hasOwnProperty.call(fields, name)) throw new UsageError(`set cannot both set and remove the field ${name}.`);
      fields[name] = null;
    }
    // The same changes as the page's edit of a card (its title, description, type, attachments …), through the same core.
    const changes: CardChanges = {
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(options.type !== undefined ? { type: options.type } : {}),
      ...(options.tag ? { addTags: options.tag } : {}),
      ...(options.untag ? { removeTags: options.untag } : {}),
      ...(options.relate ? { addRelations: options.relate.map(relationOf) } : {}),
      ...(options.unrelate ? { removeRelations: options.unrelate.map(relationOf) } : {}),
      ...(options.attach && !options.copy ? { addAttachments: options.attach.map((text) => attachmentOf(text)) } : {}),
      // --copy: each --attach is copied into the board; a path that is a file here from where the command runs is read from there.
      ...(options.attach && options.copy
        ? {
            copyAttachments: options.attach.map((text) => {
              const given = attachmentOf(text);
              const here = path.resolve(dependencies.cwd?.() ?? process.cwd(), given.path);
              const source = !path.isAbsolute(given.path) && !given.path.startsWith("~") && fs.existsSync(here) ? here : given.path;
              return { path: source, ...(given.lines ? { lines: given.lines } : {}), ...(options.large ? { large: true } : {}) };
            })
          }
        : {}),
      ...(options.detach ? { removeAttachments: options.detach.map((text) => attachmentOf(text, "--detach")) } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.color !== undefined ? { color: options.color } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {})
    };
    if ((options.copy || options.large) && !options.attach) throw new UsageError(`${options.copy ? "--copy" : "--large"} goes with --attach: the file to copy into the board.`);
    if (options.copy && ids.length > 1) throw new UsageError("--copy copies a file into one card's folder of copies; give it with one id, not several.");
    if (Object.keys(changes).length === 0) {
      throw new UsageError("set needs something to change: --title, --body, --body-file, --type, --tag, --untag, --relate, --unrelate, --attach, --detach, --status, --color, --field or --unset-field.");
    }
    // --attach takes a file of this machine under the home folder as its link, <home>/…, with no --rewrite-paths: an attachment is a link to a file.
    const attachHome = options.attach ? { rewriteHomeAttachments: true } : {};
    if (ids.length > 1) {
      const results = bulkWrite(ctx, { as, operation: { kind: "set", changes }, ids, ...homePaths(options), ...attachHome });
      return bulkSummary(results, options.json, "Changed", (result) => {
        const said = result.write!.events.map((event) => describeEvent(event));
        return said.length > 0 ? said.join("; ") : "nothing to change; nothing was written";
      }, output);
    }
    const result = updateCard(ctx, ids[0]!, { as, changes, ...(options.ifUpdated ? { expectUpdated: options.ifUpdated } : {}), ...homePaths(options), ...attachHome });
    const said = result.events.map((event) => describeEvent(event));
    output(writeSummary(result, options.json, said.length > 0 ? `#${String(result.card.id)}: ${said.join("; ")}.` : `Nothing to change on #${String(result.card.id)}; nothing was written.`));
    return 0;
  });
}

export async function runBoardValidate(options: Common, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    if (!fs.existsSync(path.join(ctx.dir, "board.json"))) readBoardConfig(ctx.dir, ctx.command);
    const result = validateBoard(ctx);
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return result.problems.length > 0 ? 1 : 0;
    }
    const schedules = result.schedules !== undefined ? `, ${result.schedules} schedule${result.schedules === 1 ? "" : "s"}` : "";
    const counts = `${result.cards} card${result.cards === 1 ? "" : "s"}, ${result.events} event${result.events === 1 ? "" : "s"}, ${result.cursors} cursor${result.cursors === 1 ? "" : "s"}${schedules}`;
    // A note is no problem: a claim whose time passed, which the next take ends.
    const notes = (result.notes ?? []).map((note) => `  Note: ${note.file}: ${note.message}`);
    if (result.problems.length === 0) {
      output([`The board is valid: ${counts}.`, ...notes].join("\n"));
      return 0;
    }
    output([`The board has ${result.problems.length} problem${result.problems.length === 1 ? "" : "s"} (${counts}):`, ...result.problems.map((problem) => `  ${problem.file}: ${problem.message}`), ...notes].join("\n"));
    return 1;
  }, "read");
}

/**
 * `add-ready`: gives a board made before the Ready column that column (the core's `addReadyColumn`),
 * and says what it did: where the column stands, what became of AGENTS.md, that no card moved. A
 * board that has Ready already is left as it is.
 */
export async function runBoardAddReady(options: Common, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const result = addReadyColumn(ctx, { command: dependencies.command ?? PACKAGE_COMMAND });
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return 0;
    }
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    const after = result.after !== undefined ? columnName(config, result.after) : undefined;
    const before = result.before !== undefined ? columnName(config, result.before) : undefined;
    const where = after && before ? `between ${after} and ${before}` : after ? `after ${after}` : before ? `before ${before}` : "the only column";
    if (!result.added) {
      output(`The board has ${result.column.name} already (the column "${result.column.id}", ${where}); nothing was written.`);
      return 0;
    }
    const lines = [
      `Added the column ${result.column.name} to board.json, ${where}. It is yours: put a card there that an agent may pick up by itself, once the card says how to tell it is done, what it may touch and its limit.`
    ];
    if (result.guide === "written") lines.push(`AGENTS.md is written again, with the ${result.column.name} rules.`);
    else if (result.guide === "created") lines.push(`There was no AGENTS.md: it is written now, with the ${result.column.name} rules.`);
    else lines.push(`AGENTS.md is left as it is: it is not the text this package wrote for the board (someone changed it). Add these lines to it, before "## Work the person asked for":`, "", (result.section ?? "").trimEnd(), "");
    lines.push("No card was moved.");
    output(lines.join("\n"));
    return 0;
  });
}

export async function runBoardImport(options: BoardImportOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const cwd = dependencies.cwd?.() ?? process.cwd();
    const from = path.resolve(cwd, need(options.from, "import needs --from <folder>: the folder that holds PINNED.md and DECISIONS-PENDING.md (docs, say); a plan is named with --plan <file>."));
    if (!fs.existsSync(from)) throw new UsageError(`No folder ${options.from}.`);
    const result = importDocuments(ctx, {
      from,
      ...(options.as ? { as: options.as } : {}),
      ...(options.plan ? { plan: path.resolve(cwd, options.plan) } : {}),
      ...(options.section ? { section: options.section } : {}),
      ...(options.repo ? { repo: options.repo } : {}),
      ...(options.workspace ? { workspace: path.resolve(cwd, options.workspace) } : {}),
      ...(options.dryRun ? { dryRun: true } : {})
    });
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    output(options.json ? JSON.stringify(result, null, 2) : formatImportMapping(result, config).join("\n"));
    return 0;
  });
}

/**
 * `board tidy --imported`: once the import is done, strips from each imported card's
 * description the opening repetition of its title in bold (the import copied the item's bold lead
 * into both). Only the cards board.json's `imports` lists; `--dry-run` shows every change first.
 */
export async function runBoardTidy(options: BoardTidyOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    if (!options.imported) {
      throw new UsageError("tidy needs --imported: it strips from each imported card's description the opening repetition of its title in bold (run it with --dry-run first to see every change).");
    }
    const result = tidyImported(ctx, { ...(options.as ? { as: options.as } : {}), ...(options.dryRun ? { dryRun: true } : {}) });
    output(options.json ? JSON.stringify(result, null, 2) : formatTidy(result).join("\n"));
    return 0;
  });
}

// ---------------------------------------------------------------------------------------------
// Schedules: the person's standing asks, each of which puts a card in Ready at its times (core/schedules.ts)

/** When a schedule is due, from the options: one of --every (with --from), --daily or --weekly (each with --at); undefined when none is given. */
function ruleOfOptions(options: BoardScheduleOptions, ctx: BoardContext): ScheduleRule | undefined {
  const kinds = [options.every !== undefined ? "--every" : "", options.daily ? "--daily" : "", options.weekly !== undefined ? "--weekly" : ""].filter((kind) => kind !== "");
  if (kinds.length > 1) throw new UsageError(`A schedule is due by one rule: give one of --every, --daily and --weekly, not ${kinds.join(" and ")}.`);
  if (options.from !== undefined && options.every === undefined) throw new UsageError("--from is where an --every rule starts (--every 2h --from \"2026-11-23 09:00\"); --daily and --weekly take --at.");
  if (options.at !== undefined && options.every !== undefined) throw new UsageError("--at is the time of day of a --daily or --weekly rule; an --every rule starts --from a local time.");
  if (options.every !== undefined) {
    const every = everyOf(options.every);
    if (every === undefined) throw new UsageError(`"${options.every}" is not how often: give a number and minutes, hours or days, as 30m, 2h or 1d.`);
    const zone = options.zone ?? ctx.zone ?? machineZone();
    let from: string | undefined;
    if (options.from !== undefined) {
      from = localTimeOf(options.from);
      if (from === undefined) throw new UsageError(`"${options.from}" is not a local time: give YYYY-MM-DD HH:MM, as "2026-11-23 09:00".`);
    } else {
      // From now: the next whole minute, so that the first card comes at once.
      from = localTimeAt(Math.ceil(ctx.now().getTime() / 60_000) * 60_000, checkedZone(zone));
    }
    return { kind: "every", count: every.count, unit: every.unit, from };
  }
  if (options.daily || options.weekly !== undefined) {
    const at = options.at === undefined ? undefined : clockOf(options.at);
    if (at === undefined) throw new UsageError(options.at === undefined ? `${options.daily ? "--daily" : "--weekly"} needs --at <HH:MM>: the local time of day, as 09:00.` : `"${options.at}" is not a time of day: give HH:MM, as 09:00.`);
    if (options.daily) return { kind: "daily", at };
    const days = weekdaysOf(options.weekly!);
    if (days === undefined) throw new UsageError(`"${options.weekly}" is not a list of days: give them as mon,thu (or monday thursday).`);
    return { kind: "weekly", days, at };
  }
  if (options.at !== undefined) throw new UsageError("--at goes with --daily or --weekly mon,thu.");
  return undefined;
}

/** The fields a schedule's card carries, from --field name=value (a JSON list or mapping read as one). */
function scheduleFields(texts: string[] | undefined): Record<string, YamlValue> {
  const fields: Record<string, YamlValue> = {};
  for (const text of texts ?? []) {
    const [name, value] = fieldOf(text);
    fields[name] = value;
  }
  return fields;
}

/** A path as the person's terminal cites it. */
function shown(ctx: BoardContext, dependencies: BoardCliDependencies, relative: string): string {
  return path.relative(dependencies.cwd?.() ?? process.cwd(), path.join(ctx.dir, relative)) || relative;
}

/** A UTC time of a record as a person reads it: "2026-11-20 09:00 UTC". */
function utcOf(at: string): string {
  return utcWords(Date.parse(at));
}

/**
 * `schedules`: every schedule of the board, with its rule in words, when it is due next (in its zone
 * and in UTC), whether it is paused, and the last card it made. A board with none says so.
 */
export async function runBoardSchedules(options: Common, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const listing = listSchedules(ctx);
    if (options.json) {
      output(JSON.stringify(listing, null, 2));
      return 0;
    }
    const command = dependencies.command ?? PACKAGE_COMMAND;
    const lines: string[] = [];
    if (listing.schedules.length === 0 && listing.unreadable.length === 0) {
      lines.push(`This board has no schedules. \`${command} schedules add <name> --as <person> …\` makes one (\`${command} schedules add --help\` says how): at its times it puts a card in Ready.`);
      if (listing.ready === undefined) lines.push(`The board has no Ready column either: \`${command} add-ready\` gives it one.`);
      output(lines.join("\n"));
      return 0;
    }
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    const count = listing.schedules.length;
    lines.push(`${count} schedule${count === 1 ? "" : "s"}, each time in its zone and in UTC:`);
    for (const schedule of listing.schedules) {
      lines.push("", `${schedule.name}: ${schedule.words} (${schedule.zone}), made by ${schedule.made.by} on ${utcOf(schedule.made.at)}`);
      if (schedule.paused) lines.push(`  paused by ${schedule.paused.by} on ${utcOf(schedule.paused.at)}: it makes no card until it is resumed`);
      else if (schedule.next) lines.push(`  ${schedule.dueNow ? "due now, since" : "next:"} ${schedule.next.local} ${schedule.zone} (${schedule.next.utc})${schedule.dueNow ? ": the next run makes its card" : ""}`);
      if (!schedule.maker.person) lines.push(`  it makes no card: ${schedule.maker.id} is no person of the board now`);
      const last = schedule.lastCard;
      if (last) {
        const where = last.column !== undefined ? ` (${last.archived ? "archived" : `in ${columnName(config, last.column)}`})` : " (no longer on the board)";
        lines.push(`  last card: #${String(last.id)}${last.title ? ` ${last.title}` : ""}${where}, due ${localWords(Date.parse(last.due), schedule.zone)}`);
      } else lines.push("  last card: none yet");
      if (schedule.last?.skipped) lines.push(`  last time due, ${localWords(Date.parse(schedule.last.due), schedule.zone)}: no card, as ${schedule.last.skipped}`);
    }
    for (const entry of listing.unreadable) lines.push("", `Not a schedule the board can read: ${entry.file} (${entry.problems.join("; ")})`);
    if (listing.ready === undefined) lines.push("", `This board has no Ready column, so no schedule makes a card: \`${command} add-ready\` gives it one.`);
    output(lines.join("\n"));
    return 0;
  }, "read");
}

/**
 * `schedules add <name> --as <person>`: the person's standing ask (the core's `addSchedule`). When:
 * --every (with --from), --daily or --weekly (with --at). The card: --type (task when not given),
 * --title, --body or --body-file, --tag, --for, --field for the three things Ready asks; or
 * --from-card <id>, which the other options change.
 */
export async function runBoardScheduleAdd(name: string, options: BoardScheduleOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const as = need(options.as, "schedules add needs --as <person>: a schedule is a person's standing ask.");
    if (options.body !== undefined && options.bodyFile !== undefined) throw new UsageError("schedules add takes --body or --body-file, not both.");
    const rule = ruleOfOptions(options, ctx);
    if (rule === undefined) throw new UsageError('schedules add needs when it is due: --every 30m|2h|1d [--from "YYYY-MM-DD HH:MM"], --daily --at HH:MM, or --weekly mon,thu --at HH:MM.');
    const base = options.fromCard !== undefined ? scheduleCardOf(ctx, cardIdOf(options.fromCard)) : undefined;
    const title = options.title ?? base?.title;
    const description = options.bodyFile !== undefined ? readText(options.bodyFile, dependencies) : (options.body ?? base?.description);
    const card: ScheduleCardInput = {
      type: options.type ?? base?.type ?? "task",
      title: need(title, "schedules add needs --title <text> for its card (or --from-card <id>)."),
      ...(description !== undefined ? { description } : {}),
      tags: [...(base?.tags ?? []), ...(options.tag ?? []), ...(options.for !== undefined ? [`for:${options.for}`] : [])],
      fields: { ...(base?.fields ?? {}), ...scheduleFields(options.field) }
    };
    const result = addSchedule(ctx, as, { name, rule, ...(options.zone !== undefined ? { zone: options.zone } : {}), card }, { ...(options.dryRun ? { dryRun: true } : {}) });
    if (options.json) {
      output(JSON.stringify({ ...(options.dryRun ? { dryRun: true } : {}), ...result }, null, 2));
      return 0;
    }
    const { config } = readBoardConfig(ctx.dir, ctx.command);
    const ready = columnName(config, "ready");
    const schedule = result.schedule;
    const said = `the schedule ${schedule.name}: ${ruleWords(schedule.rule)} (${schedule.zone})`;
    const next = result.next ? `Its first card is due ${bothWords(Date.parse(result.next), schedule.zone)}, in ${ready}.` : "";
    output((options.dryRun ? [`Would make ${said}; nothing was written.`, next] : [`Made ${said}.`, next, shown(ctx, dependencies, result.file)]).filter((line) => line !== "").join("\n"));
    return 0;
  });
}

/** `schedules change <name> --as <person>`: a new rule (its times then count from now), zone, or card (the core's `changeSchedule`). */
export async function runBoardScheduleChange(name: string, options: BoardScheduleOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const as = need(options.as, "schedules change needs --as <person>: a schedule is a person's standing ask.");
    if (options.body !== undefined && options.bodyFile !== undefined) throw new UsageError("schedules change takes --body or --body-file, not both.");
    const rule = ruleOfOptions(options, ctx);
    const description = options.bodyFile !== undefined ? readText(options.bodyFile, dependencies) : options.body;
    const fields: Record<string, YamlValue | null> = scheduleFields(options.field);
    for (const field of options.unsetField ?? []) {
      if (Object.prototype.hasOwnProperty.call(fields, field)) throw new UsageError(`schedules change cannot both set and remove the field ${field}.`);
      fields[field] = null;
    }
    const changes: ScheduleChanges = {
      ...(rule !== undefined ? { rule } : {}),
      ...(options.zone !== undefined ? { zone: options.zone } : {}),
      ...(options.type !== undefined ? { type: options.type } : {}),
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(options.tag || options.for !== undefined ? { addTags: [...(options.tag ?? []), ...(options.for !== undefined ? [`for:${options.for}`] : [])] } : {}),
      ...(options.untag ? { removeTags: options.untag } : {}),
      ...(Object.keys(fields).length > 0 ? { fields } : {})
    };
    if (Object.keys(changes).length === 0) {
      throw new UsageError("schedules change needs something to change: --every, --daily or --weekly (with --from or --at), --zone, --type, --title, --body, --body-file, --tag, --untag, --for, --field or --unset-field.");
    }
    const result = changeSchedule(ctx, as, name, changes);
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return 0;
    }
    const schedule = result.schedule;
    if (result.events.length === 0) {
      output(`Nothing to change on the schedule ${schedule.name}; nothing was written.`);
      return 0;
    }
    const parts = (result.events[0]!.data?.changed as string[] | undefined) ?? [];
    const lines = [`Changed the schedule ${schedule.name} (${parts.map((part) => (part === "card" ? "its card" : `its ${part}`)).join(", ")}): ${ruleWords(schedule.rule)} (${schedule.zone}).`];
    if (parts.includes("rule") || parts.includes("zone")) lines.push("Its times count from now: a time the old rule had is not made up.");
    if (result.next && !schedule.paused) lines.push(`Its next card is due ${bothWords(Date.parse(result.next), schedule.zone)}.`);
    output(lines.join("\n"));
    return 0;
  });
}

/** `schedules pause|resume|remove <name> --as <person>` (the core's `pauseSchedule`, `resumeSchedule`, `removeSchedule`). */
export async function runBoardScheduleState(verb: "pause" | "resume" | "remove", name: string, options: BoardScheduleNameOptions, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const as = need(options.as, `schedules ${verb} needs --as <person>: a schedule is a person's standing ask.`);
    if (verb === "remove") {
      const result = removeSchedule(ctx, as, name);
      output(options.json ? JSON.stringify(result, null, 2) : `Removed the schedule ${result.name} (${result.file}): it makes no more cards; the cards it made stay on the board.`);
      return 0;
    }
    const result = verb === "pause" ? pauseSchedule(ctx, as, name) : resumeSchedule(ctx, as, name);
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return 0;
    }
    const schedule = result.schedule;
    const next = result.next ? `Its next card is due ${bothWords(Date.parse(result.next), schedule.zone)}.` : "";
    if (verb === "pause") {
      output(
        result.events.length === 0
          ? `The schedule ${schedule.name} is paused already (by ${schedule.paused!.by}, ${utcOf(schedule.paused!.at)}); nothing was written.`
          : `Paused the schedule ${schedule.name}: it makes no card until it is resumed, and the times it misses meanwhile are not made up.`
      );
      return 0;
    }
    output(
      result.events.length === 0
        ? `The schedule ${schedule.name} is not paused; nothing was written.${next ? ` ${next}` : ""}`
        : `Resumed the schedule ${schedule.name}: the times it missed while paused are not made up.${next ? ` ${next}` : ""}`
    );
    return 0;
  });
}

/**
 * `schedules run`: makes, once, the card of each schedule that is due now (the core's
 * `runSchedules`), and says what it did; or that nothing is due, and when the next is. Anyone may run
 * it (the cards are the schedules' persons'); the page's process runs it by itself while it runs, and
 * the system's own scheduler can run it too. Exit 0 either way.
 */
export async function runBoardSchedulesRun(options: Common, dependencies: BoardCliDependencies = {}): Promise<number> {
  return run(options, dependencies, (ctx, output) => {
    const result = runSchedules(ctx);
    if (options.json) {
      output(JSON.stringify(result, null, 2));
      return 0;
    }
    if (result.entries.length === 0) {
      output(result.words);
      return 0;
    }
    const lines: string[] = [];
    for (const entry of result.entries) {
      lines.push(entry.words);
      if (entry.card) lines.push(shown(ctx, dependencies, entry.card.file));
    }
    output(lines.join("\n"));
    return 0;
  });
}

/** Opens an address with the system's opener; says the address when that cannot be done. */
function openInBrowser(url: string, output: (line: string) => void): void {
  const [command, args]: [string, string[]] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => output(`Open ${url} in your browser.`));
    child.unref();
  } catch {
    output(`Open ${url} in your browser.`);
  }
}

/**
 * `board serve`: the board's page and its API on 127.0.0.1 until Ctrl+C. The page is built first
 * when its build is missing or older than its sources. Every write the page asks for goes through
 * the core as the board's person; the process never calls a model and never runs code.
 */
export async function runBoardServe(options: BoardServeOptions, dependencies: BoardServeDependencies = {}): Promise<number> {
  const output = outputOf(dependencies);
  const cwd = dependencies.cwd?.() ?? process.cwd();
  const say = (refused: string, message: string, code: number): number => {
    output(options.json ? JSON.stringify({ refused, message }) : message);
    return code;
  };
  let wanted: number | undefined;
  if (options.port !== undefined) {
    if (!/^\d+$/.test(options.port.trim()) || Number(options.port) > 65535) {
      return say("usage", `"${options.port}" is not a port: give a whole number from 1 to 65535, or 0 for a free one the system picks.`, 2);
    }
    wanted = Number(options.port);
  }

  let ctx: BoardContext;
  let server: ReturnType<typeof createBoardServer>;
  try {
    ctx = contextFor(options, dependencies);
    readBoardConfig(ctx.dir, ctx.command);
    let pageDir = dependencies.pageDir;
    if (pageDir === undefined) {
      const location = pageLocation();
      await ensurePageBuilt(location, options.json ? () => undefined : output);
      pageDir = location.dist;
    }
    server = createBoardServer({
      dir: ctx.dir,
      root: ctx.root,
      home: ctx.home,
      now: ctx.now,
      ...(ctx.sanitizer ? { sanitizer: ctx.sanitizer } : {}),
      ...(ctx.zone ? { zone: ctx.zone } : {}),
      ...(dependencies.schedulesEveryMs !== undefined ? { schedulesEveryMs: dependencies.schedulesEveryMs } : {}),
      ...(dependencies.timers ? { timers: dependencies.timers } : {}),
      pageDir,
      ...(dependencies.settleMs !== undefined ? { settleMs: dependencies.settleMs } : {}),
      // What the page says to run (`… add-ready` on a board without Ready), in the words this command tree is typed with.
      command: dependencies.command ?? PACKAGE_COMMAND,
      log: (line) => output(line)
    });
  } catch (error) {
    if (isBoardRefusal(error)) return say(error.code, error.message, exitCodeOfRefusal(error.code));
    throw error;
  }

  let address: { url: string; port: number };
  try {
    address = await server.listen(wanted ?? DEFAULT_BOARD_PORT);
  } catch (error) {
    if (wanted === undefined && (error as NodeJS.ErrnoException).code === "EADDRINUSE") address = await server.listen(0);
    else {
      await server.close();
      return say("usage", `Cannot serve the board on port ${wanted ?? DEFAULT_BOARD_PORT}: ${error instanceof Error ? error.message : String(error)}.`, 2);
    }
  }

  const person = personOf(readBoardConfig(ctx.dir, ctx.command).config);
  const where = path.relative(cwd, ctx.dir) || ".";
  output(
    options.json
      ? JSON.stringify({ url: address.url, port: address.port, board: ctx.dir, person: person.id })
      : `Pinboard: ${address.url}\nThe board in ${where}, as ${person.name}. The page writes the board's files through the same rules as these commands; Ctrl+C stops it.`
  );
  dependencies.started?.(address.url);
  if (options.open) (dependencies.openUrl ?? ((url: string) => openInBrowser(url, output)))(address.url);

  await new Promise<void>((resolve) => {
    const signal = dependencies.signal;
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    // Started by another program with a pipe for stdin (the CodeLead VS Code extension hosts the page in a tab): the server
    // ends when that pipe closes, so a window that goes away takes its server with it instead of leaving one listening on
    // its port with yesterday's page (seen 2026-11-07). A person's terminal keeps a TTY stdin, which never ends this way.
    // Only a pipe or a socket counts: a stdin of /dev/null (a parent that ignores it) or a terminal ends at once or never,
    // and neither says anything about the parent's life (2026-11-08: the extension spawned the server with stdin ignored,
    // and the server left before the page loaded).
    const stdin = dependencies.stdin ?? process.stdin;
    if (stdin && (dependencies.stdinIsPipe ?? stdinIsPipe)()) {
      stdin.once("end", stop);
      stdin.once("close", stop);
      stdin.resume();
    }
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      return;
    }
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await server.close();
  if (!options.json) output("Pinboard stopped.");
  return 0;
}

// ---------------------------------------------------------------------------------------------

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** `--board` and `--json`, on every command; the help names where the board is looked for (the host's folder first). */
function common(command: Command, folder?: string): Command {
  return command.option("--board <dir>", `the board folder (default: the board in ${boardFolders(folder).join(" or ")} of the repository you are in)`).option("--json", "print JSON");
}

/** `--rewrite-paths`, on every command that writes a card's text. */
function rewritable(command: Command): Command {
  return command.option(
    "--rewrite-paths",
    "write a path under your home folder, outside the workspace, as <home>/… instead of refusing it (a path under the repository or the workspace is always written as its path there, or as <repository>:<path>)"
  );
}

/**
 * What a host gives the command tree: its name (`board` under a host's program, as `acme board`;
 * `pinboard` as the package's own bin), its words, its folder for a board, its log, and its sanitizer
 * for the guard. Each is the package's own when not given.
 */
export interface BoardHost {
  /** The command's name: "board" when not given. */
  name?: string;
  /** The words a person types for it, as `init` quotes them and a refusal names them (`acme board`): the name when not given, or `pinboard` for the default name. */
  command?: string;
  /**
   * The host's own folder for a board, relative to the repository's root (`docs/codelead/board`): a
   * new board goes there, and a board is looked for there first, then in `docs/pinboard` and
   * `docs/codelead/board`. `docs/pinboard` when not given.
   */
  folder?: string;
  /** Where the commands' words go (`say`) and what goes wrong outside them (`warn`); the console when not given. */
  log?: BoardLog;
  /** Makes the sanitizer the guard finds secrets and machine paths with; the board's own (core/sanitize.ts) when not given. */
  sanitizer?: SanitizerFactory;
}

/** The dependencies every command of a host's tree runs with; the command's words are the host's `command`, else its name (`pinboard`), else `pinboard`. */
function hostDependencies(host: BoardHost): BoardCliDependencies {
  const command = host.command ?? (host.name !== undefined && host.name !== "board" ? host.name : PACKAGE_COMMAND);
  // A folder that is not one is refused here, when the host makes its tree, not at a person's first command.
  const folder = host.folder === undefined ? undefined : boardFolders(host.folder)[0];
  return { command, ...(folder !== undefined ? { folder } : {}), ...(host.log ? { log: host.log } : {}), ...(host.sanitizer ? { sanitizer: host.sanitizer } : {}) };
}

/** The command tree (`board`, or the host's name): one command per action; each hands its options to its `runBoard…` function. */
export function createBoardCommand(host: BoardHost = {}): Command {
  const deps = hostDependencies(host);
  const board = new Command(host.name ?? "board").description(
    `Pinboard: the board between you and your coding agents, kept as files in the repository (cards with threads, an event log, cursors); a new board goes in ${boardFolders(deps.folder)[0]}`
  );
  const exit = (code: number): void => {
    process.exitCode = code;
  };

  board.addCommand(
    common(new Command("init"), deps.folder)
      .description("Create the board folder in this repository: board.json, AGENTS.md, events.jsonl, .gitignore, items/, cursors/")
      .option("--name <name>", "the board's name (default: <repository>-workspace)")
      .option("--person <id[:Name]>", "a person of the board (repeatable; default: this machine's user)", collect)
      .option("--agent <id[:Name]>", "an agent of the board (repeatable; default: claude:Claude Code)", collect)
      .action(async (options: BoardInitOptions) => exit(await runBoardInit(options, deps)))
  );
  board.addCommand(
    common(new Command("check"), deps.folder)
      .description("What changed since your cursor: the events by others, grouped by card, what is addressed to you (an @mention of you) first, then the decisions recorded in a card's fields; --ack moves the cursor to the end")
      .option("--as <participant>", "whose cursor (default: the board's first person)")
      .option("--ack", "move the cursor to the end of the log once read")
      .option("--since <time>", "look from a UTC time (2026-10-06T09:00:00Z) or a day (2026-10-06) instead of the cursor, which stays where it is")
      .action(async (options: BoardCheckOptions) => exit(await runBoardCheck(options, deps)))
  );
  board.addCommand(
    common(new Command("list"), deps.folder)
      .description("The cards by column; filters keep the columns and show matching of total")
      .option("--column <column>", "one column (its id or name)")
      .option("--tag <tag>", "cards with this tag (repeatable: every tag)", collect)
      .option("--type <type>", "cards of this type")
      .option("--repo <name>", "cards tagged repo:<name>")
      .option("--archived", "include archived cards")
      .action(async (options: BoardListOptions) => exit(await runBoardList(options, deps)))
  );
  board.addCommand(
    common(new Command("show"), deps.folder)
      .description("One card: its fields, relations (both ways), attachments, description and thread")
      .argument("<id>", "the card's id (42 or #42)")
      .option("--as <participant>", "record that you opened it: its events up to now are seen")
      .action(async (id: string, options: BoardShowOptions) => exit(await runBoardShow(id, options, deps)))
  );
  board.addCommand(
    rewritable(common(new Command("new"), deps.folder))
      .description("Create a card (the id from nextId), tagged by:<participant>, with its event; or every card of a markdown file (--batch), all or none")
      .option("--as <participant>", "who creates it")
      .option("--type <type>", "question, decision, task, idea, review or note")
      .option("--title <text>", "the title (one line)")
      .option("--column <column>", "where it lands (default: the first column, Inbox)")
      .option("--tag <tag>", "a tag (repeatable)", collect)
      .option("--body <markdown>", "the description")
      .option("--body-file <path>", "the description, from a file")
      .option("--relate <kind:id>", "a relation, as child-of:7 (repeatable)", collect)
      .option("--session <id>", "the agent session the card came from")
      .option("--field <name=value>", 'a field of the type, as ask="…" on a decision: what is decided, the options, the recommendation (repeatable)', collect)
      .option(
        "--batch <file>",
        'several cards from one markdown file, each a heading "## <title>", a ```yaml block (type, and key, column, tags, fields, relations: { kind, to: <id> or "@key" }) and its description; all are created, or none'
      )
      .option("--dry-run", "print what would be created, with the ids, and write nothing")
      .action(async (options: BoardNewOptions) => exit(await runBoardNew(options, deps)))
  );
  board.addCommand(
    rewritable(common(new Command("reply"), deps.folder))
      .description("Append a comment to a card's thread, with its event")
      .argument("<id>", "the card's id")
      .option("--as <participant>", "who writes it")
      .option("--text <markdown>", "the comment")
      .option("--file <path>", "the comment, from a file")
      .option("--if-updated <time>", "refuse when the card's updated is not this (a stale write)")
      .action(async (id: string, options: BoardReplyOptions) => exit(await runBoardReply(id, options, deps)))
  );
  board.addCommand(
    rewritable(common(new Command("move"), deps.folder))
      .description(
        "Move one card, or several, to a column (an agent: only into agents.mayMoveTo, never a person's column, never out of Ready: take gives an agent its card); into Ready only a card that says how to tell it is done, what it may touch and its limit; several cards keep their order there, and a refusal of one leaves the others moved"
      )
      .argument("<ids...>", "the card's id, or several ids (3 4 7)")
      .option("--to <column>", "the column (its id or name)")
      .option("--as <participant>", "who moves it")
      .option("--comment <markdown>", "a comment written with the move (on each card)")
      .option("--if-updated <time>", "refuse when the card's updated is not this (a stale write); with one id only")
      .action(async (ids: string[], options: BoardMoveOptions) => exit(await runBoardMove(ids, options, deps)))
  );
  board.addCommand(
    rewritable(common(new Command("set"), deps.folder))
      .description(
        "Change the title, description, type, tags, relations, attachments, status line, colour or fields of one card, or of several (the same change on each), each change with its event: what the page's edit of a card does"
      )
      .argument("<ids...>", "the card's id, or several ids (3 4 7)")
      .option("--as <participant>", "who changes it")
      .option("--title <text>", "the card's new title (one line; one card only)")
      .option("--body <markdown>", "the card's new description (one card only; an empty text empties it)")
      .option("--body-file <path>", "the card's new description, from a file (one card only)")
      .option("--type <type>", "the card's new type, one of the board's (it keeps the fields of its old type)")
      .option("--tag <tag>", "add a tag (repeatable)", collect)
      .option("--untag <tag>", "remove a tag (repeatable)", collect)
      .option("--relate <kind:id>", "add a relation, as related:12 (repeatable)", collect)
      .option("--unrelate <kind:id>", "remove a relation (repeatable)", collect)
      .option(
        "--attach <path[:lines]>",
        "attach a file, as docs/plan.md:40-60, <repository>:<path>, or its absolute path in the workspace or under the home folder (written <home>/…) (repeatable)",
        collect
      )
      .option("--detach <path[:lines]>", "take an attachment off, named as the card keeps it (repeatable); a copy in the board goes with it", collect)
      .option("--copy", "copy each --attach into the board (attachments/<id>/, committed with the board) instead of linking to it: at most 25 MB, a text file's content checked for secrets first")
      .option("--large", "confirm a copy of 5 MB or more")
      .option("--status <text>", "the one-line status beside the column (an empty text removes it)")
      .option("--color <hex|none>", "the person's colour mark: b33f40 red, ed944d orange, edd94c yellow, 48a14d green, 6577b3 blue (quote it when you write the #), or none")
      .option(
        "--field <name=value>",
        'set a field of the card\'s type, as ask="…" on a decision, or one Ready needs on any card (definitionOfDone, mayTouch, limitMinutes, limitMoney); a JSON list or mapping is read as one (repeatable)',
        collect
      )
      .option("--unset-field <name>", "remove a field, one the card keeps from another type too (repeatable)", collect)
      .option("--if-updated <time>", "refuse when the card's updated is not this (a stale write); with one id only")
      .action(async (ids: string[], options: BoardSetOptions) => exit(await runBoardSet(ids, options, deps)))
  );
  board.addCommand(
    common(new Command("take"), deps.folder)
      .description(
        "An agent asks the board for its card: the next Ready card it may work (its own for:<agent> cards first, then any agent's, top of Ready first), moved to In progress and held for it by a claim it renews while it works; or none, and why"
      )
      .option("--as <agent>", "the agent that asks")
      .option("--lease <minutes>", "how long to hold the card before the claim runs out unless renewed (default: the board's dispatch.leaseMinutes, 30)")
      .action(async (options: BoardTakeOptions) => exit(await runBoardTake(options, deps)))
  );
  board.addCommand(
    common(new Command("renew"), deps.folder)
      .description("The agent that holds a card extends its claim while it works: it runs the lease again from now")
      .argument("<id>", "the card's id")
      .option("--as <agent>", "the agent that holds the card")
      .option("--lease <minutes>", "how long from now (default: the board's dispatch.leaseMinutes, 30)")
      .action(async (id: string, options: BoardRenewOptions) => exit(await runBoardRenew(id, options, deps)))
  );
  board.addCommand(
    rewritable(common(new Command("release"), deps.folder))
      .description("The agent that holds a card gives it back: it returns to Ready, with the reason in its thread (the person moves a card instead)")
      .argument("<id>", "the card's id")
      .option("--as <agent>", "the agent that holds the card")
      .option("--reason <markdown>", "why it goes back, for the person to read in the thread")
      .action(async (id: string, options: BoardReleaseOptions) => exit(await runBoardRelease(id, options, deps)))
  );
  board.addCommand(
    common(new Command("archive"), deps.folder)
      .description("Archive one card, or several (a person only): each leaves the board and stays in its file, searchable; `unarchive` brings it back")
      .argument("<ids...>", "the card's id, or several ids (3 4 7)")
      .option("--as <person>", "who archives it (a person)")
      .option("--if-updated <time>", "refuse when the card's updated is not this (a stale write); with one id only")
      .action(async (ids: string[], options: BoardArchiveOptions) => exit(await runBoardArchive(ids, options, deps)))
  );
  board.addCommand(
    common(new Command("unarchive"), deps.folder)
      .description("Bring one archived card, or several, back to the board, into the column each was archived from (a person only)")
      .argument("<ids...>", "the card's id, or several ids (3 4 7)")
      .option("--as <person>", "who brings it back (a person)")
      .option("--if-updated <time>", "refuse when the card's updated is not this (a stale write); with one id only")
      .action(async (ids: string[], options: BoardArchiveOptions) => exit(await runBoardArchive(ids, options, deps, true)))
  );
  board.addCommand(
    common(new Command("validate"), deps.folder)
      .description("Check every file of the board; exit 1 with the reasons when something is wrong")
      .action(async (options: Common) => exit(await runBoardValidate(options, deps)))
  );
  board.addCommand(
    common(new Command("add-ready"), deps.folder)
      .description(
        "Give a board made before the Ready column that column: where you put a card an agent may pick up by itself; AGENTS.md is written again when it is still the package's text; no card moves"
      )
      .action(async (options: Common) => exit(await runBoardAddReady(options, deps)))
  );
  board.addCommand(
    common(new Command("import"), deps.folder)
      .description("Turn PINNED.md, DECISIONS-PENDING.md and, with --plan, a plan's status table into cards, once, and print the mapping to check")
      .option("--from <folder>", "required: the folder that holds PINNED.md and DECISIONS-PENDING.md, as docs")
      .option("--as <person>", "who imports (default: the board's first person)")
      .option("--plan <file>", "a plan whose status table becomes task cards (none is read when not given)")
      .option("--section <n>", "the plan's section with the status table (default: 8)")
      .option("--repo <name>", "the repository's name for the repo: tag (default: the repository folder's name)")
      .option("--workspace <folder>", "the folder of the workspace's repositories (default: the repository's parent)")
      .option("--dry-run", "print the mapping and write nothing")
      .action(async (options: BoardImportOptions) => exit(await runBoardImport(options, deps)))
  );
  board.addCommand(
    common(new Command("tidy"), deps.folder)
      .description("Once the import is done: strip from each imported card's description the opening repetition of its title in bold")
      .option("--imported", "the cards board.json's imports lists (the only tidy there is)")
      .option("--as <participant>", "who changes them (default: the board's first person)")
      .option("--dry-run", "print every change and write nothing")
      .action(async (options: BoardTidyOptions) => exit(await runBoardTidy(options, deps)))
  );
  // Schedules: the person's standing asks, each of which puts a card in Ready at its times.
  const when = (command: Command): Command =>
    command
      .option("--every <interval>", "every N minutes, hours or days: 30m, 2h, 1d (with --from)")
      .option("--from <local time>", 'where an --every rule starts, in local time: "2026-11-23 09:00" (default: now)')
      .option("--daily", "every day, at --at")
      .option("--weekly <days>", "on these days of the week, at --at: mon,thu")
      .option("--at <HH:MM>", "the local time of day of a --daily or --weekly rule: 09:00")
      .option("--zone <zone>", "the time zone the rule is read in, as Europe/Berlin (default: this machine's, written down in the schedule)");
  const template = (command: Command): Command =>
    command
      .option("--type <type>", "the card's type (default: task)")
      .option("--title <text>", "the card's title")
      .option("--body <markdown>", "the card's description")
      .option("--body-file <path>", "the card's description, from a file")
      .option("--tag <tag>", "a tag of the card (repeatable)", collect)
      .option("--for <agent>", "the agent the card is for: the tag for:<agent> (default: any agent)")
      .option(
        "--field <name=value>",
        "one of the fields Ready asks for: definitionOfDone, mayTouch (a JSON list for several), limitMinutes, limitMoney (repeatable)",
        collect
      );
  // `schedules` alone is `schedules list`: the command of its own options (--board, --json), so that every command of it reads its own.
  const schedules = new Command("schedules").description(
    "The board's schedules, each a person's standing ask that puts a card in Ready at its times (made, changed, paused, resumed and removed by a person; `schedules run` makes what is due); alone, the list"
  );
  schedules.addCommand(
    common(new Command("list"), deps.folder)
      .description("The schedules: each one's rule, the next time it is due in its zone and in UTC, whether it is paused, and the last card it made")
      .action(async (options: Common) => exit(await runBoardSchedules(options, deps))),
    { isDefault: true }
  );
  schedules.addCommand(
    template(when(common(new Command("add"), deps.folder)))
      .description("Make a schedule (a person only): when it is due, and the card it puts in Ready then, which must say how to tell it is done, what it may touch and its limit")
      .argument("<name>", "the schedule's name: a short word of lower-case letters, digits and -, as check-deps")
      .option("--as <person>", "who makes it (a person)")
      .option("--from-card <id>", "take the card from a card of the board: its type, title, description, tags (not by: ones) and Ready fields; the other options change them")
      .option("--dry-run", "check everything and write nothing")
      .action(async (name: string, options: BoardScheduleOptions) => exit(await runBoardScheduleAdd(name, options, deps)))
  );
  schedules.addCommand(
    template(when(common(new Command("change"), deps.folder)))
      .description("Change a schedule (a person only): a new rule or zone counts its times from now; a new card is checked as a new schedule's")
      .argument("<name>", "the schedule's name")
      .option("--as <person>", "who changes it (a person)")
      .option("--untag <tag>", "remove a tag of the card (repeatable)", collect)
      .option("--unset-field <name>", "remove a field of the card (repeatable)", collect)
      .action(async (name: string, options: BoardScheduleOptions) => exit(await runBoardScheduleChange(name, options, deps)))
  );
  for (const [verb, words] of [
    ["pause", "Pause a schedule (a person only): it makes no card until it is resumed, and the times it misses meanwhile are not made up"],
    ["resume", "Resume a paused schedule (a person only): its times count from now"],
    ["remove", "Remove a schedule (a person only): its file goes; the cards it made stay"]
  ] as const) {
    schedules.addCommand(
      common(new Command(verb), deps.folder)
        .description(words)
        .argument("<name>", "the schedule's name")
        .option("--as <person>", "who does it (a person)")
        .action(async (name: string, options: BoardScheduleNameOptions) => exit(await runBoardScheduleState(verb, name, options, deps)))
    );
  }
  schedules.addCommand(
    common(new Command("run"), deps.folder)
      .description("Make, once, the card of each schedule that is due now, and say what was done, or that nothing is due and when the next is (the page's process does it by itself while it runs)")
      .action(async (options: Common) => exit(await runBoardSchedulesRun(options, deps)))
  );
  board.addCommand(schedules);
  board.addCommand(
    common(new Command("serve"), deps.folder)
      .description("Serve the board's page on this machine (127.0.0.1 only): the columns, the cards and their threads, the notifications, live as the files change")
      .option("--port <port>", `the port (default ${DEFAULT_BOARD_PORT}, or a free one when it is taken; 0: a free one)`)
      .option("--open", "open the page in the browser")
      .action(async (options: BoardServeOptions) => exit(await runBoardServe(options, deps)))
  );
  // The parser's own refusals (an unknown option or command, a missing argument or value) are the command line's: exit 2,
  // after the parser's words, as every refusal of a command that cannot run as written; help and --version stay 0.
  for (const command of [board, ...board.commands, ...schedules.commands]) command.exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2));
  return board;
}
