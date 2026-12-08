import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createBoardCommand, type BoardLog } from "../cli/index.js";
import { agentsGuide, BoardSanitizer, boardContext, initBoard, isPackageGuide, readBoardConfig, type BoardConfig, type SanitizerFactory } from "../core/index.js";
import { buildCode, type Built } from "./built.js";

const COMMANDS = ["init", "check", "list", "show", "new", "reply", "move", "set", "take", "renew", "release", "archive", "unarchive", "validate", "add-ready", "import", "tidy", "schedules", "serve"];

const roots: string[] = [];
let exitCode: typeof process.exitCode;
afterEach(async () => {
  process.exitCode = exitCode;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A board of the test's own, in a repository of its own. */
async function board(): Promise<string> {
  exitCode = process.exitCode;
  const root = await mkdtemp(path.join(os.tmpdir(), "pinboard-host-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  const dir = path.join(root, "docs", "pinboard");
  initBoard(boardContext({ dir, root, home: "/home/tester" }), { name: "test", participants: [{ id: "robin", kind: "person", name: "Robin" }, { id: "claude", kind: "agent", name: "Claude Code" }] });
  return dir;
}

/** A log that keeps what it is told. */
function recorder(): BoardLog & { said: string[]; warned: string[] } {
  const said: string[] = [];
  const warned: string[] = [];
  return { said, warned, say: (line) => said.push(line), warn: (line) => warned.push(line) };
}

/** Each command of a tree with its options and description, as its help gives them. */
function shapeOf(tree: ReturnType<typeof createBoardCommand>): Array<{ name: string; description: string; options: string[] }> {
  return tree.commands.map((command) => ({ name: command.name(), description: command.description(), options: command.options.map((option) => `${option.flags}: ${option.description}`) }));
}

describe("the command tree for a host and for the bin", () => {
  it("is the same commands, options and words under the host's name (board) and the bin's (pinboard)", () => {
    const hosted = createBoardCommand();
    const bin = createBoardCommand({ name: "pinboard" });
    expect([hosted.name(), bin.name()]).toEqual(["board", "pinboard"]);
    expect(hosted.commands.map((command) => command.name())).toEqual(COMMANDS);
    expect(shapeOf(bin)).toEqual(shapeOf(hosted));
    expect(bin.description()).toBe(hosted.description());
    expect(bin.helpInformation()).toContain("Usage: pinboard [options] [command]");
  });

  it("says a command's words through the host's log", async () => {
    const dir = await board();
    const log = recorder();
    await createBoardCommand({ log }).parseAsync(["list", "--board", dir], { from: "user" });
    expect(process.exitCode).toBe(0);
    expect(log.said.join("\n")).toBe(["Inbox (0)", "Backlog (0)", "Ideas (0)", "Pinned (0)", "Ready (0)", "In progress (0)", "For review (0)", "Done (0)"].join("\n"));
    expect(log.warned).toEqual([]);
  });

  it("guards every write with the host's sanitizer when it gives one: what it finds is refused (exit 1), in the guard's words", async () => {
    const dir = await board();
    const stricter: SanitizerFactory = (paths) => {
      const own = new BoardSanitizer(paths);
      return { text: (text) => own.text(text).replaceAll("hunter2", "<redacted>") };
    };
    const write = ["new", "--as", "robin", "--type", "note", "--title", "The login", "--body", "the password is hunter2", "--board", dir];
    const hosted = recorder();
    await createBoardCommand({ log: hosted, sanitizer: stricter }).parseAsync(write, { from: "user" });
    expect(process.exitCode).toBe(1);
    expect(hosted.said.join("\n")).toMatch(/^Refused: the description looks like it holds a secret/);
    expect(fs.readdirSync(path.join(dir, "items"))).toEqual([]);
    // The board's own sanitizer does not know the word: the same command writes the card.
    const plain = recorder();
    await createBoardCommand({ log: plain }).parseAsync(write, { from: "user" });
    expect(process.exitCode).toBe(0);
    expect(plain.said[0]).toMatch(/^Created #1 \(note\) in Inbox: The login/);
  });
});

/** A repository of the test's own with no board yet, and where its board goes. */
async function emptyRepository(): Promise<{ root: string; dir: string }> {
  exitCode = process.exitCode;
  const root = await mkdtemp(path.join(os.tmpdir(), "pinboard-host-init-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  return { root, dir: path.join(root, "docs", "pinboard") };
}

/** The board's AGENTS.md, and the board.json it was written from. */
function guideOf(dir: string): { guide: string; config: BoardConfig } {
  return { guide: fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), config: readBoardConfig(dir).config };
}

describe("the board's AGENTS.md names the commands of the program that made the board", () => {
  const init = ["init", "--name", "test", "--person", "robin:Robin", "--agent", "claude:Claude Code"];

  it("is `pinboard …` for the bin's tree, and names no other program on a board CodeLead does not take part in", async () => {
    const { dir } = await emptyRepository();
    const log = recorder();
    await createBoardCommand({ name: "pinboard", log }).parseAsync([...init, "--board", dir], { from: "user" });
    expect(process.exitCode).toBe(0);
    const { guide, config } = guideOf(dir);
    expect(guide).toBe(agentsGuide(config));
    expect(guide).toContain("(`/loop 30m pinboard check --as <you>`)");
    expect(guide).toContain("`pinboard take --as <you>`");
    expect(guide).not.toMatch(/codelead/i);
    expect(guide).not.toContain("another program's name");
    // What init says to tell the agent names the same command.
    expect(log.said.join("\n")).toContain("run `pinboard check --as claude` at the start of the session");
    // On a board CodeLead takes part in, the guide says once that the commands may be `codelead board …`, and has CodeLead's section.
    const joined = { ...config, participants: [...config.participants, { id: "codelead", kind: "agent" as const, name: "CodeLead" }] };
    const withCodeLead = agentsGuide(joined);
    expect(withCodeLead).toContain("The same commands may be installed under another program's name, as `codelead board …`: when one\nname is not found, try the other.");
    expect(withCodeLead).toContain("## CodeLead on the board");
    // The text a board got before (the sentence on every board) is still the package's own, so a program may write it again.
    const before = guide.replace(
      "(`pinboard --help`).\n",
      "(`pinboard --help`).\nThe same commands may be installed under another program's name, as `codelead board …`: when one\nname is not found, try the other.\n"
    );
    expect(before).not.toBe(guide);
    expect(isPackageGuide(before, config)).toBe(true);
    expect(isPackageGuide(`${before}\nOne more line of the person's.\n`, config)).toBe(false);
  });

  it("is the host's `codelead board …` when the host asks for it: the text as before, and the sentence on the other name", async () => {
    const { dir } = await emptyRepository();
    const log = recorder();
    await createBoardCommand({ name: "board", command: "codelead board", log }).parseAsync([...init, "--board", dir], { from: "user" });
    expect(process.exitCode).toBe(0);
    const { guide, config } = guideOf(dir);
    expect(guide).toBe(agentsGuide(config, { command: "codelead board" }));
    expect(guide).toContain("(`/loop 30m codelead board check --as <you>`)");
    expect(guide).not.toContain("pinboard check");
    expect(guide).toContain("as `pinboard …`: when one name\nis not found, try the other.");
    expect(log.said.join("\n")).toContain("run `codelead board check --as claude` at the start of the session");
    // A host that gives no words of its own gets the package's own, `pinboard`.
    const other = await emptyRepository();
    await createBoardCommand({ log: recorder() }).parseAsync([...init, "--board", other.dir], { from: "user" });
    expect(guideOf(other.dir).guide).toBe(agentsGuide(config));
  });

  it("is `pinboard …` from initBoard with no command, and the command given otherwise", async () => {
    const plain = await emptyRepository();
    initBoard(boardContext({ dir: plain.dir, root: plain.root }), { name: "test", participants: [{ id: "robin", kind: "person", name: "Robin" }] });
    expect(guideOf(plain.dir).guide).toContain("(`/loop 30m pinboard check --as <you>`)");
    const named = await emptyRepository();
    initBoard(boardContext({ dir: named.dir, root: named.root }), { name: "test", participants: [{ id: "robin", kind: "person", name: "Robin" }], command: "acme board" });
    expect(guideOf(named.dir).guide).toContain("(`/loop 30m acme board check --as <you>`)");
  });
});

describe("pinboard init, the package's own bin, end to end", () => {
  let base: string;
  let built: Built;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-bin-"));
    built = buildCode(base);
  }, 60_000);

  afterAll(() => {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  });

  it("writes a board whose AGENTS.md and paragraph for the agent name `pinboard`", () => {
    const root = path.join(base, "app");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, "src"));
    const ran = spawnSync(process.execPath, [built.cli, ...["init", "--name", "app-workspace", "--person", "robin:Robin"]], { cwd: path.join(root, "src"), encoding: "utf8" });
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain("Board created in ../docs/pinboard: board.json, AGENTS.md, events.jsonl, .gitignore, items/, cursors/.");
    expect(ran.stdout).toContain("run `pinboard check --as claude` at the start of the session and whenever asked");
    expect(ran.stdout).not.toContain("codelead board");
    const { guide, config } = guideOf(path.join(root, "docs", "pinboard"));
    expect(guide).toBe(agentsGuide(config));
    expect(guide).toContain("read and write them with the tools you have. `pinboard …` makes the same writes with the\nchecks below, when Pinboard is installed (`pinboard --help`).\n");
    expect(guide).not.toMatch(/codelead/i);
  });
});
