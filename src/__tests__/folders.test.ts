import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBoardCommand,
  runBoardInit,
  runBoardList,
  runBoardNew,
  runBoardReply,
  runBoardSet,
  runBoardShow,
  runBoardValidate,
  type BoardCliDependencies
} from "../cli/index.js";
import {
  boardContext,
  boardFolders,
  boardLocation,
  createCard,
  EARLIER_BOARD_FOLDER,
  getCard,
  initBoard,
  isBoardRefusal,
  NEW_BOARD_FOLDER,
  readBoardConfig,
  readEvents,
  type Participant
} from "../core/index.js";

/**
 * Where a board is: a new board in docs/pinboard; a board made before, in docs/codelead/board, found
 * and written where it is (every path said is that folder's); two boards in one repository said in
 * words and never picked for a write; a host's own folder. Made-up repositories in a temporary
 * folder only.
 */
const bases: string[] = [];
afterEach(async () => {
  process.exitCode = 0;
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

const PEOPLE: Participant[] = [
  { id: "robin", kind: "person", name: "Robin" },
  { id: "claude", kind: "agent", name: "Claude Code" }
];

interface Repo {
  base: string;
  home: string;
  root: string;
  /** A terminal in a folder of the repository (`src/deep`), with the words said and the warnings apart. */
  deps: BoardCliDependencies;
  said: () => string;
  warned: () => string;
}

async function repository(extra: Partial<BoardCliDependencies> = {}): Promise<Repo> {
  const base = await mkdtemp(path.join(os.tmpdir(), "pinboard-folders-"));
  bases.push(base);
  const home = path.join(base, "home");
  const root = path.join(home, "projects", "storefront");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(home, "Documents"), { recursive: true });
  fs.writeFileSync(path.join(home, "Documents", "brief.pdf"), "%PDF-1.7\u0000made up");
  const lines: string[] = [];
  const warnings: string[] = [];
  let time = Date.parse("2026-12-01T10:00:00Z");
  const deps: BoardCliDependencies = {
    cwd: () => path.join(root, "src", "deep"),
    output: (line) => lines.push(line),
    log: { say: (line) => lines.push(line), warn: (line) => warnings.push(line) },
    now: () => new Date((time += 1000)),
    home,
    command: "pinboard",
    ...extra
  };
  return { base, home, root, deps, said: () => lines.splice(0).join("\n"), warned: () => warnings.splice(0).join("\n") };
}

/** A board made directly in a folder of the repository, as an earlier version made it. */
function boardIn(root: string, folder: string, name = "storefront-workspace"): string {
  const dir = path.join(root, ...folder.split("/"));
  initBoard(boardContext({ dir, root }), { name, participants: PEOPLE });
  return dir;
}

/** Every file under a folder, with its size, to tell that nothing in it changed; none when it is not there. */
function files(folder: string): string[] {
  if (!fs.existsSync(folder)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(folder, full)} ${fs.statSync(full).size}`);
    }
  };
  walk(folder);
  return out.sort();
}

describe("a new board", () => {
  it("lands in docs/pinboard, from any folder of the repository, and init says that folder", async () => {
    const repo = await repository();
    expect(NEW_BOARD_FOLDER).toBe("docs/pinboard");
    expect(await runBoardInit({ person: ["robin:Robin"] }, repo.deps)).toBe(0);
    const said = repo.said();
    expect(said).toContain("Board created in ../../docs/pinboard: board.json, AGENTS.md");
    expect(said).toContain("This repository has a Pinboard in docs/pinboard. Read docs/pinboard/AGENTS.md once per session");
    expect(said).not.toMatch(/codelead/i);
    expect(fs.existsSync(path.join(repo.root, "docs", "pinboard", "board.json"))).toBe(true);
    expect(fs.existsSync(path.join(repo.root, "docs", "codelead"))).toBe(false);
    // Its guide names the package's own command and no other program.
    expect(fs.readFileSync(path.join(repo.root, "docs", "pinboard", "AGENTS.md"), "utf8")).not.toMatch(/codelead/i);
  });

  it("is what a host that names no folder makes too, with the package's own words", async () => {
    const repo = await repository();
    const log = { say: (_line: string) => undefined, warn: (_line: string) => undefined };
    const cwd = process.cwd();
    process.chdir(repo.root);
    try {
      await createBoardCommand({ log }).parseAsync(["init", "--person", "robin:Robin"], { from: "user" });
    } finally {
      process.chdir(cwd);
    }
    expect(fs.existsSync(path.join(repo.root, "docs", "pinboard", "board.json"))).toBe(true);
    expect(fs.readFileSync(path.join(repo.root, "docs", "pinboard", "AGENTS.md"), "utf8")).toContain("`pinboard check --as <you>`");
  });

  it("is refused where the repository has a board already, in the earlier folder too, naming where it is", async () => {
    const repo = await repository();
    const earlier = boardIn(repo.root, EARLIER_BOARD_FOLDER);
    expect(await runBoardInit({}, repo.deps)).toBe(1);
    expect(repo.said()).toBe(`A board is already at ${earlier} (board.json is there); nothing was written.`);
    expect(fs.existsSync(path.join(repo.root, "docs", "pinboard"))).toBe(false);
  });

  it("is looked for in both folders when there is none, and the refusal says both and the way out", async () => {
    const repo = await repository();
    expect(await runBoardList({}, repo.deps)).toBe(2);
    expect(repo.said()).toBe(
      `No board here: there is no board.json in docs/pinboard or docs/codelead/board of ${repo.root}. Run \`pinboard init\` there to make one, or give --board <folder> to name a board's folder.`
    );
  });
});

