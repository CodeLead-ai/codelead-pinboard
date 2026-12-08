import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  commandOf,
  attachmentForm,
  attachmentKind,
  attachmentWhere,
  COPY_LIMITS,
  expandHomeRelative,
  resolveAttachment,
  type AttachmentCopy,
  findUnsafe,
  isMachinePath,
  readPrivateNames,
  unsafeWords,
  viewAttachment,
  type AttachmentPlaces,
  addComment,
  archiveCard,
  boardContext,
  BoardRefusal,
  bulkWrite,
  checkBoard,
  createCards,
  dispatchView,
  isBoardRefusal,
  isIsoTime,
  markOpened,
  moveCard,
  parseCardId,
  readBoardConfig,
  readEvents,
  readPreferences,
  refusalReason,
  releaseCard,
  renewClaim,
  takeCard,
  updateCard,
  workspaceOf,
  writePreferences,
  addSchedule,
  bothWords,
  changeSchedule,
  listSchedules,
  pauseSchedule,
  removeSchedule,
  resumeSchedule,
  runSchedules,
  type ScheduleChanges,
  type ScheduleRun,
  type BoardContext,
  type BulkOperation,
  type CardBase,
  type CardChanges,
  type CardId,
  type NewCardInput,
  type RefusalCode,
  type SanitizerFactory,
  type WriteResult,
  type YamlValue
} from "../core/index.js";
import type {
  AttachmentCheck,
  AttachmentCheckPayload,
  BatchCardResult,
  BatchOperationName,
  BatchPayload,
  EditorInfo,
  EventsPayload,
  PreferencesPayload,
  ReadyGapInfo,
  RefusalPayload,
  SchedulesPayload,
  ScheduleWritePayload,
  WritePayload
} from "./contract.js";
import { editorInfo, placesOf } from "./editor.js";
import { PageFiles } from "./page.js";
import { BoardStream } from "./stream.js";
import { boardPayload, cardDetail, eventItem, notificationsPayload, personOf, summariesOf, summaryOf } from "./views.js";

/**
 * The board's local process: Node's own HTTP server on 127.0.0.1, the page's files, a JSON API
 * whose every route hands its work to the core (as the board's person: the page is the person),
 * and the event stream. It never calls a model and never runs code; the folder is its only state.
 *
 * The dispatcher's routes are for a host that runs agents (a desktop app's panel and its loop): what
 * each agent holds and would be given next (`GET /api/dispatch`), an agent's take (`POST /api/take`,
 * `{ as }`), and the holder's renewal and release of a card (`POST /api/items/:id/renew`, `/release`);
 * they write as the agent named, through the same core. Nothing here starts an agent.
 *
 * A refusal of the core becomes 409 when the card changed since the page read it (`stale`), 404
 * when there is no such card, 503 when another writer holds the board, and 422 for every other
 * rule, always with the core's own words. A request from another site is refused (the Host must
 * be this process's, a write's Origin too, and a write's body must be JSON), so that no web page
 * can write to the board through the browser.
 */
export interface BoardServerOptions {
  /** The board folder. */
  dir: string;
  /** The repository the board is in; found from `dir` when not given. */
  root?: string;
  /** The home folder the core's machine-path rule uses; the user's when not given. */
  home?: string;
  now?: () => Date;
  /** Makes the sanitizer the core's guard uses (secrets, machine paths); the board's own when not given. */
  sanitizer?: SanitizerFactory;
  /** The built page's folder. */
  pageDir: string;
  /** False: no folder watcher (tests that drive `scan()` themselves). Default: true. */
  watch?: boolean;
  /** Default 120 ms. */
  debounceMs?: number;
  /** How long card files must be quiet before a change without an event is announced. Default 10 s. */
  settleMs?: number;
  /** Default 25 s. */
  keepAliveMs?: number;
  log?: (line: string) => void;
  /** The words a person types for the board's commands (`pinboard`, a host's `acme board`), for what the page and a refusal say to run; `pinboard` when not given. */
  command?: string;
  /** This machine's time zone, which a schedule made on the page writes down; the system's when not given. */
  zone?: string;
  /**
   * How often, while the process listens, it makes the cards of the schedules that are due (the
   * core's `runSchedules`), in ms; once at its start too. Default 60 s; 0: never (a host that runs
   * them itself).
   */
  schedulesEveryMs?: number;
  /** The timer the schedules run on: Node's setInterval and clearInterval when not given (tests give their own, driven by their clock). */
  timers?: ScheduleTimers;
  /**
   * The workspace's projects on this machine, by name, as a host knows them (a desktop app's
   * workspace), read with each request: a card's `<project>:<path>` attachment is found in that
   * project's folder when no folder of that name is in the workspace folder, and a file a person
   * attaches from such a folder is written `<project>:<path>`. Not given: the workspace folder alone,
   * as before.
   */
  projects?: () => ReadonlyArray<{ name: string; folder: string }>;
}

