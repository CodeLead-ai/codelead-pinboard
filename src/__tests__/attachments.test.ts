import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyName, freeCopyName, isBinaryContent } from "../core/attachments.js";
import {
  archiveCard,
  attachmentForm,
  attachmentKind,
  attachmentWhere,
  boardContext,
  BoardRefusal,
  COPY_LIMITS,
  createCard,
  getCard,
  initBoard,
  isCopyPath,
  readEvents,
  resolveAttachment,
  updateCard,
  validateBoard,
  viewAttachment,
  type BoardContext,
  type Participant
} from "../core/index.js";

/**
 * Attachments: a link (a path in the repository, `<repository>:<path>`, `<home>/<path>`) or a copy
 * in the board (`attachments/<id>/<name>`). Every file here is made up, in a temporary folder that
 * stands for the machine: a home folder holding the workspace, a second repository beside the
 * board's, a project elsewhere under the home folder, and a folder outside the home folder.
 */
const PEOPLE: Participant[] = [
  { id: "robin", kind: "person", name: "Robin" },
  { id: "claude", kind: "agent", name: "Claude Code" }
];

const bases: string[] = [];
afterEach(async () => {
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

interface Machine {
  base: string;
  home: string;
  workspace: string;
  root: string;
  dir: string;
  api: string;
  elsewhere: string;
  outside: string;
  ctx: BoardContext;
  /** Writes a made-up file and returns its path. */
  file: (absolute: string, content?: string | Uint8Array) => string;
  events: () => Array<Record<string, unknown>>;
}

async function machine(): Promise<Machine> {
  const base = await mkdtemp(path.join(os.tmpdir(), "pinboard-attach-"));
  bases.push(base);
  const home = path.join(base, "home");
  const workspace = path.join(home, "projects");
  const root = path.join(workspace, "my-app");
  const dir = path.join(root, "docs", "codelead", "board");
  const api = path.join(workspace, "api");
  const elsewhere = path.join(home, "work", "website-api");
  const outside = path.join(base, "outside");
  for (const folder of [path.join(root, ".git"), path.join(api, "src"), elsewhere, outside, path.join(home, "Documents")]) fs.mkdirSync(folder, { recursive: true });
  let time = Date.parse("2026-12-01T10:00:00Z");
  const ctx = boardContext({ dir, root, home, now: () => new Date((time += 1000)) });
  initBoard(ctx, { name: "my-app", participants: PEOPLE });
  createCard(ctx, "robin", { type: "task", title: "Write the plan" });
  createCard(ctx, "robin", { type: "task", title: "Another card" });
  const file = (absolute: string, content: string | Uint8Array = "made-up text\n"): string => {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    return absolute;
  };
  return { base, home, workspace, root, dir, api, elsewhere, outside, ctx, file, events: () => readEvents(dir).events.map(({ event }) => event as Record<string, unknown>) };
}

function refusal(work: () => unknown): BoardRefusal {
  try {
    work();
  } catch (error) {
    if (error instanceof BoardRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("an attachment's link: the forms a card keeps", () => {
  it("writes a file of this machine in the repository, the workspace, a project the host knows, or the home folder; nothing else", async () => {
    const m = await machine();
    const places = { root: m.root, workspace: m.workspace, home: m.home, projects: [{ name: "website-api", folder: m.elsewhere }] };
    expect(attachmentForm(places, m.file(path.join(m.root, "docs", "plan.md")))).toEqual({ path: "docs/plan.md", place: "repository" });
    expect(attachmentForm(places, m.file(path.join(m.api, "src", "app.ts")))).toEqual({ path: "api:src/app.ts", place: "workspace", project: "api" });
    expect(attachmentForm(places, m.file(path.join(m.elsewhere, "README.md")))).toEqual({ path: "website-api:README.md", place: "project", project: "website-api" });
    expect(attachmentForm(places, m.file(path.join(m.home, "Documents", "brief.pdf")))).toEqual({ path: "<home>/Documents/brief.pdf", place: "home" });
    // Without the host's projects, a project elsewhere under the home folder is a home link.
    expect(attachmentForm({ ...places, projects: [] }, path.join(m.elsewhere, "README.md"))).toEqual({ path: "<home>/work/website-api/README.md", place: "home" });
    // A file at the top of the workspace folder is in no repository: under the home folder, a home link.
    expect(attachmentForm(places, m.file(path.join(m.workspace, "notes.txt")))).toEqual({ path: "<home>/projects/notes.txt", place: "home" });
    // Outside the home folder and the workspace (a temporary folder, another disk): no link.
    expect(attachmentForm(places, m.file(path.join(m.outside, "x.txt")))).toBeUndefined();
    // A path through a link of the system (macOS's /var is /private/var) is read as the same place.
    const real = fs.realpathSync.native(path.join(m.home, "Documents", "brief.pdf"));
    expect(attachmentForm(places, real)).toEqual({ path: "<home>/Documents/brief.pdf", place: "home" });
    // Not a path of this machine: nothing to write.
    expect(attachmentForm(places, "docs/plan.md")).toBeUndefined();
  });

  it("links a home-folder file as <home>/… when the writer asks (the page, --attach), and refuses it otherwise; a path outside is refused", async () => {
    const m = await machine();
    const brief = m.file(path.join(m.home, "Documents", "brief.pdf"), "%PDF-1.7 made up");
    const asked = refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: brief }] } }));
    expect(asked.code).toBe("machine-path");
    expect(asked.message).toMatch(/^Refused: an attachment's path holds a path of this machine outside the workspace \(under the home folder\)/);
    const result = updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: brief }] }, rewriteHomeAttachments: true });
    expect(result.card.attachments).toEqual([{ path: "<home>/Documents/brief.pdf" }]);
    expect(result.events.map((event) => [event.kind, event.data])).toEqual([["attachment.added", { path: "<home>/Documents/brief.pdf", rewritten: ["<home>/Documents/brief.pdf"] }]]);
    // `~/…` reads as the same path; `<home>/…` as given is kept as it is.
    const notes = m.file(path.join(m.home, "Documents", "notes.md"));
    expect(updateCard(m.ctx, 1, { as: "claude", changes: { addAttachments: [{ path: "~/Documents/notes.md", lines: "3-9" }] }, rewriteHomeAttachments: true }).card.attachments.at(-1)).toEqual({ path: "<home>/Documents/notes.md", lines: "3-9" });
    expect(updateCard(m.ctx, 2, { as: "robin", changes: { addAttachments: [{ path: "<home>/Documents/notes.md" }] } }).card.attachments).toEqual([{ path: "<home>/Documents/notes.md" }]);
    expect(fs.existsSync(notes)).toBe(true);
    // Nothing of the machine is in the card or the log.
    for (const text of [fs.readFileSync(path.join(m.dir, getCard(m.ctx, 1).card.file), "utf8"), fs.readFileSync(path.join(m.dir, "events.jsonl"), "utf8")]) expect(text).not.toContain(m.home);
    // A file outside the home folder and the workspace has no link: refused, with the way out (a copy).
    const away = refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: m.file(path.join(m.outside, "x.txt")) }] }, rewriteHomeAttachments: true }));
    expect(away.code).toBe("machine-path");
    expect(away.message).toContain("outside the workspace and the home folder");
    expect(away.message).toContain("copy it into the board");
  });

  it("refuses a link whose path holds a secret or a private name, as every text", async () => {
    const m = await machine();
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: "<home>/keys/Password=hunter2x;.txt" }] } })).code).toBe("secret");
    fs.writeFileSync(path.join(m.dir, "private-names.txt"), "Quentin\n");
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: "<home>/Documents/Quentin offer.pdf" }] } })).code).toBe("private-name");
    expect(getCard(m.ctx, 1).card.attachments).toEqual([]);
  });

  it("takes an attachment off with its own event, named as the card keeps it or as its path here", async () => {
    const m = await machine();
    const plan = m.file(path.join(m.root, "docs", "plan.md"));
    updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: "docs/plan.md", lines: "3" }, { path: "docs/plan.md" }] } });
    const removed = updateCard(m.ctx, 1, { as: "claude", changes: { removeAttachments: [{ path: plan, lines: "3" }] } });
    expect(removed.card.attachments).toEqual([{ path: "docs/plan.md" }]);
    expect(removed.events.map((event) => [event.kind, event.data])).toEqual([["attachment.removed", { path: "docs/plan.md", lines: "3" }]]);
    // One the card does not have: nothing to change, nothing written.
    expect(updateCard(m.ctx, 1, { as: "robin", changes: { removeAttachments: [{ path: "docs/other.md" }] } }).events).toEqual([]);
    expect(m.events().at(-1)).toMatchObject({ kind: "attachment.removed", by: "claude" });
    expect(validateBoard(m.ctx).problems).toEqual([]);
  });

  it("finds an attachment on this machine: its name, kind and place, or that it is not here", async () => {
    const m = await machine();
    const places = { root: m.root, workspace: m.workspace, home: m.home, projects: [{ name: "website-api", folder: m.elsewhere }], board: m.dir };
    m.file(path.join(m.home, "Documents", "brief.pdf"));
    m.file(path.join(m.elsewhere, "docs", "contract.md"));
    const home = viewAttachment(places, { path: "<home>/Documents/brief.pdf" });
    expect(home).toEqual({ label: "<home>/Documents/brief.pdf", name: "brief.pdf", kind: "document", place: "home", folder: "Documents", absolute: path.join(m.home, "Documents", "brief.pdf"), exists: true });
    expect(attachmentWhere(home)).toBe("home folder · Documents/");
    const project = viewAttachment(places, { path: "website-api:docs/contract.md", lines: "4-8" });
    expect(project).toMatchObject({ label: "website-api:docs/contract.md:4-8", place: "project", project: "website-api", folder: "docs", exists: true });
    expect(attachmentWhere(project)).toBe("website-api · docs/");
    const missing = viewAttachment(places, { path: "api:design/flow.png" });
    expect(missing).toMatchObject({ name: "flow.png", kind: "image", place: "workspace", project: "api", exists: false });
    expect(missing.absolute).toBeUndefined();
    expect(attachmentWhere(viewAttachment(places, { path: "src/cache.ts" }))).toBe("my-app · src/");
    expect(resolveAttachment(places, "<home>/../etc/passwd")).toBeUndefined();
    expect(resolveAttachment(places, "/etc/hosts")).toBeUndefined();
    expect(attachmentKind("src/cache.ts")).toBe("code");
    expect(attachmentKind("design", true)).toBe("folder");
    expect(attachmentKind("build.zip")).toBe("other");
  });
});