describe("a board made before, in docs/codelead/board", () => {
  it("is found and written where it is: a card, a comment and an attachment, every path said in that folder; nothing is moved", async () => {
    const repo = await repository();
    const earlier = boardIn(repo.root, EARLIER_BOARD_FOLDER);
    const location = boardLocation(path.join(repo.root, "src", "deep"));
    expect(location).toEqual({ dir: earlier, root: repo.root, found: true, others: [] });

    expect(await runBoardNew({ as: "robin", type: "task", title: "Add a sign-in page" }, repo.deps)).toBe(0);
    expect(repo.said()).toBe("Created #1 (task) in Inbox: Add a sign-in page\n../../docs/codelead/board/items/0001-add-a-sign-in-page.md");

    expect(await runBoardReply("1", { as: "claude", text: "Email and password first?" }, repo.deps)).toBe(0);
    expect(repo.said()).toContain("#1");
    expect(getCard(boardContext({ dir: earlier, root: repo.root }), 1).card?.thread.map((comment) => comment.body.trim())).toEqual(["Email and password first?"]);

    expect(await runBoardSet("1", { as: "claude", attach: [path.join(repo.home, "Documents", "brief.pdf")], copy: true }, repo.deps)).toBe(0);
    expect(repo.said()).toBe("#1: attached a copy in the board, docs/codelead/board/attachments/0001/brief.pdf.");
    expect(fs.existsSync(path.join(earlier, "attachments", "0001", "brief.pdf"))).toBe(true);

    expect(await runBoardShow("1", {}, repo.deps)).toBe(0);
    const shown = repo.said();
    expect(shown).toContain(`docs/codelead/board/attachments/0001/brief.pdf  (copy in the board) ${path.join(earlier, "attachments", "0001", "brief.pdf")}`);
    expect(shown).not.toContain("docs/pinboard");

    const events = readEvents(earlier).events.map((entry) => entry.event);
    expect(events.find((event) => event.kind === "attachment.added")?.data).toMatchObject({ path: "docs/codelead/board/attachments/0001/brief.pdf", copy: true });
    expect(await runBoardValidate({}, repo.deps)).toBe(0);
    // No second board, no warning: the board is where it was.
    expect(fs.existsSync(path.join(repo.root, "docs", "pinboard"))).toBe(false);
    expect(repo.warned()).toBe("");
    // Its board.json is as an earlier version wrote it: nothing rewrote it.
    expect(readBoardConfig(earlier).config.participants.map((entry) => entry.id)).toEqual(["robin", "claude"]);
  });

  it("outside any repository, its root is the folder that holds docs/codelead/board (and docs/pinboard)", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "pinboard-folders-plain-"));
    bases.push(base);
    expect(boardContext({ dir: path.join(base, "app", "docs", "codelead", "board") }).root).toBe(path.join(base, "app"));
    expect(boardContext({ dir: path.join(base, "app", "docs", "pinboard") }).root).toBe(path.join(base, "app"));
    expect(boardContext({ dir: path.join(base, "app", "boards") }).root).toBe(path.join(base, "app", "boards"));
  });
});

