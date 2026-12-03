import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addComment, boardContext, BoardRefusal, createCard, getCard, initBoard, moveCard, updateCard, type BoardContext, type Participant } from "../core/index.js";
import { createBoardServer, type RefusalPayload, type WritePayload } from "../server/index.js";

/**
 * A write's base (CardBase): what the writer read of each part it sets. With it, a write is refused as
 * stale only when one of those parts changed since; any other write in between (a comment, an
 * attachment, a tag, a move) no longer makes it stale. Without it, `expectUpdated` checks the whole
 * card, exactly as before.
 */
const PEOPLE: Participant[] = [
  { id: "robin", kind: "person", name: "Robin" },
  { id: "claude", kind: "agent", name: "Claude Code" }
];

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface TestBoard {
  ctx: BoardContext;
  dir: string;
  root: string;
  tick: (seconds?: number) => void;
  now: () => Date;
  file: (id: number) => string;
}

async function newBoard(): Promise<TestBoard> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pinboard-parts-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "plan.md"), "# The plan\n");
  const dir = path.join(root, "docs", "codelead", "board");
  let time = Date.parse("2026-10-04T10:00:00Z");
  const now = (): Date => new Date(time);
  const ctx = boardContext({ dir, root, home: "/home/tester", now });
  initBoard(ctx, { name: "test-workspace", participants: PEOPLE });
  return {
    ctx,
    dir,
    root,
    now,
    tick: (seconds = 60) => {
      time += seconds * 1000;
    },
    file: (id) => {
      const name = fs.readdirSync(path.join(dir, "items")).find((entry) => entry.startsWith(`${String(id).padStart(4, "0")}-`));
      if (!name) throw new Error(`no file for card ${id}`);
      return path.join(dir, "items", name);
    }
  };
}

