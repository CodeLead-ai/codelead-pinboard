import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boardContext, createCards, getCard, initBoard, type BoardContext } from "../core/index.js";
import { buildPage, createBoardServer, pageLocation, type BoardServer } from "../server/index.js";

/**
 * A card's attachments on the page, in a real browser, on a board of the test's own in a temporary
 * folder that stands for the machine (a made-up home folder holding the workspace; a folder outside
 * it). Twice: as `pinboard serve` gives the page (no host: a typed path, a pasted path, a dropped
 * file copied by upload), and with a fake host's bridge (`window.pinboardHost`: the file dialog, a
 * dropped file's path, open, show in folder).
 *
 * With PINBOARD_SCREENSHOTS=<folder>, it saves the screens the lead looks at (attach-*.png).
 */
const browser: Browser | undefined = await (async () => {
  try {
    const { chromium } = await import("playwright");
    return await chromium.launch();
  } catch {
    return undefined;
  }
})();

const SHOTS = process.env.PINBOARD_SCREENSHOTS;

interface Machine {
  base: string;
  home: string;
  root: string;
  dir: string;
  ctx: BoardContext;
  outside: string;
  server: BoardServer;
  url: string;
}

async function machine(): Promise<Machine> {
  // For the screens, a short folder that names nothing of the machine it runs on (a pasted path shows in one).
  const base = await mkdtemp(path.join(SHOTS && process.platform !== "win32" ? "/tmp" : os.tmpdir(), "pinboard-attach-page-"));
  const home = path.join(base, "home");
  const workspace = path.join(home, "projects");
  const root = path.join(workspace, "my-app");
  const outside = path.join(base, "outside");
  const write = (file: string, text: string | Buffer): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  write(path.join(root, "docs", "plan.md"), "# The plan\n\nTwo options.\n");
  write(path.join(root, "src", "cache.ts"), "export const ttl = 60;\n");
  write(path.join(home, "Documents", "brief.pdf"), "%PDF-1.7\u0000 a made-up brief");
  write(path.join(home, "Documents", "notes.md"), "# Notes\n");
  write(path.join(home, "Pictures", "whiteboard.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]));
  write(path.join(outside, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  const dir = path.join(root, "docs", "codelead", "board");
  const ctx = boardContext({ dir, root, home });
  initBoard(ctx, { name: "my-app", participants: [{ id: "robin", kind: "person", name: "Robin" }, { id: "claude", kind: "agent", name: "Claude Code" }] });
  createCards(
    ctx,
    "robin",
    [
      {
        type: "task",
        title: "Write the cache layer",
        description: "The plan is in the attachments.",
        attachments: [{ path: "docs/plan.md" }, { path: "src/cache.ts", lines: "12-40" }, { path: "<home>/Documents/brief.pdf" }, { path: "api:design/flow.png" }]
      },
      { type: "task", title: "Measure the reads", description: "" },
      { type: "task", title: "Sketch the cache's states", description: "" }
    ],
    { tagCreator: false }
  );
  const pageDir = path.join(base, "page");
  await buildPage(pageLocation(), pageDir);
  const server = createBoardServer({ dir, root, home, pageDir, watch: false, log: () => undefined, schedulesEveryMs: 0 });
  const url = (await server.listen(0)).url;
  return { base, home, root, dir, ctx, outside, server, url };
}

// The page's own code is given as text: this test's TypeScript knows Node's types, not the browser's.

/** A paste on the element `selector` names, with the text a clipboard would give. */
async function paste(page: Page, selector: string, text: string): Promise<void> {
  await page.evaluate(
    `(() => { const data = new DataTransfer(); data.setData("text/plain", ${JSON.stringify(text)}); document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); })()`
  );
}

/**
 * Files dragged over the open card (the drag events a file manager's drag gives): `steps` says which
 * events (dragenter and dragover, then drop). A file is made in the page from its text, or of `size`
 * zero bytes. `text` instead of files: something dragged that is no file.
 */
async function drag(page: Page, files: Array<{ name: string; text?: string; size?: number }>, steps: Array<"dragenter" | "dragover" | "drop"> = ["dragenter", "dragover", "drop"], text?: string): Promise<void> {
  await page.evaluate(
    `(() => {
      const data = new DataTransfer();
      for (const file of ${JSON.stringify(files)}) data.items.add(new File([file.size !== undefined ? new Uint8Array(file.size) : file.text], file.name));
      ${text !== undefined ? `data.setData("text/plain", ${JSON.stringify(text)});` : ""}
      const panel = document.querySelector("[data-testid='panel']");
      for (const step of ${JSON.stringify(steps)}) panel.dispatchEvent(new DragEvent(step, { dataTransfer: data, bubbles: true, cancelable: true }));
    })()`
  );
}

async function drop(page: Page, files: Array<{ name: string; text?: string; size?: number }>, hold = false): Promise<void> {
  await drag(page, files, hold ? ["dragenter", "dragover"] : ["dragenter", "dragover", "drop"]);
}

describe.skipIf(!browser)("a card's attachments on the page, served by pinboard serve (no host)", () => {
  let m: Machine;
  let context: BrowserContext;
  let page: Page;
  const problems: string[] = [];
  const shot = async (name: string): Promise<void> => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    // The panel slides in; the picture waits for it, with the pointer out of the way.
    await page.mouse.move(2, 890);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const panel = () => page.getByTestId("panel");
  const tiles = () => panel().getByTestId("attachment");
  const open = async (id: number): Promise<void> => {
    await page.goto(`${m.url}?card=${id}`);
    await panel().locator(".panel-title").waitFor();
  };

  beforeAll(async () => {
    m = await machine();
    context = await browser!.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    page = await context.newPage();
    page.on("pageerror", (error) => problems.push(error.message));
  }, 120_000);

  afterAll(async () => {
    await context?.close();
    await m?.server.close();
    if (m) await rm(m.base, { recursive: true, force: true });
  }, 120_000);

  it("shows each attachment as a tile: its kind, its name, where it is, its lines, and 'not here'", async () => {
    await open(1);
    await expect.poll(() => tiles().count()).toBe(4);
    expect(await Promise.all([0, 1, 2, 3].map((index) => tiles().nth(index).getAttribute("data-kind")))).toEqual(["document", "code", "document", "image"]);
    expect(await panel().locator(".attachment-name").allInnerTexts()).toEqual(["plan.md", "cache.ts", "brief.pdf", "flow.png"]);
    expect(await panel().getByTestId("attachment-where").allInnerTexts()).toEqual(["my-app · docs/", "my-app · src/ · lines 12–40", "home folder · Documents/", "api · design/ · not here"]);
    // Without a host: the editor link opens a file here; nothing for one that is not here; no "Show in folder".
    expect(await tiles().nth(2).locator("a.attachment-name").getAttribute("href")).toMatch(/^vscode:\/\/file\/.+\/home\/Documents\/brief\.pdf$/);
    expect(await tiles().nth(3).locator("a").count()).toBe(0);
    expect(await panel().getByTestId("attachment-reveal").count()).toBe(0);
    // No file dialog without a host; a file input copies into the board instead.
    expect(await panel().getByTestId("attach-choose").count()).toBe(0);
    expect(await panel().getByTestId("attach-upload").isVisible()).toBe(true);
    expect(await panel().locator(".attachment-help").innerText()).toContain("Linking a dropped file needs the desktop app");
    await panel().getByTestId("panel-attachments").scrollIntoViewIfNeeded();
    await shot("attach-card-four");
  });

  it("links a file of the project pasted as its path with no question; a home-folder file asks, Link first", async () => {
    await open(2);
    await paste(page, "[data-testid='panel'] .panel-scroll", path.join(m.root, "docs", "plan.md"));
    await expect.poll(() => tiles().count()).toBe(1);
    expect(await panel().getByTestId("attach-choice").count()).toBe(0);
    expect(getCard(m.ctx, 2).card.attachments).toEqual([{ path: "docs/plan.md" }]);
    // Two paths, one a line: the home-folder one asks Link or Copy, Link checked the first time.
    await paste(page, "[data-testid='panel'] .panel-scroll", `${path.join(m.home, "Documents", "notes.md")}\n${path.join(m.root, "src", "cache.ts")}`);
    await panel().getByTestId("attach-choice").waitFor();
    await expect.poll(() => tiles().count()).toBe(2);
    expect(await panel().getByTestId("choice-link").locator("input").isChecked()).toBe(true);
    expect(await panel().getByTestId("attach-choice").innerText()).toContain("Stays where it is; opens on this computer only.");
    expect(await panel().getByTestId("attach-choice").innerText()).toContain("Travels with the project; everyone who has the project gets it.");
    await shot("attach-choice");
    await panel().getByTestId("attach-go").click();
    await expect.poll(() => getCard(m.ctx, 2).card.attachments.map((entry) => entry.path)).toEqual(["docs/plan.md", "src/cache.ts", "<home>/Documents/notes.md"]);
    // A text that is not one path a line is a plain paste: nothing is attached.
    await paste(page, "[data-testid='panel'] .panel-scroll", "Read the plan first.");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(getCard(m.ctx, 2).card.attachments).toHaveLength(3);
  });

  it("offers 'Attach this file instead' for a path pasted into a text field; the paste itself stays a plain paste", async () => {
    await open(3);
    await panel().getByTestId("reply-text").click();
    const brief = path.join(m.home, "Documents", "brief.pdf");
    await page.keyboard.insertText(`See ${brief}`);
    await paste(page, "[data-testid='panel'] [data-testid='reply-text']", brief);
    await panel().getByTestId("paste-hint").waitFor();
    expect(await panel().getByTestId("paste-hint").innerText()).toContain("Attach brief.pdf instead");
    expect(getCard(m.ctx, 3).card.attachments).toEqual([]);
    await shot("attach-paste-hint");
    await panel().getByTestId("paste-hint-attach").click();
    // The path leaves the comment, and the file is offered as an attachment (a home-folder file asks first).
    await expect.poll(() => panel().getByTestId("reply-text").inputValue()).toBe("See ");
    await panel().getByTestId("attach-choice").waitFor();
    await panel().getByTestId("attach-go").click();
    await expect.poll(() => getCard(m.ctx, 3).card.attachments).toEqual([{ path: "<home>/Documents/brief.pdf" }]);
    // A text that is not exactly one path offers nothing.
    await panel().getByTestId("reply-text").fill("");
    await page.keyboard.insertText("just words");
    await paste(page, "[data-testid='panel'] [data-testid='reply-text']", "just words");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await panel().getByTestId("paste-hint").count()).toBe(0);
  });

  it("shows a drop target while files are dragged over the card, copies a dropped file into the board (Link needs the desktop app), and remembers Copy", async () => {
    await open(3);
    await drop(page, [{ name: "meeting-notes.md", text: "# Notes of the meeting\n" }], true);
    await panel().getByTestId("drop-target").waitFor();
    expect(await panel().getByTestId("drop-target").innerText()).toContain("Drop to attach to #3");
    await shot("attach-drop-target");
    await drag(page, [{ name: "meeting-notes.md", text: "# Notes of the meeting\n" }], ["drop"]);
    await panel().getByTestId("attach-choice").waitFor();
    expect(await panel().getByTestId("drop-target").count()).toBe(0);
    expect(await panel().getByTestId("choice-link").locator("input").isDisabled()).toBe(true);
    expect(await panel().getByTestId("choice-link").innerText()).toContain("Needs the desktop app");
    await panel().getByTestId("attach-go").click();
    const stored = "docs/codelead/board/attachments/0003/meeting-notes.md";
    await expect.poll(() => getCard(m.ctx, 3).card.attachments.map((entry) => entry.path)).toContain(stored);
    expect(fs.readFileSync(path.join(m.root, ...stored.split("/")), "utf8")).toBe("# Notes of the meeting\n");
    await expect.poll(() => panel().getByTestId("attachment-where").last().innerText()).toBe("in the board");
    // Copy is now the default.
    await drop(page, [{ name: "sketch.png", text: "\u0000png" }]);
    await panel().getByTestId("attach-choice").waitFor();
    expect(await panel().getByTestId("choice-copy").locator("input").isChecked()).toBe(true);
    await panel().getByTestId("attach-go").click();
    await expect.poll(() => getCard(m.ctx, 3).card.attachments.map((entry) => entry.path)).toContain("docs/codelead/board/attachments/0003/sketch.png");
    // Something dragged that is no file (a text) does nothing.
    await drag(page, [], ["dragenter", "dragover"], "words");
    expect(await panel().getByTestId("drop-target").count()).toBe(0);
  });

  it("refuses a copy whose text holds a secret, in the guard's words, and warns from 5 MB with the size", async () => {
    await open(2);
    await drop(page, [{ name: "settings.env", text: "Server=db;Password=hunter2x;\n" }]);
    await panel().getByTestId("attach-choice").waitFor();
    await panel().getByTestId("attach-go").click();
    await panel().getByTestId("attach-refused").waitFor();
    expect(await panel().getByTestId("attach-refused").innerText()).toContain("the text of settings.env looks like it holds a secret");
    await shot("attach-secret-refused");
    await page.keyboard.press("Escape");
    expect(fs.existsSync(path.join(m.dir, "attachments", "0002"))).toBe(false);
    // A large file: the size, and a confirmation before anything is sent.
    await drag(page, [{ name: "recording.mp4", size: 5 * 1024 * 1024 + 200_000 }], ["drop"]);
    await panel().getByTestId("attach-choice").waitFor();
    await panel().getByTestId("attach-go").click();
    await panel().getByTestId("attach-large").waitFor();
    expect(await panel().getByTestId("attach-large").innerText()).toContain("recording.mp4 is 5.2 MB");
    await shot("attach-size-warning");
    await panel().getByTestId("attach-large-go").click();
    await expect.poll(() => getCard(m.ctx, 2).card.attachments.map((entry) => entry.path), { timeout: 15_000 }).toContain("docs/codelead/board/attachments/0002/recording.mp4");
  });

  it("copies a link into the board from its tile (the copy replaces the link), and removing a copy removes its file", async () => {
    await open(2);
    const notes = tiles().filter({ hasText: "notes.md" });
    await notes.getByTestId("attachment-copy").click();
    const stored = "docs/codelead/board/attachments/0002/notes.md";
    await expect.poll(() => getCard(m.ctx, 2).card.attachments.map((entry) => entry.path)).toContain(stored);
    expect(getCard(m.ctx, 2).card.attachments.map((entry) => entry.path)).not.toContain("<home>/Documents/notes.md");
    expect(fs.existsSync(path.join(m.root, ...stored.split("/")))).toBe(true);
    // The three places, side by side: a project, the home folder, the board.
    await paste(page, "[data-testid='panel'] .panel-scroll", path.join(m.home, "Pictures", "whiteboard.png"));
    await panel().getByTestId("attach-choice").waitFor();
    await panel().getByTestId("choice-link").click();
    await panel().getByTestId("attach-go").click();
    await expect.poll(() => getCard(m.ctx, 2).card.attachments.map((entry) => entry.path)).toContain("<home>/Pictures/whiteboard.png");
    await panel().getByTestId("panel-attachments").scrollIntoViewIfNeeded();
    await shot("attach-three-places");
    // Removing the copy: its file goes.
    await tiles().filter({ hasText: "notes.md" }).getByTestId("attachment-remove").click();
    await expect.poll(() => fs.existsSync(path.join(m.root, ...stored.split("/")))).toBe(false);
    expect(getCard(m.ctx, 2).card.attachments.map((entry) => entry.path)).not.toContain(stored);
  });

  it("reads in the dark theme", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await open(1);
    await panel().getByTestId("panel-attachments").scrollIntoViewIfNeeded();
    await shot("attach-card-dark");
    await page.emulateMedia({ colorScheme: "light" });
    expect(problems).toEqual([]);
  });
});

describe.skipIf(!browser)("a card's attachments with a host's bridge (window.pinboardHost)", () => {
  let m: Machine;
  let context: BrowserContext;
  let page: Page;
  const shot = async (name: string): Promise<void> => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    // The panel slides in; the picture waits for it, with the pointer out of the way.
    await page.mouse.move(2, 890);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const panel = () => page.getByTestId("panel");
  const tiles = () => panel().getByTestId("attachment");
  const calls = (): Promise<Array<{ fn: string; ref?: unknown }>> => page.evaluate("window.hostCalls") as Promise<Array<{ fn: string; ref?: unknown }>>;
  const open = async (id: number): Promise<void> => {
    await page.goto(`${m.url}?card=${id}`);
    await panel().locator(".panel-title").waitFor();
  };

  beforeAll(async () => {
    m = await machine();
    context = await browser!.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    // The fake host: the file dialog answers with the paths the test gives; a dropped file's path is found by its name.
    const picks = [[path.join(m.root, "src", "cache.ts")], [path.join(m.outside, "diagram.png")]];
    const paths = { "brief.pdf": path.join(m.home, "Documents", "brief.pdf") };
    await context.addInitScript(`(() => {
      const picks = ${JSON.stringify(picks)};
      const paths = ${JSON.stringify(paths)};
      const calls = [];
      window.hostCalls = calls;
      window.pinboardHost = {
        pickFiles: async () => { calls.push({ fn: "pickFiles" }); return picks.shift() || []; },
        pathOfFile: (file) => paths[file.name],
        openFile: async (ref) => { calls.push({ fn: "openFile", ref }); return { done: true }; },
        showInFolder: async (ref) => { calls.push({ fn: "showInFolder", ref }); return { done: true, words: "Shown in its folder." }; }
      };
    })()`);
    page = await context.newPage();
  }, 120_000);

  afterAll(async () => {
    await context?.close();
    await m?.server.close();
    if (m) await rm(m.base, { recursive: true, force: true });
  }, 120_000);

  it("opens and shows in folder through the host, naming the card and the attachment, never a path", async () => {
    await open(1);
    await tiles().nth(2).getByTestId("attachment-open").click();
    await tiles().nth(2).getByTestId("attachment-reveal").click();
    await expect.poll(calls).toEqual([
      { fn: "openFile", ref: { card: "1", attachment: "<home>/Documents/brief.pdf", index: 2 } },
      { fn: "showInFolder", ref: { card: "1", attachment: "<home>/Documents/brief.pdf", index: 2 } }
    ]);
    // A file that is not here: neither.
    expect(await tiles().nth(3).getByTestId("attachment-open").count()).toBe(0);
    expect(await tiles().nth(3).getByTestId("attachment-reveal").count()).toBe(0);
    expect(await panel().locator(".attachment-help").innerText()).toBe("Or drop files on the card, or paste them.");
  });

  it("chooses files with the host's dialog: a file of the project is linked; one from outside the workspace can only be copied", async () => {
    await open(2);
    await panel().getByTestId("attach-type").click();
    await panel().getByTestId("attach-path").waitFor();
    await panel().getByTestId("panel-attachments").scrollIntoViewIfNeeded();
    await shot("attach-adder-open");
    await page.keyboard.press("Escape");
    await panel().getByTestId("attach-choose").click();
    await expect.poll(() => getCard(m.ctx, 2).card.attachments).toEqual([{ path: "src/cache.ts" }]);
    await panel().getByTestId("attach-choose").click();
    await panel().getByTestId("attach-choice").waitFor();
    expect(await panel().getByTestId("choice-link").locator("input").isDisabled()).toBe(true);
    expect(await panel().getByTestId("choice-link").innerText()).toContain("Not in a project of the workspace or under the home folder");
    await panel().getByTestId("attach-go").click();
    await expect.poll(() => getCard(m.ctx, 2).card.attachments.map((entry) => entry.path)).toContain("docs/codelead/board/attachments/0002/diagram.png");
  });

  it("drops a file by its path, as the host tells it", async () => {
    await open(3);
    await drop(page, [{ name: "brief.pdf", text: "" }]);
    await panel().getByTestId("attach-choice").waitFor();
    expect(await panel().getByTestId("choice-link").locator("input").isDisabled()).toBe(false);
    await panel().getByTestId("choice-link").click();
    await panel().getByTestId("attach-go").click();
    await expect.poll(() => getCard(m.ctx, 3).card.attachments).toEqual([{ path: "<home>/Documents/brief.pdf" }]);
  });
});
