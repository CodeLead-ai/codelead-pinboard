import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBoardInit, runBoardNew, runBoardSet, runBoardShow, runBoardValidate, type BoardCliDependencies } from "../cli/board.js";
import { boardContext, getCard } from "../core/index.js";

/**
 * The commands an agent uses for attachments: `set --attach` with a path of this machine (a home
 * folder file as `<home>/…`, with no --rewrite-paths), `--copy` and `--large`, `--detach`, and `show`
 * with each attachment's place on this machine. Made-up files in a temporary folder only.
 */
const bases: string[] = [];
afterEach(async () => {
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

async function terminal(): Promise<{ base: string; home: string; root: string; dir: string; deps: BoardCliDependencies; said: () => string }> {
  const base = await mkdtemp(path.join(os.tmpdir(), "pinboard-attach-cli-"));
  bases.push(base);
  const home = path.join(base, "home");
  const root = path.join(home, "projects", "my-app");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(home, "Documents"), { recursive: true });
  fs.writeFileSync(path.join(home, "Documents", "brief.pdf"), "%PDF-1.7\u0000made up");
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "plan.md"), "# The plan\n");
  const lines: string[] = [];
  let time = Date.parse("2026-12-01T10:00:00Z");
  const deps: BoardCliDependencies = { cwd: () => root, output: (line) => lines.push(line), now: () => new Date((time += 1000)), home };
  expect(await runBoardInit({ name: "my-app", person: ["robin:Robin"], agent: ["claude:Claude Code"] }, deps)).toBe(0);
  expect(await runBoardNew({ as: "robin", type: "task", title: "Write the plan" }, deps)).toBe(0);
  lines.splice(0);
  return { base, home, root, dir: path.join(root, "docs", "codelead", "board"), deps, said: () => lines.splice(0).join("\n") };
}

describe("attachments by the commands", () => {
  it("set --attach takes an absolute path under the home folder as <home>/…, and one in the repository as its path there; --rewrite-paths still works", async () => {
    const t = await terminal();
    expect(await runBoardSet("1", { as: "claude", attach: [path.join(t.home, "Documents", "brief.pdf"), `${path.join(t.root, "docs", "plan.md")}:3-9`] }, t.deps)).toBe(0);
    expect(t.said()).toBe(["#1: attached <home>/Documents/brief.pdf; attached docs/plan.md:3-9.", "a path of this machine is written as <home>/Documents/brief.pdf", "a path of this machine is written as docs/plan.md"].join("\n"));
    const ctx = boardContext({ dir: t.dir, root: t.root, home: t.home });
    expect(getCard(ctx, 1).card.attachments).toEqual([{ path: "<home>/Documents/brief.pdf" }, { path: "docs/plan.md", lines: "3-9" }]);
    expect(await runBoardSet("1", { as: "robin", attach: ["~/Documents/notes.txt"], rewritePaths: true, body: `From ${t.home}/Documents.` }, t.deps)).toBe(0);
    expect(getCard(ctx, 1).card.description).toBe("From <home>/Documents.");
    // A path outside the home folder and the workspace: refused, exit 1, with the copy as the way out.
    const outside = path.join(t.base, "elsewhere.txt");
    fs.writeFileSync(outside, "made up\n");
    expect(await runBoardSet("1", { as: "robin", attach: [outside] }, t.deps)).toBe(1);
    expect(t.said()).toContain("copy it into the board instead (--copy)");
  });

  it("show prints each attachment with its place on this machine, 'not here', or 'copy in the board'", async () => {
    const t = await terminal();
    await runBoardSet("1", { as: "robin", attach: ["<home>/Documents/brief.pdf", "api:design/flow.png", "docs/plan.md:3"] }, t.deps);
    t.said();
    const source = path.join(t.base, "sketch.png");
    fs.writeFileSync(source, Buffer.from([0x89, 0x50, 0, 1]));
    expect(await runBoardSet("1", { as: "robin", attach: [source], copy: true }, t.deps)).toBe(0);
    expect(t.said()).toBe("#1: attached a copy in the board, docs/codelead/board/attachments/0001/sketch.png.");
    t.said();
    expect(await runBoardShow("1", {}, t.deps)).toBe(0);
    const shown = t.said();
    expect(shown).toContain(`attachments:\n  <home>/Documents/brief.pdf  ${path.join(t.home, "Documents", "brief.pdf")}\n  api:design/flow.png  not here\n  docs/plan.md:3  ${path.join(t.root, "docs", "plan.md")}\n  docs/codelead/board/attachments/0001/sketch.png  (copy in the board) ${path.join(t.dir, "attachments", "0001", "sketch.png")}`);
    expect(await runBoardShow("1", { json: true }, t.deps)).toBe(0);
    const json = JSON.parse(t.said()) as { attachments: Array<Record<string, unknown>> };
    expect(json.attachments[0]).toMatchObject({ label: "<home>/Documents/brief.pdf", where: "home folder · Documents/", exists: true, file: path.join(t.home, "Documents", "brief.pdf") });
    expect(json.attachments[1]).toMatchObject({ label: "api:design/flow.png", exists: false });
    expect(json.attachments[3]).toMatchObject({ where: "in the board", copy: true });
    expect(await runBoardValidate({}, t.deps)).toBe(0);
  });

  it("--copy copies by the same rules: --large confirms 5 MB or more, a secret in a text refuses it; --detach takes it off with its file", async () => {
    const t = await terminal();
    const big = path.join(t.base, "recording.mp4");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 5 * 1024 * 1024 + 1);
    expect(await runBoardSet("1", { as: "claude", attach: [big], copy: true }, t.deps)).toBe(1);
    expect(t.said()).toContain("the command takes --large");
    expect(await runBoardSet("1", { as: "claude", attach: [big], copy: true, large: true, json: true }, t.deps)).toBe(0);
    const written = JSON.parse(t.said()) as { events: Array<{ kind: string; data: Record<string, unknown> }> };
    expect(written.events[0]).toMatchObject({ kind: "attachment.added", data: { path: "docs/codelead/board/attachments/0001/recording.mp4", copy: true, size: 5 * 1024 * 1024 + 1 } });
    const secret = path.join(t.base, "app.env");
    fs.writeFileSync(secret, "Server=db;Password=hunter2x;\n");
    expect(await runBoardSet("1", { as: "claude", attach: [secret], copy: true, json: true }, t.deps)).toBe(1);
    expect(JSON.parse(t.said())).toMatchObject({ refused: "secret" });
    // A relative path is read from where the command runs.
    expect(await runBoardSet("1", { as: "claude", attach: ["docs/plan.md"], copy: true }, t.deps)).toBe(0);
    expect(fs.readFileSync(path.join(t.dir, "attachments", "0001", "plan.md"), "utf8")).toBe("# The plan\n");
    t.said();
    expect(await runBoardSet("1", { as: "claude", detach: ["docs/codelead/board/attachments/0001/plan.md"] }, t.deps)).toBe(0);
    expect(t.said()).toBe("#1: removed the attachment docs/codelead/board/attachments/0001/plan.md.");
    expect(fs.existsSync(path.join(t.dir, "attachments", "0001", "plan.md"))).toBe(false);
    // --copy goes with --attach, on one card.
    expect(await runBoardSet("1", { as: "claude", copy: true, title: "x" }, t.deps)).toBe(2);
    expect(t.said()).toBe("--copy goes with --attach: the file to copy into the board.");
  });
});