/** A repeating timer: what the page's process runs the schedules with. */
export interface ScheduleTimers {
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface BoardServer {
  readonly ctx: BoardContext;
  readonly stream: BoardStream;
  /** The request handler (every route, the stream and the page). */
  handle(req: IncomingMessage, res: ServerResponse): void;
  /** Listens on 127.0.0.1 (port 0: a free port the system picks). */
  listen(port?: number): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
  /**
   * Makes the cards of the schedules that are due now, as the timer does (and as `pinboard schedules
   * run` does), says in the process's log what it made, and tells the open pages; returns what it did.
   */
  runSchedules(): ScheduleRun;
}

/** How often the page's process runs the schedules that are due, when it is not told. */
export const DEFAULT_SCHEDULES_EVERY_MS = 60_000;

const MAX_BODY = 2 * 1024 * 1024;

/** A request the process refuses before it reaches the board (not JSON, too large, from another site). */
class RequestProblem extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

function usage(message: string): BoardRefusal {
  return new BoardRefusal("usage", message);
}

export function statusOfRefusal(code: RefusalCode): number {
  switch (code) {
    case "stale":
      return 409;
    case "not-found":
    case "no-board":
      return 404;
    case "busy":
      return 503;
    default:
      return 422;
  }
}

type Body = Record<string, unknown>;

async function readBody(req: IncomingMessage): Promise<Body> {
  const type = String(req.headers["content-type"] ?? "");
  if (!/^application\/json\b/i.test(type)) {
    throw new RequestProblem(415, "usage", "Refused: a write is sent as JSON (Content-Type: application/json); nothing was written.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY) throw new RequestProblem(413, "usage", "Refused: the request is larger than 2 MB; nothing was written.");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RequestProblem(400, "usage", "Refused: the request's body is not JSON; nothing was written.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RequestProblem(400, "usage", "Refused: the request's body must be one JSON object; nothing was written.");
  return value as Body;
}

function optionalText(body: Body, key: string, what: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw usage(`Refused: ${what} must be a text; nothing was written.`);
  return value;
}

function requiredText(body: Body, key: string, what: string): string {
  const value = optionalText(body, key, what);
  if (value === undefined) throw usage(`Refused: the request has no ${what}; nothing was written.`);
  return value;
}

function textList(body: Body, key: string, what: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw usage(`Refused: ${what} must be a list of texts; nothing was written.`);
  return value as string[];
}

function cardIdOf(text: string): CardId {
  let decoded: string;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    decoded = text;
  }
  const id = parseCardId(decoded);
  if (id === undefined) throw new BoardRefusal("not-found", `No card #${decoded} on the board ("${decoded}" is not a card id).`);
  return id;
}

function relationList(body: Body, key: string): Array<{ kind: string; to: CardId }> | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw usage(`Refused: ${key} must be a list of { kind, to }; nothing was written.`);
  return value.map((item) => {
    const entry = item as Record<string, unknown>;
    if (typeof item !== "object" || item === null || typeof entry.kind !== "string" || (typeof entry.to !== "number" && typeof entry.to !== "string")) {
      throw usage(`Refused: each of ${key} must be { kind: <kind>, to: <card id> }; nothing was written.`);
    }
    const to = typeof entry.to === "number" ? entry.to : parseCardId(entry.to);
    if (to === undefined) throw usage(`Refused: "${String(entry.to)}" is not a card id; nothing was written.`);
    return { kind: entry.kind, to };
  });
}

function isYamlValue(value: unknown): value is YamlValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isYamlValue);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).every(isYamlValue);
  return false;
}

function changesOf(body: Body): CardChanges {
  const raw = body.changes;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw usage("Refused: the request has no changes ({ changes: { … } }); nothing was written.");
  const input = raw as Body;
  const changes: CardChanges = {};
  const title = optionalText(input, "title", "the title");
  if (title !== undefined) changes.title = title;
  const type = optionalText(input, "type", "the type");
  if (type !== undefined) changes.type = type;
  const description = optionalText(input, "description", "the description");
  if (description !== undefined) changes.description = description;
  if (input.status === null) changes.status = null;
  else {
    const status = optionalText(input, "status", "the status");
    if (status !== undefined) changes.status = status;
  }
  if (input.color === null) changes.color = null;
  else {
    const color = optionalText(input, "color", "the colour");
    if (color !== undefined) changes.color = color;
  }
  const addTags = textList(input, "addTags", "addTags");
  if (addTags) changes.addTags = addTags;
  const removeTags = textList(input, "removeTags", "removeTags");
  if (removeTags) changes.removeTags = removeTags;
  const addRelations = relationList(input, "addRelations");
  if (addRelations) changes.addRelations = addRelations;
  const removeRelations = relationList(input, "removeRelations");
  if (removeRelations) changes.removeRelations = removeRelations;
  if (input.addAttachments !== undefined && input.addAttachments !== null) {
    if (!Array.isArray(input.addAttachments)) throw usage("Refused: addAttachments must be a list of { path, lines }; nothing was written.");
    changes.addAttachments = input.addAttachments.map((item) => {
      const entry = item as Record<string, unknown>;
      if (typeof item !== "object" || item === null || typeof entry.path !== "string" || (entry.lines !== undefined && typeof entry.lines !== "string")) {
        throw usage('Refused: each attachment must be { path: "<path in the repository>", lines: "<lines>" }; nothing was written.');
      }
      return { path: entry.path, ...(typeof entry.lines === "string" && entry.lines.trim() !== "" ? { lines: entry.lines.trim() } : {}) };
    });
  }
  if (input.removeAttachments !== undefined && input.removeAttachments !== null) {
    if (!Array.isArray(input.removeAttachments)) throw usage("Refused: removeAttachments must be a list of { path, lines }; nothing was written.");
    changes.removeAttachments = input.removeAttachments.map((item) => {
      const entry = item as Record<string, unknown>;
      if (typeof item !== "object" || item === null || typeof entry.path !== "string" || (entry.lines !== undefined && typeof entry.lines !== "string")) {
        throw usage('Refused: each attachment to remove must be { path: "<path as the card keeps it>", lines: "<lines>" }; nothing was written.');
      }
      return { path: entry.path, ...(typeof entry.lines === "string" && entry.lines.trim() !== "" ? { lines: entry.lines.trim() } : {}) };
    });
  }
  const fields = fieldsOf(input.fields);
  if (fields) changes.fields = fields;
  return changes;
}