describe("two boards in one repository", () => {
  async function both(): Promise<Repo & { fresh: string; earlier: string; before: { fresh: string[]; earlier: string[] } }> {
    const repo = await repository();
    const fresh = boardIn(repo.root, NEW_BOARD_FOLDER, "new");
    const earlier = boardIn(repo.root, EARLIER_BOARD_FOLDER, "old");
    return { ...repo, fresh, earlier, before: { fresh: files(fresh), earlier: files(earlier) } };
  }

  it("a command that reads reads docs/pinboard and says, on the warning line, that there are two and how to choose", async () => {
    const repo = await both();
    expect(boardLocation(repo.root)).toEqual({ dir: repo.fresh, root: repo.root, found: true, others: [repo.earlier] });
    expect(await runBoardList({}, repo.deps)).toBe(0);
    expect(repo.warned()).toBe(
      "This project has two boards, in docs/pinboard and docs/codelead/board. This command read the one in docs/pinboard. To choose, give `--board ../../docs/pinboard` or `--board ../../docs/codelead/board`. To stop this question, keep one board: move the folder of the other out of the project."
    );
    expect(await runBoardValidate({}, repo.deps)).toBe(0);
    expect(repo.warned()).toContain("This project has two boards");
    expect(files(repo.fresh)).toEqual(repo.before.fresh);
    expect(files(repo.earlier)).toEqual(repo.before.earlier);
  });

  it("a command that may write writes to neither, exits 2 with the reason and the way out; --board names which", async () => {
    const repo = await both();
    const refusal =
      "Refused: this project has two boards, in docs/pinboard and docs/codelead/board, and `pinboard` does not pick one to write to by itself. Nothing was written. To choose, give `--board ../../docs/pinboard` or `--board ../../docs/codelead/board`. To stop this question, keep one board: move the folder of the other out of the project.";
    expect(await runBoardNew({ as: "robin", type: "task", title: "Where does this go?" }, repo.deps)).toBe(2);
    expect(repo.said()).toBe(refusal);
    expect(await runBoardNew({ as: "robin", type: "task", title: "Where does this go?", json: true }, repo.deps)).toBe(2);
    expect(JSON.parse(repo.said())).toEqual({ refused: "two-boards", message: refusal });
    // check records what it saw (a cursor, an event for a changed file): it is a write too.
    expect(await runBoardShow("1", { as: "robin" }, repo.deps)).toBe(2);
    expect(repo.said()).toBe(refusal);
    expect(files(repo.fresh)).toEqual(repo.before.fresh);
    expect(files(repo.earlier)).toEqual(repo.before.earlier);
    // Named, it writes there, and only there.
    expect(await runBoardNew({ board: "../../docs/codelead/board", as: "robin", type: "task", title: "In the old one" }, repo.deps)).toBe(0);
    expect(repo.said()).toBe("Created #1 (task) in Inbox: In the old one\n../../docs/codelead/board/items/0001-in-the-old-one.md");
    expect(files(repo.fresh)).toEqual(repo.before.fresh);
    // init is refused: a board is there already.
    expect(await runBoardInit({}, repo.deps)).toBe(1);
    expect(repo.said()).toBe(`A board is already at ${repo.fresh} (board.json is there); nothing was written.`);
  });

  it("the parser's tree exits 2 on a write, and the host's log gets the reading's warning", async () => {
    const repo = await both();
    const said: string[] = [];
    const warned: string[] = [];
    const log = { say: (line: string) => said.push(line), warn: (line: string) => warned.push(line) };
    const cwd = process.cwd();
    process.chdir(repo.root);
    try {
      await createBoardCommand({ name: "pinboard", log }).parseAsync(["reply", "1", "--as", "robin", "--text", "x"], { from: "user" });
      expect(process.exitCode).toBe(2);
      expect(said.join("\n")).toMatch(/^Refused: this project has two boards, in docs\/pinboard and docs\/codelead\/board/);
      process.exitCode = 0;
      await createBoardCommand({ name: "pinboard", log }).parseAsync(["list"], { from: "user" });
      expect(process.exitCode).toBe(0);
      expect(warned.join("\n")).toContain("To choose, give `--board docs/pinboard` or `--board docs/codelead/board`.");
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("a host that names its own folder", () => {
  it("makes its new boards there, finds them there first, and says that folder in its words", async () => {
    const repo = await repository({ command: "acme board", folder: "docs/codelead/board" });
    expect(boardFolders("docs/codelead/board")).toEqual(["docs/codelead/board", "docs/pinboard"]);
    expect(boardFolders("docs/acme/board/")).toEqual(["docs/acme/board", "docs/pinboard", "docs/codelead/board"]);
    expect(await runBoardInit({ person: ["robin:Robin"] }, repo.deps)).toBe(0);
    const said = repo.said();
    expect(said).toContain("Board created in ../../docs/codelead/board:");
    expect(said).toContain("This repository has a Pinboard in docs/codelead/board. Read docs/codelead/board/AGENTS.md once per session");
    expect(said).toContain("run `acme board check --as claude`");
    expect(fs.existsSync(path.join(repo.root, "docs", "pinboard"))).toBe(false);
    expect(boardLocation(repo.root, { folder: "docs/codelead/board" })).toMatchObject({ dir: path.join(repo.root, "docs", "codelead", "board"), found: true, others: [] });
    expect(await runBoardNew({ as: "robin", type: "task", title: "Hosted" }, repo.deps)).toBe(0);
    expect(repo.said()).toBe("Created #1 (task) in Inbox: Hosted\n../../docs/codelead/board/items/0001-hosted.md");
    // A refusal names the host's words.
    expect(await runBoardList({ column: "ready-later" }, repo.deps)).toBe(1);
    expect(await runBoardNew({ as: "claude", type: "task", title: "x", column: "nowhere" }, repo.deps)).toBe(1);
  });

  it("through the command tree: `folder` and `command` of the host, its own folder in the help", async () => {
    const repo = await repository();
    const lines: string[] = [];
    const log = { say: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) };
    const tree = createBoardCommand({ name: "board", command: "acme board", folder: "docs/acme/board", log });
    expect(tree.description()).toContain("a new board goes in docs/acme/board");
    expect(tree.commands.find((command) => command.name() === "list")!.helpInformation().replace(/\s+/g, " ")).toContain("the board in docs/acme/board or docs/pinboard or docs/codelead/board of the repository you are in");
    const cwd = process.cwd();
    process.chdir(repo.root);
    try {
      await tree.parseAsync(["init", "--person", "robin:Robin"], { from: "user" });
    } finally {
      process.chdir(cwd);
    }
    expect(fs.existsSync(path.join(repo.root, "docs", "acme", "board", "board.json"))).toBe(true);
    expect(lines.join("\n")).toContain("This repository has a Pinboard in docs/acme/board.");
  });

  it("finds a board in docs/pinboard too, when its own folder has none", async () => {
    const repo = await repository({ folder: "docs/codelead/board" });
    const fresh = boardIn(repo.root, NEW_BOARD_FOLDER);
    expect(await runBoardNew({ as: "robin", type: "task", title: "Found" }, repo.deps)).toBe(0);
    expect(repo.said()).toBe("Created #1 (task) in Inbox: Found\n../../docs/pinboard/items/0001-found.md");
    expect(getCard(boardContext({ dir: fresh, root: repo.root }), 1).card?.title).toBe("Found");
  });

  it("refuses a folder that is not one inside the repository, in words, when the tree is made", () => {
    for (const folder of ["", "/abs/board", "../outside", "docs/../../x", "C:\\boards"]) {
      try {
        createBoardCommand({ folder });
        expect.unreachable(folder);
      } catch (error) {
        expect(isBoardRefusal(error), folder).toBe(true);
        expect((error as Error).message).toContain("cannot be a board's folder: name a folder inside the repository, relative to its root, like docs/pinboard.");
      }
    }
  });
});

describe("the words a refusal names are the board's command", () => {
  it("are `pinboard …` from the core when no host names its own, and the host's when it does", async () => {
    const repo = await repository();
    const dir = boardIn(repo.root, NEW_BOARD_FOLDER);
    const plain = boardContext({ dir, root: repo.root });
    createCard(plain, "robin", { type: "task", title: "One" });
    const refusal = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        if (isBoardRefusal(error)) return error.message;
        throw error;
      }
      return "";
    };
    const board = JSON.parse(fs.readFileSync(path.join(dir, "board.json"), "utf8")) as { columns: Array<{ id: string }> };
    fs.writeFileSync(path.join(dir, "board.json"), `${JSON.stringify({ ...board, columns: board.columns.filter((column) => column.id !== "ready") }, null, 2)}\n`);
    const { moveCard } = await import("../core/index.js");
    expect(refusal(() => moveCard(plain, 1, { as: "robin", to: "ready" }))).toContain("`pinboard add-ready` gives the board its Ready column.");
    expect(refusal(() => moveCard(boardContext({ dir, root: repo.root, command: "acme board" }), 1, { as: "robin", to: "ready" }))).toContain("`acme board add-ready` gives the board its Ready column.");
    fs.rmSync(path.join(dir, "board.json"));
    expect(refusal(() => readBoardConfig(dir))).toContain("Run `pinboard init` in the repository first.");
    expect(refusal(() => readBoardConfig(dir, "acme board"))).toContain("Run `acme board init` in the repository first.");
  });
});
