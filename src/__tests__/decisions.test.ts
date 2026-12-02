import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as root from "../index.js";
import {
  archiveCard,
  boardContext,
  createCard,
  DECIDED_FIELD,
  getCard,
  initBoard,
  lastColumnOf,
  moveCard,
  readBoardConfig,
  updateCard,
  waitsForDecision,
  type BoardContext,
  type DecisionCard
} from "../core/index.js";
import { summaryOf } from "../server/views.js";

/**
 * The rule "this decision waits on the person" (core/decisions.ts): a decision not decided, not
 * archived, not in the board's last column. The page marks such a tile when its ask is missing; a
 * program that shows the board elsewhere uses the same rule, from the core's cards or from the page's
 * payload.
 */

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function board(): Promise<BoardContext> {
  const base = await mkdtemp(path.join(os.tmpdir(), "pinboard-decisions-"));
  roots.push(base);
  fs.mkdirSync(path.join(base, ".git"));
  const ctx = boardContext({ dir: path.join(base, "docs", "codelead", "board"), root: base, home: "/home/tester", now: () => new Date("2026-12-01T10:00:00Z") });
  initBoard(ctx, { name: "test", participants: [{ id: "robin", kind: "person", name: "Robin" }, { id: "claude", kind: "agent", name: "Claude Code" }] });
  return ctx;
}

const COLUMNS = { columns: [{ id: "inbox" }, { id: "pinned" }, { id: "done" }] };
const decision = (more: Partial<DecisionCard> = {}): DecisionCard => ({ type: "decision", column: "pinned", ...more });

describe("waitsForDecision: a decision that still waits on the person", () => {
  it("waits while it is not decided; a decision written in its fields or said by the payload ends the wait (null and empty are no decision)", () => {
    expect(waitsForDecision(decision(), COLUMNS)).toBe(true);
    expect(waitsForDecision(decision({ fields: {} }), COLUMNS)).toBe(true);
    expect(waitsForDecision(decision({ fields: { [DECIDED_FIELD]: null } }), COLUMNS)).toBe(true);
    expect(waitsForDecision(decision({ fields: { [DECIDED_FIELD]: "" } }), COLUMNS)).toBe(true);
    expect(waitsForDecision(decision({ decided: false }), COLUMNS)).toBe(true);
    expect(waitsForDecision(decision({ fields: { [DECIDED_FIELD]: { option: "Yes", by: "robin", on: "2026-12-01" } } }), COLUMNS)).toBe(false);
    expect(waitsForDecision(decision({ decided: true }), COLUMNS)).toBe(false);
  });

  it("does not wait in the board's last column, whatever its name, nor archived, nor when the card is no decision", () => {
    expect(waitsForDecision(decision({ column: "done" }), COLUMNS)).toBe(false);
    expect(waitsForDecision(decision({ column: "inbox" }), COLUMNS)).toBe(true);
    const own = { columns: [{ id: "todo" }, { id: "shipped" }] };
    expect(waitsForDecision(decision({ column: "shipped" }), own)).toBe(false);
    expect(waitsForDecision(decision({ column: "todo" }), own)).toBe(true);
    expect(waitsForDecision(decision({ archived: "2026-12-01T10:00:00Z" }), COLUMNS)).toBe(false);
    for (const type of ["task", "question", "note", "idea", "review"]) expect(waitsForDecision(decision({ type }), COLUMNS), type).toBe(false);
  });

  it("lastColumnOf: the last of the board's columns, none on a board without columns", () => {
    expect(lastColumnOf(COLUMNS)).toBe("done");
    expect(lastColumnOf({ columns: [] })).toBeUndefined();
    // A board without columns has no last column: every decision there waits until it is decided.
    expect(waitsForDecision(decision({ column: "anywhere" }), { columns: [] })).toBe(true);
  });

  it("reads the core's cards and board.json, and the page's payload, the same way, through a decision's life", async () => {
    const ctx = await board();
    const config = readBoardConfig(ctx.dir).config;
    createCard(ctx, "claude", { type: "decision", title: "Which store?", fields: { ask: "Which store do we use? Postgres or SQLite; I recommend SQLite." } });
    createCard(ctx, "claude", { type: "task", title: "Write the tests" });
    const both = (id: number): [boolean, boolean] => [waitsForDecision(getCard(ctx, id).card, config), waitsForDecision(summaryOf(ctx, id), config)];
    expect(both(1)).toEqual([true, true]);
    expect(both(2)).toEqual([false, false]);
    updateCard(ctx, 1, { as: "robin", changes: { fields: { [DECIDED_FIELD]: { option: "SQLite", by: "robin", on: "2026-12-01" } } } });
    expect(both(1)).toEqual([false, false]);
    updateCard(ctx, 1, { as: "robin", changes: { fields: { [DECIDED_FIELD]: null } } });
    expect(both(1)).toEqual([true, true]);
    moveCard(ctx, 1, { as: "robin", to: lastColumnOf(config)! });
    expect(both(1)).toEqual([false, false]);
    moveCard(ctx, 1, { as: "robin", to: "pinned" });
    archiveCard(ctx, 1, { as: "robin" });
    expect(both(1)).toEqual([false, false]);
  });

  it("is exported from the core and from the package's root entry", () => {
    expect(root.waitsForDecision).toBe(waitsForDecision);
    expect(root.lastColumnOf).toBe(lastColumnOf);
  });
});