/** How many paths one check looks at: a paste of more than this is no list of files a person picked. */
const MAX_CHECKED = 200;

/**
 * POST /api/attachments/check: each path a person gave (pasted, dropped, chosen), as the card would
 * keep it (the core's `attachmentForm` for a path of this machine: in the repository, the workspace,
 * a project the host knows, or the home folder as `<home>/…`), whether something is there, and its
 * name, kind and place; or why it cannot be attached (outside all of these, or a text the guard
 * refuses). Writes nothing.
 */
function checkAttachments(ctx: BoardContext, places: AttachmentPlaces, paths: string[]): AttachmentCheck[] {
  const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
  const scope = { dir: ctx.dir, root: ctx.root, home: ctx.home, workspace: workspaceOf(ctx.root, config), ...(ctx.sanitizer ? { sanitizer: ctx.sanitizer } : {}) };
  const names = readPrivateNames(ctx.dir);
  return paths.slice(0, MAX_CHECKED).map((given): AttachmentCheck => {
    const text = given.trim();
    const lined = /^(.+?):(\d+(?:-\d+)?)$/.exec(text);
    const body = lined ? lined[1]! : text;
    const lines = lined ? lined[2]! : undefined;
    if (body === "") return { given, exists: false, refused: "No path." };
    const name = path.basename(body.replace(/[\\/]+$/, ""));
    // The file's own name passes the guard, as a copy's name will.
    const unsafeName = findUnsafe(scope, name, names);
    if (unsafeName) return { given, exists: false, refused: unsafeWords(unsafeName, "this file's name") };
    if (isMachinePath(body, ctx.home)) {
      const absolute = path.resolve(expandHomeRelative(body, ctx.home));
      const here = statOf(absolute);
      const form = attachmentForm(places, body);
      if (form === undefined) {
        // Not in the workspace nor under the home folder: no link, but a copy into the board may still be made.
        return {
          given,
          ...(lines ? { lines } : {}),
          name,
          kind: attachmentKind(name, here.folder),
          exists: here.exists,
          ...(here.size !== undefined ? { size: here.size } : {}),
          copyable: here.copyable,
          linkRefused: "It is not in a project of the workspace or under the home folder, so a card cannot link to it: copy it into the board instead."
        };
      }
      const unsafe = findUnsafe(scope, form.path, names);
      if (unsafe) return { given, exists: false, refused: unsafeWords(unsafe, "this path") };
      const view = viewAttachment(places, { path: form.path, ...(lines ? { lines } : {}) });
      return { given, path: form.path, ...(lines ? { lines } : {}), name: view.name, kind: view.kind, ...(view.place ? { place: view.place } : {}), where: attachmentWhere(view), exists: here.exists, ...(here.size !== undefined ? { size: here.size } : {}), copyable: here.copyable };
    }
    const unsafe = findUnsafe(scope, body, names);
    if (unsafe) return { given, exists: false, refused: unsafeWords(unsafe, "this path") };
    const view = viewAttachment(places, { path: body, ...(lines ? { lines } : {}) });
    const here = view.absolute !== undefined ? statOf(view.absolute) : { exists: false, folder: false, copyable: false };
    return {
      given,
      path: body,
      ...(lines ? { lines } : {}),
      name: view.name,
      kind: view.kind,
      ...(view.place ? { place: view.place } : {}),
      where: attachmentWhere(view),
      exists: view.exists,
      ...(here.size !== undefined ? { size: here.size } : {}),
      copyable: here.copyable && view.place !== "board"
    };
  });
}

/** What is at a path of this machine, a link not followed: whether something is there, a folder, a regular file's size (copyable). */
function statOf(absolute: string): { exists: boolean; folder: boolean; size?: number; copyable: boolean } {
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) return { exists: fs.existsSync(absolute), folder: false, copyable: false };
    return { exists: true, folder: stat.isDirectory(), ...(stat.isFile() ? { size: stat.size } : {}), copyable: stat.isFile() };
  } catch {
    return { exists: false, folder: false, copyable: false };
  }
}

/**
 * A change's `copyAttachments`: each a file of this machine by its path, or a card's link to copy
 * (`<home>/…`, `api:src/x.ts`), found here with the projects the host knows, so that the core reads
 * the file it names.
 */
function copiesOf(input: Body, places: AttachmentPlaces): AttachmentCopy[] | undefined {
  const value = input.copyAttachments;
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw usage("Refused: copyAttachments must be a list of { path, lines, large }; nothing was written.");
  return value.map((item) => {
    const entry = item as Record<string, unknown>;
    if (typeof item !== "object" || item === null || typeof entry.path !== "string" || (entry.lines !== undefined && typeof entry.lines !== "string") || (entry.large !== undefined && typeof entry.large !== "boolean")) {
      throw usage('Refused: each file to copy must be { path: "<path>", lines: "<lines>", large: true|false }; nothing was written.');
    }
    const given = entry.path.trim();
    const found = isMachinePath(given, places.home) ? undefined : resolveAttachment(places, given);
    const source = found?.found === "file" && found.place !== "board" ? found.absolute : given;
    return { path: source, ...(typeof entry.lines === "string" && entry.lines.trim() !== "" ? { lines: entry.lines.trim() } : {}), ...(entry.large === true ? { large: true } : {}) };
  });
}

/** Where a dropped card goes in its column: below the card `after` names, or at the top (null); undefined when the move does not say. */
function placeOf(body: Body): CardId | null | undefined {
  const value = body.after;
  if (value === undefined) return undefined;
  if (value === null) return null;
  const id = typeof value === "number" ? (Number.isSafeInteger(value) && value > 0 ? value : undefined) : typeof value === "string" ? parseCardId(value) : undefined;
  if (id === undefined) throw usage(`Refused: "after" names the card the moved card goes below (its id), or null for the top; "${String(value)}" is neither. Nothing was written.`);
  return id;
}

