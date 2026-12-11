import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBoardReply } from "../cli/board.js";
import { addComment, boardContext, BoardRefusal, checkBoard, createCard, getCard, gitIsWriting, initBoard, moveCard, parseCardText, readEvents, type BoardContext, type BoardEvent, type Participant } from "../core/index.js";

/**
 * A board shared by git between machines: what a pull, a rebase, a conflict or a checkout leaves in
 * the board's files is no change made without an event, and a reading writes no line for it. Two
 * clones of one repository stand for two machines; where git's own timing is the point, the files
 * are written as git writes them.
 */

const PEOPLE: Participant[] = [
  { id: "robin", kind: "person", name: "Robin" },
  { id: "claude", kind: "agent", name: "Claude Code" }
];

const HAS_GIT = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
/** A test that runs git a dozen times, on a slow machine too. */
const GIT_TIMEOUT = 30_000;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

/** One clock for every machine of a test. */
function clock(): { now: () => Date; tick: (seconds?: number) => void } {
  let time = Date.parse("2026-10-04T10:00:00Z");
  return {
    now: () => new Date(time),
    tick: (seconds = 60) => {
      time += seconds * 1000;
    }
  };
}

interface Ran {
  status: number | null;
  out: string;
}

interface Machine {
  root: string;
  ctx: BoardContext;
  /** Runs git in the machine's clone; throws when git fails, unless `allowFailure`. */
  git: (args: string[], allowFailure?: boolean) => Ran;
  read: (relative: string) => string;
  write: (relative: string, text: string) => void;
  /** Commits the board's folder. */
  commit: (message: string) => void;
  /** `git status --porcelain`: empty when the working tree is clean. */
  status: () => string;
}

/** git with no configuration of this machine's (no hooks, no signing, no default branch), and a fixed author. */
function gitEnv(top: string): NodeJS.ProcessEnv {
  const config = path.join(top, "gitconfig");
  if (!fs.existsSync(config)) fs.writeFileSync(config, "");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[key];
  return {
    ...env,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Tester",
    GIT_AUTHOR_EMAIL: "tester@example.invalid",
    GIT_COMMITTER_NAME: "Tester",
    GIT_COMMITTER_EMAIL: "tester@example.invalid",
    GIT_EDITOR: "true",
    GIT_TERMINAL_PROMPT: "0"
  };
}

function runGit(cwd: string, env: NodeJS.ProcessEnv, args: string[], allowFailure = false): Ran {
  const ran = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  const out = `${ran.stdout ?? ""}${ran.stderr ?? ""}`;
  if (ran.status !== 0 && !allowFailure) throw new Error(`git ${args.join(" ")} failed: ${out}`);
  return { status: ran.status, out };
}

const BOARD = path.join("docs", "pinboard");

/** A bare repository for the machines to share, and the first machine, which makes the board and pushes it. */
async function sharedBoard(time: ReturnType<typeof clock>): Promise<{ top: string; origin: string; first: Machine }> {
  const top = await temporary("pinboard-pull-");
  const origin = path.join(top, "origin.git");
  runGit(top, gitEnv(top), ["init", "-q", "--bare", origin]);
  runGit(top, gitEnv(top), ["--git-dir", origin, "symbolic-ref", "HEAD", "refs/heads/main"]);
  const first = clone(top, origin, "first", time);
  first.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  initBoard(first.ctx, { name: "test-workspace", participants: PEOPLE });
  return { top, origin, first };
}

function clone(top: string, origin: string, name: string, time: ReturnType<typeof clock>, config: string[] = []): Machine {
  const env = gitEnv(top);
  const root = path.join(top, name);
  runGit(top, env, ["clone", "-q", ...config.flatMap((entry) => ["-c", entry]), origin, root]);
  const ctx = boardContext({ dir: path.join(root, BOARD), root, home: "/home/tester", now: time.now });
  const git = (args: string[], allowFailure = false): Ran => runGit(root, env, args, allowFailure);
  return {
    root,
    ctx,
    git,
    read: (relative) => fs.readFileSync(path.join(ctx.dir, relative), "utf8"),
    write: (relative, text) => fs.writeFileSync(path.join(ctx.dir, relative), text, "utf8"),
    commit: (message) => {
      git(["add", "--", BOARD.split(path.sep).join("/")]);
      git(["commit", "-q", "-m", message]);
    },
    status: () => git(["status", "--porcelain"]).out.trim()
  };
}

