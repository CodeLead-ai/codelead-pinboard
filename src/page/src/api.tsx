import type {
  AttachmentCheckPayload,
  BatchInput,
  BatchPayload,
  BoardPayload,
  CardBaseInput,
  CardChangesInput,
  CardDetail,
  CardId,
  MoveInput,
  NewCardInput,
  NotificationsPayload,
  PreferencesDocument,
  PreferencesPayload,
  RefusalPayload,
  ScheduleInput,
  SchedulesPayload,
  ScheduleWritePayload,
  UpdateInput,
  WritePayload
} from "../../server/contract.js";

/**
 * The page's calls to its process. A write that sets a part of a card (its title, its description, a
 * field, its column) sends what the page read of that part (`base`) with the `updated` it read, so that
 * the write is refused (409, naming the part) only when someone else changed that very part meanwhile,
 * never because something else on the card changed. A write that only adds or removes (a tag, a
 * relation, an attachment, a comment) overwrites nothing and sends neither. A refusal comes back with
 * the core's own words.
 */
export class Refused extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** The Ready check's refusal (`code` "ready"): each thing the card does not say yet. */
    public readonly missing: NonNullable<RefusalPayload["missing"]> = [],
    /** A copy into the board (`code` "attachment"): the file's size, and whether it waits on the person's confirmation. */
    public readonly copy: { size?: number; confirm?: boolean } = {},
    /** A stale write that gave its base: the parts someone else changed meanwhile (`description`, `fields.ask`, `column`). */
    public readonly parts: string[] = []
  ) {
    super(message);
  }

  public get stale(): boolean {
    return this.status === 409;
  }
}

async function call<T>(method: string, url: string, body?: unknown, raw?: Blob): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: raw !== undefined ? { "Content-Type": "application/octet-stream" } : body !== undefined ? { "Content-Type": "application/json" } : {},
      ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  } catch {
    throw new Refused(0, "offline", "The board's process does not answer: it may have stopped. Start it again, then try once more.");
  }
  const text = await response.text();
  let data: unknown;
  try {
    data = text === "" ? {} : JSON.parse(text);
  } catch {
    data = { message: text };
  }
  if (!response.ok) {
    const refusal = data as Partial<RefusalPayload> & { error?: string };
    throw new Refused(
      response.status,
      refusal.refused ?? "error",
      refusal.message ?? refusal.error ?? `The process answered ${response.status}.`,
      Array.isArray(refusal.missing) ? refusal.missing : [],
      {
        ...(typeof refusal.size === "number" ? { size: refusal.size } : {}),
        ...(refusal.confirm === true ? { confirm: true } : {})
      },
      Array.isArray(refusal.parts) ? refusal.parts.filter((part): part is string => typeof part === "string") : []
    );
  }
  return data as T;
}

const item = (id: CardId): string => `api/items/${encodeURIComponent(String(id))}`;

export const api = {
  board: (): Promise<BoardPayload> => call("GET", "api/board"),
  /** `open`: the person opened the card, so its notifications clear. */
  card: (id: CardId, open: boolean): Promise<CardDetail> => call("GET", `${item(id)}${open ? "?open=1" : ""}`),
  /**
   * A change of a card: with `base` (what the page read of each part it sets), refused only when one of
   * those parts changed meanwhile. The files it attaches under the home folder are linked as `<home>/…`
   * (the page asks for it: `rewriteHomeAttachments`).
   */
  update: (id: CardId, expectUpdated: string | undefined, changes: CardChangesInput, base?: CardBaseInput): Promise<WritePayload> => {
    const body: UpdateInput = {
      changes,
      ...(expectUpdated !== undefined ? { expectUpdated } : {}),
      ...(base !== undefined ? { base } : {}),
      ...(changes.addAttachments && changes.addAttachments.length > 0 ? { rewriteHomeAttachments: true } : {})
    };
    return call("PUT", item(id), body);
  },
  /** Paths a person gave (pasted, dropped, chosen), each as a card would keep it, and whether a file is there; nothing is written. */
  checkAttachments: (paths: string[]): Promise<AttachmentCheckPayload> => call("POST", "api/attachments/check", { paths }),
  /** A copy into the board from a file's bytes (a dropped or chosen file, with no host to read it from its path). */
  upload: (id: CardId, file: Blob, name: string, options: { lines?: string; large?: boolean; expectUpdated?: string } = {}): Promise<WritePayload> => {
    const query = new URLSearchParams({ name, ...(options.lines ? { lines: options.lines } : {}), ...(options.large ? { large: "1" } : {}), ...(options.expectUpdated ? { expectUpdated: options.expectUpdated } : {}) });
    return call("POST", `${item(id)}/attachments/upload?${query.toString()}`, undefined, file);
  },
  create: (input: NewCardInput): Promise<WritePayload> => call("POST", "api/items", input),
  /** A comment is appended: it overwrites nothing, so it is sent without the `updated` the page read. */
  comment: (id: CardId, body: string): Promise<WritePayload> => call("POST", `${item(id)}/comments`, { body }),
  /**
   * `after`: where the card was dropped in the column, below that card or at the top (null); left out,
   * the top. `column`: the column the page saw the card in; with it, the move is refused only when the
   * card is in another column now, not when a comment or anything else arrived meanwhile.
   */
  move: (id: CardId, to: string, expectUpdated?: string, comment?: string, after?: CardId | null, column?: string): Promise<WritePayload> => {
    const body: MoveInput = {
      to,
      ...(expectUpdated !== undefined ? { expectUpdated } : {}),
      ...(comment !== undefined ? { comment } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(column !== undefined ? { base: { column } } : {})
    };
    return call("POST", `${item(id)}/move`, body);
  },
  archive: (id: CardId, expectUpdated?: string): Promise<WritePayload> => call("POST", `${item(id)}/archive`, { expectUpdated }),
  notifications: (): Promise<NotificationsPayload> => call("GET", "api/notifications"),
  /** The board's view preferences on this machine (the theme and background, by default and per project). */
  preferences: (): Promise<PreferencesPayload> => call("GET", "api/preferences"),
  savePreferences: (preferences: PreferencesDocument): Promise<PreferencesPayload> => call("PUT", "api/preferences", preferences),
  /** One operation on several cards: each card's write its own; a refusal is that card's alone. */
  batch: (input: BatchInput): Promise<BatchPayload> => call("POST", "api/cards/batch", input),
  clearAll: (): Promise<NotificationsPayload> => call("POST", "api/check/ack", {}),
  /** The board's schedules, each with its next time in its zone and in UTC, and its last card. */
  schedules: (): Promise<SchedulesPayload> => call("GET", "api/schedules"),
  /** A new schedule, as the board's person; `dryRun`: the board's checks and nothing written (the Ready check's words before saving). */
  addSchedule: (input: ScheduleInput): Promise<ScheduleWritePayload> => call("POST", "api/schedules", input),
  scheduleState: (name: string, verb: "pause" | "resume" | "remove"): Promise<ScheduleWritePayload> => call("POST", `api/schedules/${encodeURIComponent(name)}/${verb}`, {})
};

export function wordsOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