function refusal(run: () => unknown): BoardRefusal {
  try {
    run();
  } catch (error) {
    if (error instanceof BoardRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("a write with its base: refused only when the part it sets changed since it was read", () => {
  it("saves a description read before an attachment, a comment, a tag and a move were written", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "task", title: "A task", description: "" });
    const read = getCard(board.ctx, 1).card;
    board.tick();
    updateCard(board.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: "docs/plan.md" }] } });
    board.tick();
    addComment(board.ctx, 1, { as: "claude", body: "On it." });
    board.tick();
    updateCard(board.ctx, 1, { as: "claude", changes: { addTags: ["area:cache"] } });
    board.tick();
    moveCard(board.ctx, 1, { as: "robin", to: "backlog" });
    board.tick();
    // The same write without its base is refused, as it always was.
    expect(refusal(() => updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, changes: { description: "The plan, written." } })).code).toBe("stale");
    const written = updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, base: { description: read.description }, changes: { description: "The plan, written." } });
    expect(written.card.description).toBe("The plan, written.");
    expect(written.card.attachments).toEqual([{ path: "docs/plan.md" }]);
    expect(written.card.tags).toEqual(["by:robin", "area:cache"]);
    expect(written.card.thread.map((comment) => comment.body)).toEqual(["On it."]);
    expect(written.events.map((event) => [event.kind, event.data])).toEqual([["item.updated", { fields: ["description"] }]]);
  });

  it("refuses a description someone else changed meanwhile, names the part, and writes nothing", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "task", title: "A task", description: "First words." });
    const read = getCard(board.ctx, 1).card;
    board.tick();
    updateCard(board.ctx, 1, { as: "claude", changes: { description: "The agent's words." } });
    const before = fs.readFileSync(board.file(1), "utf8");
    board.tick();
    const said = refusal(() => updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, base: { description: read.description }, changes: { description: "My words." } }));
    expect(said.code).toBe("stale");
    expect(said.message).toBe(
      "Refused: the description of card #1 changed since it was read (its updated is 2026-10-04T10:01:00Z; the write expected 2026-10-04T10:00:00Z); nothing was written. Read the card again and redo the change."
    );
    expect(said.details).toEqual({ parts: ["description"] });
    expect(fs.readFileSync(board.file(1), "utf8")).toBe(before);
    // Read again (the base is what the card says now): the person's words go over the agent's, by choice.
    const fresh = getCard(board.ctx, 1).card;
    expect(updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, base: { description: fresh.description }, changes: { description: "My words." } }).card.description).toBe("My words.");
  });

  it("names every part that changed, and compares each field, the ask, the status and the colour as the card keeps them", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "decision", title: "Pick one", fields: { ask: "A or B? I recommend A.", options: ["A", "B"] } });
    const read = getCard(board.ctx, 1).card;
    board.tick();
    updateCard(board.ctx, 1, { as: "claude", changes: { title: "Pick one, today", fields: { ask: "A or B? I recommend B." } } });
    board.tick();
    const said = refusal(() =>
      updateCard(board.ctx, 1, {
        as: "robin",
        base: { title: read.title, fields: { ask: read.fields.ask!, options: read.fields.options! } },
        changes: { title: "Pick A or B", fields: { ask: "A or B? I recommend A, still.", options: ["A", "B", "C"] } }
      })
    );
    expect(said.message).toBe("Refused: the title and the ask of card #1 changed since it was read; nothing was written. Read the card again and redo the change.");
    expect(said.details).toEqual({ parts: ["title", "fields.ask"] });
    // No status, no colour and no field yet are each none (null, an empty text, "none" for a colour); a colour by its name is its hex.
    const now = getCard(board.ctx, 1).card;
    const written = updateCard(board.ctx, 1, {
      as: "robin",
      expectUpdated: "2026-10-04T09:00:00Z",
      base: { status: null, color: "", fields: { recommendation: null } },
      changes: { status: "waiting", color: "red", fields: { recommendation: "A" } }
    });
    expect(written.card).toMatchObject({ status: "waiting", color: "#b33f40", fields: { recommendation: "A" } });
    board.tick();
    expect(updateCard(board.ctx, 1, { as: "robin", base: { status: "waiting", color: "red" }, changes: { status: null, color: null } }).card.status).toBeUndefined();
    expect(now.updated).not.toBe(getCard(board.ctx, 1).card.updated);
  });

  it("falls back to the whole card for a part it gives no base for, and lets a write of set changes through", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "task", title: "A task", description: "Words." });
    const read = getCard(board.ctx, 1).card;
    board.tick();
    addComment(board.ctx, 1, { as: "claude", body: "A comment." });
    board.tick();
    // The title has a base; the status has none: the whole card is compared, as without a base.
    const said = refusal(() => updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, base: { title: read.title }, changes: { title: "A task, renamed", status: "late" } }));
    expect(said.code).toBe("stale");
    expect(said.message).toMatch(/^Refused: card #1 changed since it was read \(its updated is/);
    expect(said.details).toBeUndefined();
    // A tag and an attachment set no part: with a base (none to give) they go through whatever the updated.
    const tagged = updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, base: {}, changes: { addTags: ["w5"], addAttachments: [{ path: "docs/plan.md" }] } });
    expect(tagged.card.tags).toEqual(["by:robin", "w5"]);
    // Without a base and with the updated it read, a set change is refused exactly as before.
    expect(refusal(() => updateCard(board.ctx, 1, { as: "robin", expectUpdated: read.updated, changes: { removeTags: ["w5"] } })).message).toMatch(/^Refused: card #1 changed since it was read/);
  });

  it("moves a card read before a comment was written; refuses a move of a card someone moved meanwhile", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "task", title: "A task" });
    const read = getCard(board.ctx, 1).card;
    board.tick();
    addComment(board.ctx, 1, { as: "claude", body: "Started." });
    board.tick();
    const moved = moveCard(board.ctx, 1, { as: "robin", to: "backlog", expectUpdated: read.updated, base: { column: read.column }, comment: "To the backlog." });
    expect(moved.card.column).toBe("backlog");
    expect(moved.events.map((event) => event.kind)).toEqual(["comment.added", "item.moved"]);
    board.tick();
    const said = refusal(() => moveCard(board.ctx, 1, { as: "robin", to: "done", expectUpdated: read.updated, base: { column: read.column } }));
    expect(said.code).toBe("stale");
    expect(said.message).toBe(
      "Refused: the column of card #1 changed since it was read (its updated is 2026-10-04T10:02:00Z; the write expected 2026-10-04T10:00:00Z); nothing was written. Read the card again and redo the change."
    );
    expect(said.details).toEqual({ parts: ["column"] });
    expect(getCard(board.ctx, 1).card.column).toBe("backlog");
    // Without a base, a move keeps the whole card's check.
    expect(refusal(() => moveCard(board.ctx, 1, { as: "robin", to: "done", expectUpdated: read.updated })).message).toMatch(/^Refused: card #1 changed since it was read/);
  });
});