/** A conflicted file resolved as a person keeps both sides: the markers go, both sides' lines stay; a card keeps the first `updated`. */
function keepBoth(text: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/).filter((line) => !/^(<{7}|={7}|>{7})( |$)/.test(line));
  const out: string[] = [];
  let updated = false;
  let fences = 0;
  for (const line of lines) {
    if (line.trimEnd() === "---") fences += 1;
    if (fences === 1 && line.startsWith("updated: ")) {
      if (updated) continue;
      updated = true;
    }
    out.push(line);
  }
  return out.join(eol);
}

function synthesized(ctx: BoardContext): BoardEvent[] {
  return checkBoard(ctx, { as: "claude" }).synthesized;
}

/** A text as one word for sh, whatever it holds (a space, a quote). */
function shWord(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Runs `git pull --ff-only` in a clone, and `during` in the middle of its checkout: git writes each
 * card file through a smudge filter that holds the first one until `during` is done (ten seconds at
 * most), so the log is already the new one and the cards are not. Whatever `during` does, the pull
 * is let go and waited for before this returns or throws.
 */
async function midPull<T>(top: string, here: Machine, during: () => T): Promise<{ value: T; code: number | null }> {
  const folder = path.join(top, "a filter");
  fs.mkdirSync(folder, { recursive: true });
  const mark = path.join(folder, "mark");
  const go = path.join(folder, "go");
  const script = path.join(folder, "hold.sh");
  fs.writeFileSync(script, 'if [ ! -f "$2" ]; then : > "$1"; i=0; while [ ! -f "$2" ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i+1)); done; fi\nexec cat\n');
  here.git(["config", "filter.hold.smudge", `sh ${shWord(script)} ${shWord(mark)} ${shWord(go)}`]);
  fs.mkdirSync(path.join(here.root, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(here.root, ".git", "info", "attributes"), `${BOARD.split(path.sep).join("/")}/items/*.md filter=hold\n`);

  const pull = spawn("git", ["pull", "-q", "--ff-only"], { cwd: here.root, env: gitEnv(top), stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  pull.stdout.on("data", (chunk) => (said += String(chunk)));
  pull.stderr.on("data", (chunk) => (said += String(chunk)));
  const exited = new Promise<number | null>((resolve) => {
    pull.on("close", resolve);
    pull.on("error", () => resolve(null));
  });
  let value: T;
  let code: number | null;
  try {
    for (let waited = 0; !fs.existsSync(mark); waited += 20) {
      if (waited > 8000) throw new Error(`the pull never reached the card files: ${said}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    value = during();
  } finally {
    fs.writeFileSync(go, "");
    code = await exited;
  }
  return { value, code };
}

describe.skipIf(!HAS_GIT)("after a pull", () => {
  it("a card made here and written again by a rebase with CRLF endings (core.autocrlf) is the same card: no line, and the working tree stays clean", async () => {
    const time = clock();
    const { top, origin, first } = await sharedBoard(time);
    createCard(first.ctx, "robin", { type: "task", title: "One" });
    first.commit("the board");
    first.git(["push", "-q", "-u", "origin", "main"]);

    // A Windows checkout: git writes CRLF into the working tree; the board writes "\n".
    const here = clone(top, origin, "here", time, ["core.autocrlf=true"]);
    here.git(["config", "core.autocrlf", "true"]);
    expect(here.read("items/0001-one.md")).toContain("\r\n");
    checkBoard(here.ctx, { as: "claude", ack: true });
    time.tick();
    createCard(here.ctx, "claude", { type: "task", title: "Made here" });
    expect(here.read("items/0002-made-here.md")).not.toContain("\r\n");
    here.commit("a card made here");
    checkBoard(here.ctx, { as: "claude", ack: true });

    // Another machine pushes; the pull here replays this machine's commit, and git writes the card again, with CRLF.
    fs.writeFileSync(path.join(first.root, "notes.txt"), "Elsewhere.\n");
    first.git(["add", "notes.txt"]);
    first.git(["commit", "-q", "-m", "notes"]);
    first.git(["push", "-q"]);
    here.git(["pull", "-q", "--rebase"]);
    const raw = here.read("items/0002-made-here.md");
    expect(raw).toContain("\r\n");
    // The parser reads the CRLF card as the very card the board wrote.
    expect(parseCardText(raw)).toEqual(parseCardText(raw.replace(/\r\n/g, "\n")));

    const log = here.read("events.jsonl");
    expect(synthesized(here.ctx)).toEqual([]);
    expect(here.read("events.jsonl")).toBe(log);
    expect(here.status()).toBe("");

    // A change made by hand to the CRLF card, with no event, is still announced, with the part that changed.
    here.write("items/0002-made-here.md", raw.replace('title: "Made here"', 'title: "Made here, renamed by hand"'));
    expect(synthesized(here.ctx).map((event) => [event.item, event.data])).toEqual([[2, { synthesized: true, fields: ["title"] }]]);
  }, GIT_TIMEOUT);

  it.skipIf(process.platform === "win32")(
    "a reading made while the pull writes the working tree (the log already new, a card not yet) writes no line, then or after",
    async () => {
      const time = clock();
      const { top, origin, first } = await sharedBoard(time);
      createCard(first.ctx, "robin", { type: "task", title: "One" });
      createCard(first.ctx, "robin", { type: "task", title: "Two" });
      first.commit("the board");
      first.git(["push", "-q", "-u", "origin", "main"]);

      const here = clone(top, origin, "here", time);
      checkBoard(here.ctx, { as: "claude", ack: true });

      // The other machine comments on one, and moves two with a comment: each with its event.
      time.tick();
      addComment(first.ctx, 1, { as: "robin", body: "On one." });
      moveCard(first.ctx, 2, { as: "robin", to: "backlog" });
      addComment(first.ctx, 2, { as: "robin", body: "On two." });
      first.commit("comments");
      first.git(["push", "-q"]);

      const pulled = await midPull(top, here, () => {
        // The log is the new one; the cards are not written yet.
        expect(readEvents(here.ctx.dir).count).toBe(5);
        expect(here.read("items/0002-two.md")).toContain("column: inbox");
        return synthesized(here.ctx);
      });
      expect(pulled.code).toBe(0);
      expect(pulled.value).toEqual([]);

      expect(here.read("items/0002-two.md")).toContain("column: backlog");
      expect(synthesized(here.ctx)).toEqual([]);
      expect(here.status()).toBe("");
    },
    GIT_TIMEOUT
  );

  it("a reading made while a rebase stops on a conflict in a card and in the log writes no line, then or after the conflict is resolved", async () => {
    const time = clock();
    const { top, origin, first } = await sharedBoard(time);
    createCard(first.ctx, "robin", { type: "task", title: "One" });
    createCard(first.ctx, "robin", { type: "task", title: "Two" });
    first.commit("the board");
    first.git(["push", "-q", "-u", "origin", "main"]);

    const here = clone(top, origin, "here", time);
    checkBoard(here.ctx, { as: "claude", ack: true });
    time.tick();
    addComment(here.ctx, 2, { as: "claude", body: "From here." });
    here.commit("a comment here");
    time.tick();
    addComment(first.ctx, 1, { as: "robin", body: "On one." });
    addComment(first.ctx, 2, { as: "robin", body: "From there." });
    first.commit("comments there");
    first.git(["push", "-q"]);

    // Both machines changed card 2 and appended to the log: the rebase stops on both.
    expect(here.git(["pull", "-q", "--rebase"], true).status).not.toBe(0);
    expect(here.status().split("\n").sort()).toEqual([`UU ${BOARD.split(path.sep).join("/")}/events.jsonl`, `UU ${BOARD.split(path.sep).join("/")}/items/0002-two.md`]);
    expect(here.read("items/0002-two.md")).toMatch(/^<<<<<<< /m);
    expect(synthesized(here.ctx)).toEqual([]);

    // The person keeps both sides, and the rebase goes on.
    for (const file of ["events.jsonl", "items/0002-two.md"]) here.write(file, keepBoth(here.read(file)));
    here.git(["add", "--", BOARD.split(path.sep).join("/")]);
    here.git(["rebase", "--continue"]);
    expect(here.read("items/0002-two.md")).not.toMatch(/^<<<<<<< /m);
    expect(synthesized(here.ctx)).toEqual([]);
    expect(here.status()).toBe("");

    // A change made by hand afterwards, with no event, is announced with only the part that changed.
    here.write("items/0002-two.md", here.read("items/0002-two.md").replace('title: "Two"', 'title: "Two, by hand"'));
    expect(synthesized(here.ctx).map((event) => [event.item, event.data])).toEqual([[2, { synthesized: true, fields: ["title"] }]]);
  }, GIT_TIMEOUT);

  it("a reading made while an autostash cannot be applied (conflict markers, no merge in progress) writes no line, then or after", async () => {
    const time = clock();
    const { top, origin, first } = await sharedBoard(time);
    createCard(first.ctx, "robin", { type: "task", title: "One" });
    first.commit("the board");
    first.git(["push", "-q", "-u", "origin", "main"]);

    const here = clone(top, origin, "here", time);
    checkBoard(here.ctx, { as: "claude", ack: true });
    time.tick();
    addComment(here.ctx, 1, { as: "claude", body: "From here, not committed." });
    checkBoard(here.ctx, { as: "claude", ack: true });
    time.tick();
    addComment(first.ctx, 1, { as: "robin", body: "From there." });
    first.commit("a comment there");
    first.git(["push", "-q"]);

    here.git(["pull", "-q", "--rebase", "--autostash"], true);
    expect(here.read("items/0001-one.md")).toMatch(/^<<<<<<< /m);
    expect(synthesized(here.ctx)).toEqual([]);

    for (const file of ["events.jsonl", "items/0001-one.md"]) here.write(file, keepBoth(here.read(file)));
    here.git(["add", "--", BOARD.split(path.sep).join("/")]);
    here.git(["stash", "drop", "-q"]);
    expect(synthesized(here.ctx)).toEqual([]);
  }, GIT_TIMEOUT);
});

/** A board in a folder with a `.git` file, as a linked worktree has one: its git folder is elsewhere. */
async function boardBesideGit(time: ReturnType<typeof clock>): Promise<{ ctx: BoardContext; gitDir: string; read: (relative: string) => string; write: (relative: string, text: string) => void }> {
  const top = await temporary("pinboard-pull-");
  const root = path.join(top, "work");
  const gitDir = path.join(top, "repo.git", "worktrees", "work");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitDir}\n`);
  const ctx = boardContext({ dir: path.join(root, BOARD), root, home: "/home/tester", now: time.now });
  initBoard(ctx, { name: "test-workspace", participants: PEOPLE });
  return {
    ctx,
    gitDir,
    read: (relative) => fs.readFileSync(path.join(ctx.dir, relative), "utf8"),
    write: (relative, text) => fs.writeFileSync(path.join(ctx.dir, relative), text, "utf8")
  };
}

describe("the log and the cards as git leaves them", () => {
  it("a line dropped by hand (git checkout -- events.jsonl) and a change that came with its event: no line", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    const committed = board.read("events.jsonl");

    // A hand edit with no event is announced: that line is right.
    const file = "items/0001-one.md";
    board.write(file, board.read(file).replace('title: "One"', 'title: "One, by hand"'));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["title"] }]);

    // The line is dropped so that a pull can go on; the pull brings another machine's comment with its event.
    board.write("events.jsonl", committed);
    board.write(file, `${board.read(file)}\n### robin · 2026-10-04T10:05:00Z\nFrom another machine.\n`);
    board.write("events.jsonl", `${committed}${JSON.stringify({ at: "2026-10-04T10:05:00Z", by: "robin", item: 1, kind: "comment.added", data: { excerpt: "From another machine." } })}\n`);
    expect(synthesized(board.ctx)).toEqual([]);

    // A change made by hand after that, with no event, is announced.
    board.write(file, board.read(file).replace("column: inbox", "column: backlog"));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["column"] }]);
  });

  it("a checkout of an earlier version (the log shorter, the card older): no line, and the count is the new one", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    const file = "items/0001-one.md";
    const before = { log: board.read("events.jsonl"), card: board.read(file) };
    time.tick();
    addComment(board.ctx, 1, { as: "robin", body: "Later." });
    checkBoard(board.ctx, { as: "claude", ack: true });

    board.write("events.jsonl", before.log);
    board.write(file, before.card);
    expect(synthesized(board.ctx)).toEqual([]);
    board.write(file, board.read(file).replace("column: inbox", "column: backlog"));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["column"] }]);
  });

  it("while git holds the index's lock (writing the working tree), a reading writes no line and keeps nothing; the next reading judges the files", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    const file = "items/0001-one.md";
    const state = board.read("cursors/.cards.json");

    // A pull writes the log first, then the cards.
    const line = JSON.stringify({ at: "2026-10-04T10:05:00Z", by: "robin", item: 1, kind: "comment.added", data: { excerpt: "From another machine." } });
    fs.writeFileSync(path.join(board.gitDir, "index.lock"), "");
    fs.appendFileSync(path.join(board.ctx.dir, "events.jsonl"), `${line}\n`);
    const log = board.read("events.jsonl");
    expect(synthesized(board.ctx)).toEqual([]);
    expect(board.read("events.jsonl")).toBe(log);
    expect(board.read("cursors/.cards.json")).toBe(state);
    board.write(file, `${board.read(file)}\n### robin · 2026-10-04T10:05:00Z\nFrom another machine.\n`);
    fs.rmSync(path.join(board.gitDir, "index.lock"));
    expect(synthesized(board.ctx)).toEqual([]);

    // A hand edit with no event, after git is done: announced.
    board.write(file, board.read(file).replace("column: inbox", "column: backlog"));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["column"] }]);
  });

  it("a state kept by the earlier version: one taken from a card that could not be read gives no line; a change made by hand afterwards is announced", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    createCard(board.ctx, "robin", { type: "task", title: "Two" });
    addComment(board.ctx, 1, { as: "robin", body: "A comment." });
    checkBoard(board.ctx, { as: "claude", ack: true });

    // The state as the earlier version kept it: no last event; card 1's taken in the middle of a
    // merge (its file could not be read: no parts, the file's digest of then), card 2's as usual.
    const states = JSON.parse(board.read("cursors/.cards.json")) as { cards: Record<string, Record<string, unknown>> };
    const cards = Object.fromEntries(Object.entries(states.cards).map(([key, { last: _last, ...state }]) => [key, state]));
    cards["1"] = { ...cards["1"], hash: "0123456789abcdef", parts: {} };
    board.write("cursors/.cards.json", `${JSON.stringify({ cards })}\n`);
    expect(synthesized(board.ctx)).toEqual([]);

    for (const [file, title] of [["items/0001-one.md", "One"], ["items/0002-two.md", "Two"]] as const) {
      board.write(file, board.read(file).replace(`title: "${title}"`, `title: "${title}, by hand"`));
    }
    expect(synthesized(board.ctx).map((event) => [event.item, event.data])).toEqual([
      [1, { synthesized: true, fields: ["title"] }],
      [2, { synthesized: true, fields: ["title"] }]
    ]);
  });

  it("an index lock left by a git that stopped (older than ten minutes) is not git writing: a change made by hand is announced", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    const lock = path.join(board.gitDir, "index.lock");
    fs.writeFileSync(lock, "");
    expect(gitIsWriting(board.ctx.dir)).toBe(true);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lock, old, old);
    expect(gitIsWriting(board.ctx.dir)).toBe(false);

    const file = "items/0001-one.md";
    board.write(file, board.read(file).replace('title: "One"', 'title: "One, by hand"'));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["title"] }]);
  });

  it("a reading during which the log changed (git wrote it while the cards were read) writes no line and keeps nothing", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    createCard(board.ctx, "robin", { type: "task", title: "Two" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    // Without the files' stamps, the next check reads every file.
    const { files: _files, ...kept } = JSON.parse(board.read("cursors/.cards.json")) as Record<string, unknown>;
    board.write("cursors/.cards.json", `${JSON.stringify(kept)}\n`);
    const state = board.read("cursors/.cards.json");
    const line = JSON.stringify({ at: "2026-10-04T10:05:00Z", by: "robin", item: 2, kind: "comment.added", data: { excerpt: "From another machine." } });
    const two = path.join(board.ctx.dir, "items", "0002-two.md");
    const changed = `${fs.readFileSync(two, "utf8")}\n### robin · 2026-10-04T10:05:00Z\nFrom another machine.\n`;

    // The reading reads the log, then card 1; git then writes the log and card 2.
    const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
    const real = fs.readFileSync;
    let written = false;
    const spy = vi.spyOn(target, "readFileSync").mockImplementation((...args: unknown[]) => {
      const value = (real as (...rest: unknown[]) => unknown)(...args);
      if (!written && String(args[0]).endsWith("0001-one.md")) {
        written = true;
        fs.appendFileSync(path.join(board.ctx.dir, "events.jsonl"), `${line}\n`);
        fs.writeFileSync(two, changed);
      }
      return value;
    });
    let during: BoardEvent[];
    try {
      during = synthesized(board.ctx);
    } finally {
      spy.mockRestore();
    }
    expect(written).toBe(true);
    expect(during).toEqual([]);
    expect(board.read("cursors/.cards.json")).toBe(state);
    expect(synthesized(board.ctx)).toEqual([]);
  });

  it("a card a person broke and then mended by hand: the break is announced, and the mend with only the parts that changed", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    const file = "items/0001-one.md";
    const good = board.read(file);
    board.write(file, good.replace("---\nid: 1", "id: 1"));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: [], problem: "the card's file cannot be read as a card" }]);
    board.write(file, good.replace('title: "One"', 'title: "One, mended"'));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["title"] }]);
  });

  it("a card written again with CRLF endings and a byte-order mark is the same card; a real change in it is still announced", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    checkBoard(board.ctx, { as: "claude", ack: true });
    const file = "items/0001-one.md";
    const crlf = `\uFEFF${board.read(file).replace(/\n/g, "\r\n")}`;
    board.write(file, crlf);
    expect(synthesized(board.ctx)).toEqual([]);
    board.write(file, crlf.replace("column: inbox", "column: backlog"));
    expect(synthesized(board.ctx).map((event) => event.data)).toEqual([{ synthesized: true, fields: ["column"] }]);
  });
});