/** A request's `fields`, each a name and a value a card can keep; a field given as null is left out. */
function fieldsOf(value: unknown): Record<string, YamlValue | null> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw usage("Refused: fields must map each field's name to its value; nothing was written.");
  const fields: Record<string, YamlValue | null> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) throw usage(`Refused: "${key}" is not a field name; nothing was written.`);
    if (!isYamlValue(entry)) throw usage(`Refused: the field ${key} holds a value a card cannot keep; nothing was written.`);
    fields[key] = entry;
  }
  return fields;
}

/**
 * A write's `base` (the core's CardBase): what the page read of each part it sets. Absent: none, and
 * the write's `expectUpdated` checks the whole card, as before. A status or a colour may be null (the
 * card had none), and so may a field (the card did not have it).
 */
function baseOf(body: Body): CardBase | undefined {
  const raw = body.base;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw usage("Refused: base must map each part the write sets to its value as it was read; nothing was written.");
  const input = raw as Body;
  const base: CardBase = {};
  for (const key of ["title", "type", "description", "column"] as const) {
    const value = optionalText(input, key, `base.${key}`);
    if (value !== undefined) base[key] = value;
  }
  for (const key of ["status", "color"] as const) {
    if (input[key] === null) base[key] = null;
    else {
      const value = optionalText(input, key, `base.${key}`);
      if (value !== undefined) base[key] = value;
    }
  }
  const fields = fieldsOf(input.fields);
  if (fields) base.fields = fields;
  return base;
}

function newCardOf(body: Body): NewCardInput {
  const description = optionalText(body, "description", "the description");
  const column = optionalText(body, "column", "the column");
  const tags = textList(body, "tags", "tags");
  const relations = relationList(body, "relations");
  // A new card's fields, as the composer in Ready gives them: a field given as null is none.
  const given = fieldsOf(body.fields);
  const fields = given ? (Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null)) as Record<string, YamlValue>) : undefined;
  return {
    type: requiredText(body, "type", "type"),
    title: requiredText(body, "title", "title"),
    ...(column !== undefined && column.trim() !== "" ? { column } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(tags ? { tags } : {}),
    ...(relations ? { relations } : {}),
    ...(fields && Object.keys(fields).length > 0 ? { fields } : {})
  };
}

const BATCH_OPERATIONS: BatchOperationName[] = ["move", "archive", "unarchive", "tags", "project"];

/** POST /api/cards/batch's body as the core's bulk call: the operation, the ids, each card's expected `updated`. */
function batchOf(body: Body, person: string): { as: string; operation: BulkOperation; ids: CardId[]; expectUpdated: Record<string, string> } {
  const name = requiredText(body, "operation", "operation");
  if (!(BATCH_OPERATIONS as string[]).includes(name)) throw usage(`Refused: "${name}" is not an operation of the batch (${BATCH_OPERATIONS.join(", ")}); nothing was written.`);
  const rawIds = body.ids;
  if (!Array.isArray(rawIds)) throw usage("Refused: ids must be a list of card ids; nothing was written.");
  const ids = rawIds.map((value) => {
    const id = typeof value === "number" ? (Number.isSafeInteger(value) && value > 0 ? value : undefined) : typeof value === "string" ? parseCardId(value) : undefined;
    if (id === undefined) throw usage(`Refused: "${String(value)}" is not a card id; nothing was written.`);
    return id;
  });
  const expectUpdated: Record<string, string> = {};
  const given = body.expectUpdated;
  if (given !== undefined && given !== null) {
    if (typeof given !== "object" || Array.isArray(given)) throw usage("Refused: expectUpdated must map each card id to the updated the page read; nothing was written.");
    for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
      if (typeof value !== "string") throw usage(`Refused: expectUpdated["${key}"] must be a time as text; nothing was written.`);
      expectUpdated[key] = value;
    }
  }
  const as = optionalText(body, "as", "as") ?? person;
  let operation: BulkOperation;
  switch (name as BatchOperationName) {
    case "move": {
      const after = placeOf(body);
      operation = { kind: "move", to: requiredText(body, "to", "column to move the cards to (to)"), ...(after !== undefined ? { after } : {}) };
      break;
    }
    case "archive":
      operation = { kind: "archive" };
      break;
    case "unarchive":
      operation = { kind: "unarchive" };
      break;
    case "tags": {
      const add = textList(body, "add", "add");
      const remove = textList(body, "remove", "remove");
      operation = { kind: "tags", ...(add ? { add } : {}), ...(remove ? { remove } : {}) };
      break;
    }
    case "project": {
      if (body.replace !== undefined && typeof body.replace !== "boolean") throw usage("Refused: replace must be true or false; nothing was written.");
      operation = { kind: "project", name: requiredText(body, "project", "project's name (project)"), replace: body.replace === true };
      break;
    }
  }
  return { as, operation, ids, expectUpdated };
}

/** A take's or a renewal's `lease`: minutes above 0, or none (the board's lease). */
function leaseOf(body: Body): number | undefined {
  const value = body.lease;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw usage(`Refused: lease is a number of minutes above 0; ${JSON.stringify(value)} is not one. Nothing was written.`);
  return value;
}

/** The Ready check's `missing`, from a refusal's details, as the page reads it; nothing when the refusal has none. */
function missingOf(details: Record<string, unknown> | undefined): { missing?: ReadyGapInfo[] } {
  const missing = details?.missing;
  return Array.isArray(missing) ? { missing: missing as ReadyGapInfo[] } : {};
}

interface Reply {
  status: number;
  body: unknown;
}