describe("the page's process takes a write's base", () => {
  async function serve(board: TestBoard) {
    const pageDir = path.join(board.root, "page");
    fs.mkdirSync(pageDir, { recursive: true });
    fs.writeFileSync(path.join(pageDir, "index.html"), "<!doctype html><html><body></body></html>");
    const server = createBoardServer({ dir: board.dir, root: board.root, home: "/home/tester", now: board.now, pageDir, watch: false, debounceMs: 20, settleMs: 60, schedulesEveryMs: 0, log: () => undefined });
    const { url } = await server.listen(0);
    closers.push(() => server.close());
    return async <T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> => {
      const response = await fetch(new URL(route, url), { method, headers: body !== undefined ? { "Content-Type": "application/json" } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, body: (await response.json()) as T };
    };
  }

  it("PUT /api/items/:id with a base: written after another write, 409 with the parts when its part changed, 422 for a base that is no map", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "task", title: "A task", description: "" });
    const call = await serve(board);
    const read = getCard(board.ctx, 1).card;
    board.tick();
    await call<WritePayload>("PUT", "/api/items/1", { changes: { addAttachments: [{ path: "docs/plan.md" }] } });
    board.tick();
    const saved = await call<WritePayload>("PUT", "/api/items/1", { expectUpdated: read.updated, base: { description: "" }, changes: { description: "Written after the attachment." } });
    expect(saved.status).toBe(200);
    expect(saved.body.card.card).toMatchObject({ description: "Written after the attachment.", attachments: [{ path: "docs/plan.md" }] });

    board.tick();
    const conflict = await call<RefusalPayload>("PUT", "/api/items/1", { expectUpdated: read.updated, base: { description: "" }, changes: { description: "Mine." } });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({
      refused: "stale",
      message: "Refused: the description of card #1 changed since it was read (its updated is 2026-10-04T10:02:00Z; the write expected 2026-10-04T10:00:00Z); nothing was written. Read the card again and redo the change.",
      parts: ["description"]
    });
    // A field that was not there, and a status that was none, are null.
    const fields = await call<WritePayload>("PUT", "/api/items/1", { expectUpdated: read.updated, base: { status: null, fields: { definitionOfDone: null } }, changes: { status: "late", fields: { definitionOfDone: "npm test passes." } } });
    expect(fields.status).toBe(200);
    expect(fields.body.card.card).toMatchObject({ status: "late", fields: { definitionOfDone: "npm test passes." } });

    const bad = await call<RefusalPayload>("PUT", "/api/items/1", { base: ["description"], changes: { description: "x" } });
    expect(bad.status).toBe(422);
    expect(bad.body.message).toBe("Refused: base must map each part the write sets to its value as it was read; nothing was written.");
    const badText = await call<RefusalPayload>("PUT", "/api/items/1", { base: { title: 4 }, changes: { title: "x" } });
    expect(badText.status).toBe(422);
    expect(badText.body.message).toBe("Refused: base.title must be a text; nothing was written.");
  });

  it("POST /api/items/:id/move with base.column: moved after a comment, 409 naming the column after another move", async () => {
    const board = await newBoard();
    createCard(board.ctx, "robin", { type: "task", title: "A task" });
    const call = await serve(board);
    const read = getCard(board.ctx, 1).card;
    board.tick();
    addComment(board.ctx, 1, { as: "claude", body: "A comment." });
    board.tick();
    const moved = await call<WritePayload>("POST", "/api/items/1/move", { to: "backlog", expectUpdated: read.updated, base: { column: "inbox" } });
    expect(moved.status).toBe(200);
    expect(moved.body.card.card.column).toBe("backlog");
    board.tick();
    const refused = await call<RefusalPayload>("POST", "/api/items/1/move", { to: "done", expectUpdated: read.updated, base: { column: "inbox" } });
    expect(refused.status).toBe(409);
    expect(refused.body.parts).toEqual(["column"]);
    // A comment is appended: it needs no updated at all, and none is asked of it.
    const comment = await call<WritePayload>("POST", "/api/items/1/comments", { body: "Moved on." });
    expect(comment.status).toBe(200);
  });
});