/** The error `work` throws: a refusal of the board, or the test fails. */
function refusalOf(work: () => unknown): BoardRefusal {
  try {
    work();
  } catch (error) {
    if (error instanceof BoardRefusal) return error;
    throw error;
  }
  throw new Error("the board wrote: it was meant to refuse");
}

const GIT_WRITES_WORDS = /^Refused: git is writing the working tree \(a pull or a checkout is running: .*index\.lock is there\); nothing was written\. Try again in a moment\./;

describe("the board's own writes while git writes the working tree", () => {
  it("a comment or a new card waits for git, then is refused as busy with the reason and the way out; nothing is written, and the command line says so", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    fs.writeFileSync(path.join(board.gitDir, "index.lock"), "");
    const files = { card: board.read("items/0001-one.md"), log: board.read("events.jsonl"), config: board.read("board.json") };

    const started = Date.now();
    const comment = refusalOf(() => addComment(board.ctx, 1, { as: "claude", body: "Lost under the pull?" }));
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    expect([comment.code, comment.message]).toEqual(["busy", expect.stringMatching(GIT_WRITES_WORDS)]);
    const card = refusalOf(() => createCard(board.ctx, "robin", { type: "task", title: "Two" }));
    expect([card.code, card.message]).toEqual(["busy", expect.stringMatching(GIT_WRITES_WORDS)]);
    expect({ card: board.read("items/0001-one.md"), log: board.read("events.jsonl"), config: board.read("board.json") }).toEqual(files);
    expect(fs.readdirSync(path.join(board.ctx.dir, "items"))).toEqual(["0001-one.md"]);

    const said: string[] = [];
    const exit = await runBoardReply("1", { as: "claude", text: "From the command line." }, { cwd: () => path.dirname(path.dirname(board.ctx.dir)), output: (line) => said.push(line), now: time.now, home: "/home/tester" });
    expect(exit).toBe(1);
    expect(said.join("\n")).toMatch(GIT_WRITES_WORDS);
    expect(board.read("items/0001-one.md")).toBe(files.card);
  }, GIT_TIMEOUT);

  it("a write made while git finishes waits for it, then is written", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    const lock = path.join(board.gitDir, "index.lock");
    fs.writeFileSync(lock, "");
    // Another process lets the lock go a moment later, as git does when it is done.
    const git = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(lock)}, { force: true }), 300)`], { stdio: "ignore" });
    const ended = new Promise((resolve) => git.on("close", resolve));
    try {
      const started = Date.now();
      const written = addComment(board.ctx, 1, { as: "claude", body: "After git." });
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      expect(fs.existsSync(lock)).toBe(false);
      expect(written.events.map((event) => event.kind)).toEqual(["comment.added"]);
      expect(board.read("items/0001-one.md")).toContain("After git.");
    } finally {
      await ended;
    }
  }, GIT_TIMEOUT);

  it("a lock left by a git that stopped (older than ten minutes) does not hold a write", async () => {
    const time = clock();
    const board = await boardBesideGit(time);
    createCard(board.ctx, "robin", { type: "task", title: "One" });
    const lock = path.join(board.gitDir, "index.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lock, old, old);
    const started = Date.now();
    addComment(board.ctx, 1, { as: "claude", body: "Not held." });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(board.read("items/0001-one.md")).toContain("Not held.");
  });

  it.skipIf(!HAS_GIT || process.platform === "win32")(
    "a comment made in the middle of a pull is refused, not written over by git; made again after the pull, it stays, and no line by unknown follows",
    async () => {
      const time = clock();
      const { top, origin, first } = await sharedBoard(time);
      createCard(first.ctx, "robin", { type: "task", title: "One" });
      first.commit("the board");
      first.git(["push", "-q", "-u", "origin", "main"]);
      const here = clone(top, origin, "here", time);
      checkBoard(here.ctx, { as: "claude", ack: true });
      time.tick();
      addComment(first.ctx, 1, { as: "robin", body: "From there." });
      first.commit("a comment there");
      first.git(["push", "-q"]);

      const pulled = await midPull(top, here, () => refusalOf(() => addComment(here.ctx, 1, { as: "claude", body: "From here." })));
      expect(pulled.code).toBe(0);
      expect(pulled.value.code).toBe("busy");
      expect(here.read("items/0001-one.md")).not.toContain("From here.");
      expect(here.status()).toBe("");

      time.tick();
      addComment(here.ctx, 1, { as: "claude", body: "From here." });
      expect(getCard(here.ctx, 1).card.thread.map((comment) => comment.body)).toEqual(["From there.", "From here."]);
      expect(synthesized(here.ctx)).toEqual([]);
    },
    GIT_TIMEOUT
  );
});