describe("a copy in the board", () => {
  it("copies a file into attachments/<id>/ and attaches its copy, in one write with its event", async () => {
    const m = await machine();
    const source = m.file(path.join(m.outside, "brief.pdf"), "%PDF-1.7\u0000made up");
    const result = updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: source }] } });
    const stored = "docs/codelead/board/attachments/0001/brief.pdf";
    expect(result.card.attachments).toEqual([{ path: stored }]);
    expect(fs.readFileSync(path.join(m.dir, "attachments", "0001", "brief.pdf"), "utf8")).toBe("%PDF-1.7\u0000made up");
    expect(result.events.map((event) => [event.kind, event.data])).toEqual([["attachment.added", { path: stored, copy: true, size: 16 }]]);
    expect(isCopyPath({ root: m.root, board: m.dir }, stored)).toBe(true);
    expect(isCopyPath({ root: m.root, board: m.dir }, "docs/plan.md")).toBe(false);
    const view = viewAttachment({ root: m.root, workspace: m.workspace, home: m.home, board: m.dir }, { path: stored });
    expect(view).toMatchObject({ name: "brief.pdf", place: "board", folder: "", exists: true });
    expect(attachmentWhere(view)).toBe("in the board");
    // The board is still valid with its folder of copies, and the source stays where it was.
    expect(validateBoard(m.ctx).problems).toEqual([]);
    expect(fs.existsSync(source)).toBe(true);
  });

  it("replaces a link with its copy in one write, and gives a name taken a number before its extension", async () => {
    const m = await machine();
    m.file(path.join(m.home, "Documents", "brief.pdf"), "%PDF-1.7 one");
    m.file(path.join(m.outside, "brief.pdf"), "%PDF-1.7 two");
    updateCard(m.ctx, 1, { as: "robin", changes: { addAttachments: [{ path: "<home>/Documents/brief.pdf" }] } });
    const replaced = updateCard(m.ctx, 1, { as: "robin", changes: { removeAttachments: [{ path: "<home>/Documents/brief.pdf" }], copyAttachments: [{ path: "<home>/Documents/brief.pdf" }] } });
    expect(replaced.card.attachments).toEqual([{ path: "docs/codelead/board/attachments/0001/brief.pdf" }]);
    expect(replaced.events.map((event) => event.kind)).toEqual(["attachment.removed", "attachment.added"]);
    const second = updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: path.join(m.outside, "brief.pdf") }, { path: path.join(m.outside, "brief.pdf") }] } });
    expect(second.card.attachments.map((entry) => entry.path)).toEqual([
      "docs/codelead/board/attachments/0001/brief.pdf",
      "docs/codelead/board/attachments/0001/brief-2.pdf",
      "docs/codelead/board/attachments/0001/brief-3.pdf"
    ]);
    expect(fs.readFileSync(path.join(m.dir, "attachments", "0001", "brief-2.pdf"), "utf8")).toBe("%PDF-1.7 two");
    // The name stays readable: only what a file system or git handles badly is replaced.
    expect(copyName('a:b?"c".txt')).toBe("a-b-c-.txt");
    expect(copyName("CON.txt")).toBe("_CON.txt");
    expect(copyName("Q3 plan (final).md")).toBe("Q3 plan (final).md");
    expect(copyName("...")).toBe("file");
    expect(freeCopyName(path.join(m.dir, "attachments", "0009"), "BRIEF.pdf", new Set(["brief.pdf"]))).toBe("BRIEF-2.pdf");
  });

  it("asks for a confirmation from 5 MB, refuses above 25 MB, and writes nothing when it refuses", async () => {
    const m = await machine();
    const big = path.join(m.outside, "video.mp4");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, COPY_LIMITS.warnBytes + 10);
    const ask = refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: big }] } }));
    expect(ask.code).toBe("attachment");
    expect(ask.details).toMatchObject({ confirm: true, size: COPY_LIMITS.warnBytes + 10 });
    expect(ask.message).toContain("video.mp4 is 5 MB");
    expect(fs.existsSync(path.join(m.dir, "attachments"))).toBe(false);
    expect(updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: big, large: true }] } }).events[0]!.data).toMatchObject({ copy: true, size: COPY_LIMITS.warnBytes + 10 });
    const huge = path.join(m.outside, "huge.zip");
    fs.writeFileSync(huge, "");
    fs.truncateSync(huge, COPY_LIMITS.maxBytes + 1);
    const over = refusal(() => updateCard(m.ctx, 2, { as: "robin", changes: { copyAttachments: [{ path: huge, large: true }] } }));
    expect(over.code).toBe("attachment");
    expect(over.message).toMatch(/huge\.zip is 25 MB, and a copy into the board is at most 25 MB .*Link to it instead\.$/);
    expect(fs.existsSync(path.join(m.dir, "attachments", "0002"))).toBe(false);
    // The same limits for bytes a page uploaded.
    expect(refusal(() => updateCard(m.ctx, 2, { as: "robin", changes: { copyAttachments: [{ name: "big.bin", bytes: new Uint8Array(COPY_LIMITS.maxBytes + 1) }] } })).code).toBe("attachment");
  });

  it("reads a text file's content with the guard first: a secret, a path of this machine or a private name refuses the copy; a binary file is copied", async () => {
    const m = await machine();
    const secret = m.file(path.join(m.outside, "settings.env"), "DB_HOST=db\nServer=db;Password=hunter2x;\n");
    const said = refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: secret }] } }));
    expect(said.code).toBe("secret");
    expect(said.message).toBe(
      "Refused: the text of settings.env looks like it holds a secret (a key, a connection-string password or a bearer token); nothing was written. Leave the secret out and say where it is kept instead. A copy goes into git with the board: link to the file rather than copy it."
    );
    const pathy = m.file(path.join(m.outside, "log.txt"), `Wrote ${m.home}/Documents/brief.pdf\n`);
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: pathy }] } })).code).toBe("machine-path");
    fs.writeFileSync(path.join(m.dir, "private-names.txt"), "Quentin\n");
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: m.file(path.join(m.outside, "offer.md"), "From Quentin.\n") }] } })).code).toBe("private-name");
    // A text above the size the guard reads is not copied.
    const long = m.file(path.join(m.outside, "long.txt"), "a".repeat(COPY_LIMITS.textCheckBytes + 1));
    const tooLong = refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: long }] } }));
    expect(tooLong.code).toBe("attachment");
    expect(tooLong.message).toContain("reads a text file for secrets before it copies it, up to 2 MB");
    expect(fs.existsSync(path.join(m.dir, "attachments"))).toBe(false);
    // A binary file (an image) is copied without a look at its content; its name passes the guard.
    const image = m.file(path.join(m.outside, "sketch.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, ...Buffer.from("Password=hunter2x;")]));
    expect(updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: image }] } }).card.attachments).toEqual([{ path: "docs/codelead/board/attachments/0001/sketch.png" }]);
    expect(isBinaryContent("notes.txt", Buffer.from("plain"))).toBe(false);
    expect(isBinaryContent("data.bin", Buffer.from([1, 0, 2]))).toBe(true);
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ name: "Quentin.png", bytes: new Uint8Array([0x89, 0]) }] } })).code).toBe("private-name");
  });

  it("copies only a regular file: never a folder, never through a link; never over a file; never outside the card's folder", async () => {
    const m = await machine();
    const target = m.file(path.join(m.outside, "real.md"));
    const link = path.join(m.outside, "alias.md");
    fs.symlinkSync(target, link);
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: link }] } })).message).toContain("alias.md is a link to another file");
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: m.outside }] } })).message).toContain("is a folder");
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: path.join(m.outside, "nothing.md") }] } })).message).toContain("there is no file to copy");
    // An uploaded name that climbs is only a name.
    const climbed = updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ name: "../../../board.json", bytes: Buffer.from("{}\n") }] } });
    expect(climbed.card.attachments).toEqual([{ path: "docs/codelead/board/attachments/0001/board.json" }]);
    expect(fs.readFileSync(path.join(m.dir, "board.json"), "utf8")).not.toBe("{}\n");
    // A card's folder of copies that is a link out of the board: nothing is written there.
    fs.mkdirSync(path.join(m.dir, "attachments"), { recursive: true });
    fs.symlinkSync(m.outside, path.join(m.dir, "attachments", "0002"));
    const out = refusal(() => updateCard(m.ctx, 2, { as: "robin", changes: { copyAttachments: [{ name: "x.md", bytes: Buffer.from("x\n") }] } }));
    expect(out.code).toBe("attachment");
    expect(fs.existsSync(path.join(m.outside, "x.md"))).toBe(false);
    expect(getCard(m.ctx, 2).card.attachments).toEqual([]);
    // A copy of a copy is refused: it is in the board already.
    expect(refusal(() => updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: "docs/codelead/board/attachments/0001/board.json" }] } })).message).toContain("a copy in the board already");
  });

  it("leaves no file behind when the card cannot be written (a stale write)", async () => {
    const m = await machine();
    const source = m.file(path.join(m.outside, "notes.md"));
    const stale = refusal(() => updateCard(m.ctx, 1, { as: "robin", expectUpdated: "2020-01-01T00:00:00Z", changes: { copyAttachments: [{ path: source }] } }));
    expect(stale.code).toBe("stale");
    expect(fs.existsSync(path.join(m.dir, "attachments"))).toBe(false);
  });

  it("removes a copy's file with its attachment when no other card names it, and keeps it when one does; archiving keeps it", async () => {
    const m = await machine();
    const source = m.file(path.join(m.outside, "notes.md"));
    const stored = updateCard(m.ctx, 1, { as: "robin", changes: { copyAttachments: [{ path: source }] } }).card.attachments[0]!.path;
    const copy = path.join(m.root, ...stored.split("/"));
    // Another card names the same copy: taking it off the first keeps the file.
    updateCard(m.ctx, 2, { as: "robin", changes: { addAttachments: [{ path: stored }] } });
    const off = updateCard(m.ctx, 1, { as: "robin", changes: { removeAttachments: [{ path: stored }] } });
    expect(off.events.map((event) => [event.kind, event.data])).toEqual([["attachment.removed", { path: stored, copy: true }]]);
    expect(fs.existsSync(copy)).toBe(true);
    // The last card that names it: the file goes, and the card's folder of copies, and attachments/ once empty.
    updateCard(m.ctx, 2, { as: "robin", changes: { removeAttachments: [{ path: stored }] } });
    expect(fs.existsSync(copy)).toBe(false);
    expect(fs.existsSync(path.join(m.dir, "attachments"))).toBe(false);
    // Archiving a card keeps its copies.
    const kept = updateCard(m.ctx, 2, { as: "robin", changes: { copyAttachments: [{ path: source }] } }).card.attachments[0]!.path;
    archiveCard(m.ctx, 2, { as: "robin" });
    expect(fs.existsSync(path.join(m.root, ...kept.split("/")))).toBe(true);
    expect(validateBoard(m.ctx).problems).toEqual([]);
  });
});