interface Route {
  method: "GET" | "PUT" | "POST";
  pattern: RegExp;
  run: (match: RegExpExecArray, url: URL, body: Body) => Reply;
}

export function createBoardServer(options: BoardServerOptions): BoardServer {
  const ctx = boardContext({
    dir: options.dir,
    ...(options.root ? { root: options.root } : {}),
    ...(options.home ? { home: options.home } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sanitizer ? { sanitizer: options.sanitizer } : {}),
    ...(options.zone ? { zone: options.zone } : {}),
    ...(options.command ? { command: options.command } : {})
  });
  const log = options.log ?? ((line: string) => console.error(line));
  // A board that cannot be served is refused now, in the core's words: no board.json, or no person.
  personOf(readBoardConfig(ctx.dir, commandOf(ctx)).config);
  // Where the files the cards cite are: the repository and the board's workspace, read with each request (board.json may change while it is served).
  const editor = (): EditorInfo => editorInfo(ctx.root, workspaceOf(ctx.root, readBoardConfig(ctx.dir, commandOf(ctx)).config));
  // The projects a host knows on this machine (a desktop app's workspace): asked with each request, as they may change while it runs.
  const projects = (): ReadonlyArray<{ name: string; folder: string }> => {
    try {
      return options.projects?.() ?? [];
    } catch (error) {
      log(`Pinboard: the host's projects could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  };
  const detail = (id: CardId) => cardDetail(ctx, editor(), id, { projects: projects() });
  const page = new PageFiles(options.pageDir);
  const stream = new BoardStream(ctx, {
    debounceMs: options.debounceMs ?? 120,
    settleMs: options.settleMs ?? 10_000,
    keepAliveMs: options.keepAliveMs ?? 25_000,
    watch: options.watch ?? true,
    log
  });
  let server: http.Server | undefined;
  let port: number | undefined;

  const person = (): string => personOf(readBoardConfig(ctx.dir, commandOf(ctx)).config).id;

  // The schedules (core/schedules.ts): while the process listens, it makes the cards of those that are due, once at its
  // start and then on its timer, and says in its log what it made. It makes them through the core, as the command does.
  const timers: ScheduleTimers = options.timers ?? { setInterval: (run, ms) => setInterval(run, ms), clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout) };
  const every = options.schedulesEveryMs ?? DEFAULT_SCHEDULES_EVERY_MS;
  let scheduleTimer: unknown;
  let lastFailure = "";
  const schedules = (): ScheduleRun => {
    const result = runSchedules(ctx);
    for (const entry of result.entries) if (entry.outcome !== "held") log(`Pinboard: ${entry.words}`);
    if (result.events.length > 0) {
      stream.scan();
      stream.tell("schedules", {});
    }
    return result;
  };
  /** The timer's run: a board another writer holds is tried at the next tick; any other failure is said once, until it changes. */
  const scheduledRun = (): void => {
    try {
      schedules();
      lastFailure = "";
    } catch (error) {
      if (isBoardRefusal(error) && error.code === "busy") return;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastFailure) log(`Pinboard: the schedules could not run: ${message}`);
      lastFailure = message;
    }
  };
  const scheduleWritten = (result: { name?: string; schedule?: { name: string; zone: string }; file: string; next?: string; events: Parameters<typeof eventItem>[0][] }, status = 200, dryRun = false): Reply => {
    const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
    if (!dryRun) {
      stream.scan();
      stream.tell("schedules", {});
    }
    const payload: ScheduleWritePayload = {
      name: result.schedule?.name ?? result.name ?? "",
      file: result.file,
      ...(result.next ? { next: result.next, ...(result.schedule ? { nextWords: bothWords(Date.parse(result.next), result.schedule.zone) } : {}) } : {}),
      events: dryRun ? [] : result.events.map((event) => eventItem(event, config)),
      ...(dryRun ? { dryRun: true } : {})
    };
    return { status, body: payload };
  };
  const scheduleName = (text: string): string => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };

  /** A write's answer: the card as it is now, its tile, the events it appended. The stream tells the other pages. */
  const written = (result: WriteResult, status = 200): Reply => {
    const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
    stream.scan();
    const payload: WritePayload = {
      card: detail(result.card.id),
      summary: summaryOf(ctx, result.card.id),
      events: result.events.map((event) => eventItem(event, config))
    };
    return { status, body: payload };
  };

  const routes: Route[] = [
    { method: "GET", pattern: /^\/api\/board$/, run: () => ({ status: 200, body: boardPayload(ctx, editor(), options.command) }) },
    {
      method: "GET",
      pattern: /^\/api\/items\/([^/]+)$/,
      run: (match, url) => {
        const id = cardIdOf(match[1]!);
        if (url.searchParams.get("open") === "1") {
          // Opening a card clears its notifications (spec 6.3).
          markOpened(ctx, person(), id);
          stream.scan();
        }
        return { status: 200, body: detail(id) };
      }
    },
    {
      method: "PUT",
      pattern: /^\/api\/items\/([^/]+)$/,
      run: (match, _url, body) => {
        const expectUpdated = optionalText(body, "expectUpdated", "expectUpdated");
        // The page asks for the files it attaches under the home folder to be linked as <home>/… (`rewriteHomeAttachments`).
        if (body.rewriteHomeAttachments !== undefined && typeof body.rewriteHomeAttachments !== "boolean") throw usage("Refused: rewriteHomeAttachments must be true or false; nothing was written.");
        const changes = changesOf(body);
        const copies = copiesOf(body.changes as Body, placesOf(editor(), ctx.home, projects(), ctx.dir));
        if (copies) changes.copyAttachments = copies;
        // What the page read of the parts it sets: with it, only a change of those parts since makes the write stale.
        const base = baseOf(body);
        return written(
          updateCard(ctx, cardIdOf(match[1]!), {
            as: person(),
            changes,
            ...(expectUpdated !== undefined ? { expectUpdated } : {}),
            ...(base !== undefined ? { base } : {}),
            ...(body.rewriteHomeAttachments === true ? { rewriteHomeAttachments: true } : {})
          })
        );
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/attachments\/check$/,
      run: (_match, _url, body) => {
        const paths = textList(body, "paths", "paths");
        if (!paths) throw usage("Refused: the request has no paths ({ paths: [ … ] }) to check.");
        const payload: AttachmentCheckPayload = {
          results: checkAttachments(ctx, placesOf(editor(), ctx.home, projects(), ctx.dir), paths),
          copyLimits: { warnBytes: COPY_LIMITS.warnBytes, maxBytes: COPY_LIMITS.maxBytes }
        };
        return { status: 200, body: payload };
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/items$/,
      // The person's own cards are not tagged by:<person>; that tag marks an agent's proposals.
      run: (_match, _url, body) => written(createCards(ctx, person(), [newCardOf(body)], { tagCreator: false })[0]!, 201)
    },
    {
      method: "POST",
      pattern: /^\/api\/items\/([^/]+)\/comments$/,
      run: (match, _url, body) => {
        const expectUpdated = optionalText(body, "expectUpdated", "expectUpdated");
        const text = requiredText(body, "body", "comment (body)");
        return written(addComment(ctx, cardIdOf(match[1]!), { as: person(), body: text, ...(expectUpdated !== undefined ? { expectUpdated } : {}) }));
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/items\/([^/]+)\/move$/,
      run: (match, _url, body) => {
        const expectUpdated = optionalText(body, "expectUpdated", "expectUpdated");
        const comment = optionalText(body, "comment", "the comment");
        const after = placeOf(body);
        // The column the page saw the card in: with it, only another move since makes this one stale.
        const base = baseOf(body);
        return written(
          moveCard(ctx, cardIdOf(match[1]!), {
            as: person(),
            to: requiredText(body, "to", "column to move the card to (to)"),
            ...(comment !== undefined && comment.trim() !== "" ? { comment } : {}),
            ...(expectUpdated !== undefined ? { expectUpdated } : {}),
            ...(after !== undefined ? { after } : {}),
            ...(base !== undefined ? { base: base.column !== undefined ? { column: base.column } : {} } : {})
          })
        );
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/items\/([^/]+)\/archive$/,
      run: (match, _url, body) => {
        const expectUpdated = optionalText(body, "expectUpdated", "expectUpdated");
        return written(archiveCard(ctx, cardIdOf(match[1]!), { as: person(), ...(expectUpdated !== undefined ? { expectUpdated } : {}) }));
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/cards\/batch$/,
      run: (_match, _url, body) => {
        const input = batchOf(body, person());
        const results = bulkWrite(ctx, input);
        stream.scan();
        const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
        const summaries = summariesOf(ctx, results.filter((result) => result.outcome !== "refused").map((result) => result.id));
        const lines: BatchCardResult[] = results.map((result) => {
          const summary = summaries.get(String(result.id));
          return {
            id: result.id,
            outcome: result.outcome,
            ...(result.refusal ? { refused: { code: result.refusal.code, message: result.refusal.message, reason: refusalReason(result.refusal), ...missingOf(result.refusal.details) } } : {}),
            ...(summary ? { summary } : {}),
            ...(result.write && result.outcome !== "refused" ? { events: result.write.events.map((event) => eventItem(event, config)) } : {}),
            ...(result.before ? { before: result.before } : {})
          };
        });
        const count = (outcome: BatchCardResult["outcome"]): number => lines.filter((line) => line.outcome === outcome).length;
        const payload: BatchPayload = { operation: body.operation as BatchOperationName, results: lines, changed: count("changed"), unchanged: count("unchanged"), refused: count("refused") };
        return { status: 200, body: payload };
      }
    },
    // The dispatcher (core/dispatch.ts), for a host that runs agents: one place decides which agent gets which Ready card.
    { method: "GET", pattern: /^\/api\/dispatch$/, run: () => ({ status: 200, body: dispatchView(ctx) }) },
    {
      method: "POST",
      pattern: /^\/api\/take$/,
      run: (_match, _url, body) => {
        const lease = leaseOf(body);
        const result = takeCard(ctx, { as: requiredText(body, "as", "agent that asks (as)"), ...(lease !== undefined ? { leaseMinutes: lease } : {}) });
        if (result.given || result.swept.length > 0) stream.scan();
        return { status: 200, body: result };
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/items\/([^/]+)\/renew$/,
      run: (match, _url, body) => {
        const lease = leaseOf(body);
        const result = renewClaim(ctx, cardIdOf(match[1]!), { as: requiredText(body, "as", "agent that holds the card (as)"), ...(lease !== undefined ? { leaseMinutes: lease } : {}) });
        return written(result);
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/items\/([^/]+)\/release$/,
      run: (match, _url, body) =>
        written(releaseCard(ctx, cardIdOf(match[1]!), { as: requiredText(body, "as", "agent that holds the card (as)"), reason: requiredText(body, "reason", "reason the card goes back (reason)") }))
    },
    // The schedules (core/schedules.ts): the list, and the person's own writes (the page writes as the board's person).
    {
      method: "GET",
      pattern: /^\/api\/schedules$/,
      run: () => {
        const payload: SchedulesPayload = { ...listSchedules(ctx), command: `${options.command ?? "pinboard"} add-ready` };
        return { status: 200, body: payload };
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/schedules$/,
      run: (_match, _url, body) => {
        const card = body.card;
        if (typeof card !== "object" || card === null || Array.isArray(card)) throw usage("Refused: the request has no card for the schedule ({ card: { type, title, … } }); nothing was written.");
        const input = card as Body;
        const tags = textList(input, "tags", "the card's tags");
        const given = fieldsOf(input.fields);
        const fields = given ? (Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null)) as Record<string, YamlValue>) : undefined;
        const description = optionalText(input, "description", "the card's description");
        const zone = optionalText(body, "zone", "the zone");
        const dryRun = body.dryRun === true;
        const result = addSchedule(
          ctx,
          person(),
          {
            name: requiredText(body, "name", "schedule's name (name)"),
            rule: body.rule,
            ...(zone !== undefined ? { zone } : {}),
            card: { type: requiredText(input, "type", "card's type"), title: requiredText(input, "title", "card's title"), ...(description !== undefined ? { description } : {}), ...(tags ? { tags } : {}), ...(fields ? { fields } : {}) }
          },
          { dryRun }
        );
        return scheduleWritten(result, dryRun ? 200 : 201, dryRun);
      }
    },
    {
      method: "PUT",
      pattern: /^\/api\/schedules\/([^/]+)$/,
      run: (match, _url, body) => {
        const changes: ScheduleChanges = {};
        if (body.rule !== undefined) changes.rule = body.rule;
        for (const key of ["zone", "type", "title", "description"] as const) {
          const value = optionalText(body, key, `the ${key}`);
          if (value !== undefined) changes[key] = value;
        }
        const addTags = textList(body, "addTags", "addTags");
        if (addTags) changes.addTags = addTags;
        const removeTags = textList(body, "removeTags", "removeTags");
        if (removeTags) changes.removeTags = removeTags;
        const fields = fieldsOf(body.fields);
        if (fields) changes.fields = fields;
        return scheduleWritten(changeSchedule(ctx, person(), scheduleName(match[1]!), changes));
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/schedules\/([^/]+)\/(pause|resume|remove)$/,
      run: (match) => {
        const name = scheduleName(match[1]!);
        const as = person();
        if (match[2] === "remove") return scheduleWritten(removeSchedule(ctx, as, name));
        return scheduleWritten(match[2] === "pause" ? pauseSchedule(ctx, as, name) : resumeSchedule(ctx, as, name));
      }
    },
    // For a host (a desktop app) that runs the schedules itself, and for whoever wants them run now: the same function as the timer's.
    { method: "POST", pattern: /^\/api\/schedules\/run$/, run: () => ({ status: 200, body: schedules() }) },
    {
      method: "GET",
      pattern: /^\/api\/preferences$/,
      run: () => {
        const read = readPreferences(ctx.dir);
        const payload: PreferencesPayload = { preferences: read.preferences, stored: read.stored, ...(read.problems.length > 0 ? { problems: read.problems } : {}) };
        return { status: 200, body: payload };
      }
    },
    {
      method: "PUT",
      pattern: /^\/api\/preferences$/,
      run: (_match, _url, body) => {
        const preferences = writePreferences(ctx, body);
        // The other pages on this board (a browser tab, an editor's tab) take the new choices too.
        stream.tell("preferences", {});
        const payload: PreferencesPayload = { preferences, stored: true };
        return { status: 200, body: payload };
      }
    },
    {
      method: "GET",
      pattern: /^\/api\/events$/,
      run: (_match, url) => {
        const since = url.searchParams.get("since") ?? "0";
        const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
        const { events, count } = readEvents(ctx.dir);
        let after: typeof events;
        if (/^\d+$/.test(since)) after = events.filter(({ position }) => position > Number(since));
        else if (isIsoTime(since)) after = events.filter(({ event }) => Date.parse(event.at) > Date.parse(since));
        else throw usage(`Refused: since is a count of lines (since=42) or a UTC time (since=2026-10-03T00:52:10Z), not "${since}".`);
        const payload: EventsPayload = { lines: count, events: after.map(({ event, position }) => eventItem(event, config, position)) };
        return { status: 200, body: payload };
      }
    },
    {
      method: "POST",
      pattern: /^\/api\/check\/ack$/,
      run: () => {
        // "Clear all": the person's cursor moves to the end of the log.
        checkBoard(ctx, { as: person(), ack: true, synthesize: !stream.watching });
        stream.scan();
        const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
        return { status: 200, body: notificationsPayload(checkBoard(ctx, { as: person(), synthesize: !stream.watching }), config) };
      }
    },
    {
      method: "GET",
      pattern: /^\/api\/notifications$/,
      run: () => {
        // While the folder is watched, a change made without an event is the watcher's to announce,
        // after the files have been quiet: a check here would catch an agent between writing a card
        // and writing its event line, and announce its change as unknown's.
        const { config } = readBoardConfig(ctx.dir, commandOf(ctx));
        return { status: 200, body: notificationsPayload(checkBoard(ctx, { as: person(), synthesize: !stream.watching }), config) };
      }
    }
  ];

  const sendJson = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
    res.end(text);
  };

  const refuse = (res: ServerResponse, status: number, code: string, message: string, details?: Record<string, unknown>): void => {
    const body: RefusalPayload = {
      refused: code,
      message,
      ...(details
        ? {
            ...(details.card !== undefined ? { card: details.card as CardId } : {}),
            ...missingOf(details),
            ...(typeof details.size === "number" ? { size: details.size } : {}),
            ...(details.confirm === true ? { confirm: true } : {}),
            ...(Array.isArray(details.parts) && details.parts.every((part) => typeof part === "string") ? { parts: details.parts as string[] } : {})
          }
        : {})
    };
    sendJson(res, status, body);
  };

  /**
   * POST /api/items/:id/attachments/upload?name=<file name>[&lines=…][&large=1][&expectUpdated=…]: a
   * copy into the board from a file's bytes, for a page with no host to read the file from its path
   * (a browser: a dropped or chosen file has its bytes). The body is the file, as
   * application/octet-stream (no other site's page can send that without asking first), at most
   * COPY_LIMITS.maxBytes; the core checks it as any copy (its size, a text's content, its name).
   */
  const upload = async (req: IncomingMessage, res: ServerResponse, id: CardId, url: URL): Promise<void> => {
    if (!/^application\/octet-stream\b/i.test(String(req.headers["content-type"] ?? ""))) {
      throw new RequestProblem(415, "usage", "Refused: a file to copy is sent as its bytes (Content-Type: application/octet-stream); nothing was written.");
    }
    const name = url.searchParams.get("name");
    if (name === null || name.trim() === "") throw usage("Refused: the upload has no name (?name=<the file's name>); nothing was written.");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > COPY_LIMITS.maxBytes) {
        throw new RequestProblem(413, "attachment", `Refused: the file is larger than ${COPY_LIMITS.maxBytes / (1024 * 1024)} MB, the most a copy into the board may be (it goes into git with the board); nothing was written. Link to it instead.`);
      }
      chunks.push(buffer);
    }
    const lines = url.searchParams.get("lines");
    const expectUpdated = url.searchParams.get("expectUpdated");
    const reply = written(
      updateCard(ctx, id, {
        as: person(),
        changes: { copyAttachments: [{ name, bytes: Buffer.concat(chunks), ...(lines ? { lines } : {}), ...(url.searchParams.get("large") === "1" ? { large: true } : {}) }] },
        ...(expectUpdated ? { expectUpdated } : {})
      })
    );
    sendJson(res, reply.status, reply.body);
  };

  /** The Host a browser sends to this process; anything else is a page of another site reaching it through DNS. */
  const hostAllowed = (req: IncomingMessage): boolean => {
    if (port === undefined) return true;
    const host = String(req.headers.host ?? "").toLowerCase();
    return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
  };

  const originAllowed = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (port === undefined) return false;
    return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
  };

  const respond = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!hostAllowed(req)) {
      refuse(res, 403, "host", "Refused: this process answers only to 127.0.0.1 and localhost on its own port.");
      return;
    }
    if (url.pathname === "/api/stream") {
      if (method !== "GET") {
        refuse(res, 405, "usage", "The stream is read with GET.");
        return;
      }
      const since = url.searchParams.get("since");
      stream.connect(req, res, since !== null && /^\d+$/.test(since) ? Number(since) : undefined);
      return;
    }
    const uploading = /^\/api\/items\/([^/]+)\/attachments\/upload$/.exec(url.pathname);
    if (uploading) {
      if (method !== "POST") {
        sendJson(res, 405, { refused: "usage", message: `${url.pathname} answers POST.` }, { Allow: "POST" });
        return;
      }
      if (!originAllowed(req)) {
        refuse(res, 403, "origin", "Refused: a write from another site; nothing was written.");
        return;
      }
      await upload(req, res, cardIdOf(uploading[1]!), url);
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      const matching = routes.filter((route) => route.pattern.test(url.pathname));
      const route = matching.find((candidate) => candidate.method === method);
      if (!route) {
        if (matching.length > 0) sendJson(res, 405, { refused: "usage", message: `${url.pathname} answers ${matching.map((entry) => entry.method).join(", ")}.` }, { Allow: matching.map((entry) => entry.method).join(", ") });
        else refuse(res, 404, "not-found", `No route ${method} ${url.pathname}.`);
        return;
      }
      if (method !== "GET" && !originAllowed(req)) {
        refuse(res, 403, "origin", "Refused: a write from another site; nothing was written.");
        return;
      }
      const body = method === "GET" ? {} : await readBody(req);
      const reply = route.run(route.pattern.exec(url.pathname)!, url, body);
      sendJson(res, reply.status, reply.body);
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      refuse(res, 405, "usage", "The page's files are read with GET.");
      return;
    }
    if (!page.serve(req, res, url.pathname)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found.\n");
    }
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    respond(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (isBoardRefusal(error)) refuse(res, statusOfRefusal(error.code), error.code, error.message, error.details);
      else if (error instanceof RequestProblem) refuse(res, error.status, error.code, error.message);
      else {
        const message = error instanceof Error ? error.message : String(error);
        log(`Pinboard: ${req.method} ${req.url} failed: ${message}`);
        sendJson(res, 500, { error: message });
      }
    });
  };

  return {
    ctx,
    stream,
    handle,
    listen: (wanted = 0) =>
      new Promise((resolve, reject) => {
        const created = http.createServer(handle);
        created.once("error", reject);
        created.listen(wanted, "127.0.0.1", () => {
          created.off("error", reject);
          server = created;
          port = (created.address() as AddressInfo).port;
          stream.start();
          // The schedules: what is due now (a time missed while nothing ran included), then on the timer.
          if (every > 0) {
            scheduledRun();
            scheduleTimer = timers.setInterval(scheduledRun, every);
            (scheduleTimer as { unref?: () => void } | undefined)?.unref?.();
          }
          resolve({ url: `http://127.0.0.1:${port}/`, port });
        });
      }),
    runSchedules: schedules,
    close: () =>
      new Promise((resolve) => {
        if (scheduleTimer !== undefined) timers.clearInterval(scheduleTimer);
        scheduleTimer = undefined;
        stream.close();
        if (!server) {
          resolve();
          return;
        }
        const closing = server;
        server = undefined;
        closing.close(() => resolve());
        closing.closeAllConnections();
      })
  };
}
