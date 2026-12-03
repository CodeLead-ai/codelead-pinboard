import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addComment, boardContext, createCards, getCard, initBoard, moveCard, updateCard, type BoardContext } from "../core/index.js";
import { buildPage, createBoardServer, pageLocation, type BoardServer } from "../server/index.js";

/**
 * Saving on the page while the card changes under the person's hands: an editor is refused only when
 * someone else changed the part it saves (then it shows both versions and keeps the person's text);
 * anything else written meanwhile (an attachment, a comment, a tag, from the page or from an agent)
 * never makes a save fail. The typed text is never lost: not to a refusal, not to the live stream, not
 * to closing the card (it asks once).
 *
 * The card's `updated` is whole seconds: each step that must change it waits a second first.
 *
 * With PINBOARD_SCREENSHOTS=<folder>, it saves the notice of a conflict and the question before closing.
 */
const SHOTS = process.env.PINBOARD_SCREENSHOTS;
const browser: Browser | undefined = await (async () => {
  try {
    const { chromium } = await import("playwright");
    return await chromium.launch();
  } catch {
    return undefined;
  }
})();

describe.skipIf(!browser)("saving on the page while the card changes", () => {
  let base = "";
  let dir = "";
  let ctx: BoardContext;
  let server: BoardServer;
  let url = "";
  let context: BrowserContext;
  let page: Page;
  const problems: string[] = [];

  const tile = (id: number) => page.locator(`.tile[data-card='${id}']`);
  const panel = () => page.getByTestId("panel");
  const fileOf = (id: number): string => {
    const name = fs.readdirSync(path.join(dir, "items")).find((entry) => entry.startsWith(`${String(id).padStart(4, "0")}-`));
    if (!name) throw new Error(`no file for card ${id}`);
    return fs.readFileSync(path.join(dir, "items", name), "utf8");
  };
  /** A second, so that the next write gives the card another `updated`. */
  const nextSecond = (): Promise<void> => page.waitForTimeout(1100);
  const card = (title: string, input: Record<string, unknown> = {}): number =>
    Number(createCards(ctx, "robin", [{ type: "task", title, column: "backlog", ...input }], { tagCreator: false })[0]!.card.id);
  /** Opens a card alone, from its tile (the board first, when the page is elsewhere). */
  const open = async (id: number, title: string): Promise<void> => {
    if (!page.url().startsWith(url)) await page.goto(url);
    await tile(id).click();
    await expect.poll(() => panel().locator(".panel-title").textContent()).toBe(title);
  };
  const shot = async (name: string): Promise<void> => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const closeAll = async (): Promise<void> => {
    while ((await page.getByTestId("panel").count()) > 0) {
      await page.getByTestId("panel").getByTestId("panel-close").click();
      if ((await page.getByTestId("confirm-leave").count()) > 0) await page.getByTestId("leave-close").click();
    }
  };

  beforeAll(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "pinboard-save-"));
    const root = path.join(base, "repo");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "plan.md"), "# The plan\n");
    dir = path.join(root, "docs", "codelead", "board");
    ctx = boardContext({ dir, root, home: "/home/tester" });
    initBoard(ctx, { name: "test-workspace", participants: [
      { id: "robin", kind: "person", name: "Robin" },
      { id: "claude", kind: "agent", name: "Claude Code" }
    ] });
    const outDir = path.join(base, "page");
    await buildPage(pageLocation(), outDir);
    server = createBoardServer({ dir, root, home: "/home/tester", pageDir: outDir, debounceMs: 30, settleMs: 300, schedulesEveryMs: 0, log: () => undefined });
    url = (await server.listen(0)).url;
    context = await browser!.newContext({ viewport: { width: 1600, height: 900 }, colorScheme: "light" });
    await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    page = await context.newPage();
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // Not page errors: the fonts this test blocks, the 409 of the real conflict it provokes, the process it takes away on purpose.
      if (message.type() === "error" && !/fonts\.googleapis|ERR_FAILED|status of 409 \(Conflict\)/.test(message.text())) problems.push(message.text());
    });
    await page.goto(url);
  }, 120_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    if (base) await rm(base, { recursive: true, force: true });
  }, 120_000);

  it("the owner's steps: a new card, a description typed and not saved, an attachment added, then the description saved", async () => {
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("n");
    const composer = page.getByTestId("composer");
    await composer.waitFor();
    await composer.getByLabel("Title").fill("Write the import");
    await composer.getByRole("button", { name: "Create card" }).click();
    await expect.poll(() => panel().locator(".panel-title").textContent()).toBe("Write the import");
    const id = Number(await panel().getAttribute("data-card"));
    await panel().getByRole("button", { name: "Edit the description" }).click();
    await panel().getByLabel("the description").fill("Read the plan first, then write the importer.");
    await nextSecond();
    await panel().getByTestId("attach-type").click();
    await panel().getByTestId("attach-path").fill("docs/plan.md");
    await panel().getByTestId("attach-path").press("Enter");
    await expect.poll(() => panel().getByTestId("attachment").count()).toBe(1);
    expect(getCard(ctx, id).card.attachments).toEqual([{ path: "docs/plan.md" }]);
    await panel().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => panel().getByTestId("panel-description").innerText()).toContain("Read the plan first, then write the importer.");
    expect(await panel().locator(".refusal").count()).toBe(0);
    expect(await page.getByTestId("message").count()).toBe(0);
    const saved = getCard(ctx, id).card;
    expect(saved.description).toBe("Read the plan first, then write the importer.");
    expect(saved.attachments).toEqual([{ path: "docs/plan.md" }]);
    await closeAll();
  });

  it("saves a description after an agent commented on the card meanwhile", async () => {
    const id = card("Measure the reads");
    await open(id, "Measure the reads");
    await panel().getByRole("button", { name: "Edit the description" }).click();
    await panel().getByLabel("the description").fill("Measure on the real board, ten runs.");
    await nextSecond();
    addComment(ctx, id, { as: "claude", body: "I can take the measuring." });
    await expect.poll(() => panel().getByTestId("comment").count(), { timeout: 5000 }).toBe(1);
    await panel().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => panel().getByTestId("panel-description").innerText()).toContain("Measure on the real board, ten runs.");
    expect(await panel().locator(".refusal").count()).toBe(0);
    expect(getCard(ctx, id).card.description).toBe("Measure on the real board, ten runs.");
    expect(getCard(ctx, id).card.thread.map((comment) => comment.body)).toEqual(["I can take the measuring."]);
    await closeAll();
  });

  it("saves a title after a tag was added from the same panel", async () => {
    const id = card("Cache the reads");
    await open(id, "Cache the reads");
    await panel().getByRole("button", { name: "Edit the title" }).click();
    await panel().getByLabel("the title").fill("Cache the board's reads");
    await nextSecond();
    await panel().getByRole("button", { name: "Add a tag" }).click();
    await panel().getByLabel("New tag").fill("area:cache");
    await panel().getByLabel("New tag").press("Enter");
    await expect.poll(() => panel().locator(".tag-editor .chip", { hasText: "area:cache" }).count()).toBe(1);
    expect(await panel().getByLabel("the title").inputValue()).toBe("Cache the board's reads");
    await panel().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => panel().locator(".panel-title").textContent()).toBe("Cache the board's reads");
    expect(await panel().locator(".refusal").count()).toBe(0);
    expect(getCard(ctx, id).card).toMatchObject({ title: "Cache the board's reads", tags: ["area:cache"] });
    await closeAll();
  });

  it("a real conflict: the description changed by someone else is not written over; both versions show, the text stays, Keep mine saves it, Take theirs asks first", async () => {
    const id = card("Pick the key", { description: "The first words." });
    await open(id, "Pick the key");
    await panel().getByRole("button", { name: "Edit the description" }).click();
    const editor = panel().getByLabel("the description");
    await editor.fill("A version key, as we said.");
    await nextSecond();
    updateCard(ctx, id, { as: "claude", changes: { description: "A TTL of one minute." } });
    await panel().getByRole("button", { name: "Save" }).click();
    const notice = panel().getByTestId("conflict");
    await notice.waitFor();
    expect(await notice.locator(".conflict-words").textContent()).toMatch(/^Claude Code changed this description at \d\d:\d\dZ while you were writing\. Yours is kept below\.$/);
    expect(await notice.getByTestId("conflict-theirs").textContent()).toBe("A TTL of one minute.");
    expect(await editor.inputValue()).toBe("A version key, as we said.");
    expect(getCard(ctx, id).card.description).toBe("A TTL of one minute.");
    expect(await panel().locator(".refusal").count()).toBe(0);
    await shot("save-conflict");
    await notice.getByTestId("conflict-keep").click();
    await expect.poll(() => panel().getByTestId("panel-description").innerText()).toContain("A version key, as we said.");
    expect(getCard(ctx, id).card.description).toBe("A version key, as we said.");
    expect(await panel().getByTestId("conflict").count()).toBe(0);

    // Again, and this time the person takes theirs: asked first, since the person's text would go.
    await panel().getByRole("button", { name: "Edit the description" }).click();
    await editor.fill("A version key, final.");
    await nextSecond();
    updateCard(ctx, id, { as: "claude", changes: { description: "A TTL after all." } });
    await panel().getByRole("button", { name: "Save" }).click();
    await notice.waitFor();
    await notice.getByTestId("conflict-take").click();
    expect(await editor.inputValue()).toBe("A version key, final.");
    await notice.getByTestId("conflict-drop").click();
    await expect.poll(() => panel().getByTestId("panel-description").innerText()).toContain("A TTL after all.");
    expect(getCard(ctx, id).card.description).toBe("A TTL after all.");
    await closeAll();
  });

  it("keeps an open editor's text while the live stream changes the card: a comment, and a type that no longer has the field", async () => {
    const id = Number(
      createCards(ctx, "robin", [{ type: "decision", title: "Choose the store", column: "pinned", fields: { ask: "Files or a database? I recommend files." } }], { tagCreator: false })[0]!.card.id
    );
    await open(id, "Choose the store");
    await panel().getByTestId("panel-ask").getByRole("button", { name: "Edit the ask" }).click();
    const ask = panel().getByLabel("the ask");
    await ask.fill("Files or a database? I recommend files, for now.");
    await nextSecond();
    addComment(ctx, id, { as: "claude", body: "Files are enough for a year." });
    await expect.poll(() => panel().getByTestId("comment").count(), { timeout: 5000 }).toBe(1);
    expect(await ask.inputValue()).toBe("Files or a database? I recommend files, for now.");
    // The agent makes it a task: a task has no ask, and the open editor stays with the person's text.
    updateCard(ctx, id, { as: "claude", changes: { type: "task" } });
    await expect.poll(() => panel().getByTestId("panel-type").inputValue(), { timeout: 5000 }).toBe("task");
    expect(await ask.count()).toBe(1);
    expect(await ask.inputValue()).toBe("Files or a database? I recommend files, for now.");
    await closeAll();
  });

  it("asks once before closing a card on text not saved: Keep writing keeps it, Close without saving closes; a card with nothing typed closes at once", async () => {
    const id = card("Name the cache key");
    const other = card("Write the cache layer");
    await open(id, "Name the cache key");
    await panel().getByRole("button", { name: "Edit the description" }).click();
    // Opened and nothing typed: nothing to lose, no question.
    await panel().getByTestId("panel-close").click();
    await expect.poll(() => page.getByTestId("panel").count()).toBe(0);
    expect(await page.getByTestId("confirm-leave").count()).toBe(0);

    await open(id, "Name the cache key");
    await panel().getByRole("button", { name: "Edit the description" }).click();
    await panel().getByLabel("the description").fill("cache:<card id>:<updated>");
    await panel().getByTestId("panel-close").click();
    const dialog = page.getByTestId("confirm-leave");
    await dialog.waitFor();
    expect(await dialog.innerText()).toContain(`#${id}: the description`);
    await shot("save-leave");
    await dialog.getByTestId("leave-stay").click();
    await expect.poll(() => page.getByTestId("confirm-leave").count()).toBe(0);
    expect(await panel().getByLabel("the description").inputValue()).toBe("cache:<card id>:<updated>");
    // Another card opened from the board would close this one: asked too.
    await tile(other).click();
    await dialog.waitFor();
    await dialog.getByTestId("leave-stay").click();
    expect(await panel().getAttribute("data-card")).toBe(String(id));
    // A save the process cannot answer keeps the text and says why.
    await page.route(`**/api/items/${id}`, (route) => (route.request().method() === "PUT" ? route.abort() : route.continue()));
    await panel().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => panel().locator(".refusal").textContent()).toContain("does not answer");
    expect(await panel().getByLabel("the description").inputValue()).toBe("cache:<card id>:<updated>");
    await page.unroute(`**/api/items/${id}`);
    await panel().getByTestId("panel-close").click();
    await dialog.waitFor();
    await dialog.getByTestId("leave-close").click();
    await expect.poll(() => page.getByTestId("panel").count()).toBe(0);
    expect(getCard(ctx, id).card.description).toBe("");
  });

  it("moves a card while an agent's comment is on its way to the page, and comments right after an agent's move", async () => {
    const id = card("Ship the importer");
    await open(id, "Ship the importer");
    const reply = panel().getByTestId("reply-text");
    await reply.fill("Over to review: the importer is done.");
    // The page reads the card again only late: what the person does meanwhile is made on the card as the page last read it.
    const reads = new RegExp(`/api/items/${id}(\\?.*)?$`);
    await page.route(reads, async (route) => {
      if (route.request().method() === "GET") await new Promise((resolve) => setTimeout(resolve, 1500));
      // A read still held when the route is taken away was let through already.
      await route.continue().catch(() => undefined);
    });
    await nextSecond();
    addComment(ctx, id, { as: "claude", body: "Tests pass on my side." });
    await panel().getByTestId("panel-column").selectOption("for-review");
    await expect.poll(() => getCard(ctx, id).card.column).toBe("for-review");
    expect(await page.locator(".message-refusal").count()).toBe(0);
    expect(await reply.inputValue()).toBe("Over to review: the importer is done.");
    // The agent takes it back to work; the person's comment, sent before the page has read that, lands.
    await nextSecond();
    moveCard(ctx, id, { as: "claude", to: "in-progress" });
    await panel().getByTestId("reply-send").click();
    await expect.poll(() => getCard(ctx, id).card.thread.map((comment) => comment.body)).toEqual(["Tests pass on my side.", "Over to review: the importer is done."]);
    expect(await panel().getByTestId("reply").locator(".refusal").count()).toBe(0);
    await page.unroute(reads);
    await closeAll();
  });

  it("sends a save again, without a word, when the card's file changed while it was written (a refusal that names no part), three times at most, unless the part itself changed", async () => {
    const id = card("Retry the save");
    await open(id, "Retry the save");
    const race = { status: 409, contentType: "application/json", body: JSON.stringify({ refused: "stale", message: `Refused: items/${String(id).padStart(4, "0")}-retry-the-save.md changed while it was being written; nothing was written. Read the card again and redo the change.` }) };
    let puts = 0;
    const writes = new RegExp(`/api/items/${id}$`);
    await page.route(writes, (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      puts += 1;
      return puts === 1 ? route.fulfill(race) : route.continue();
    });
    await panel().getByRole("button", { name: "Edit the title" }).click();
    await panel().getByLabel("the title").fill("Retry the save, once");
    await panel().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => panel().locator(".panel-title").textContent()).toBe("Retry the save, once");
    expect(puts).toBe(2);
    expect(await panel().locator(".refusal").count()).toBe(0);
    await page.unroute(writes);
    // Refused so every time: after the first try and three more, the words show, and the text stays.
    puts = 0;
    await page.route(writes, (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      puts += 1;
      return route.fulfill(race);
    });
    await panel().getByRole("button", { name: "Edit the title" }).click();
    await panel().getByLabel("the title").fill("Retry the save, in vain");
    await panel().getByRole("button", { name: "Save" }).click();
    await expect.poll(() => panel().locator(".refusal").textContent()).toMatch(/changed while it was being written; nothing was written\. .* The page has read it again\.$/);
    expect(puts).toBe(4);
    expect(await panel().getByLabel("the title").inputValue()).toBe("Retry the save, in vain");
    await page.unroute(writes);
    await panel().getByRole("button", { name: "Cancel" }).click();
    // Refused naming no part while someone did change the title: the page compares what it read again and sends nothing over it.
    puts = 0;
    await page.route(writes, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      puts += 1;
      updateCard({ ...ctx, now: () => new Date(Date.now() + 60_000) }, id, { as: "claude", changes: { title: "Retry the save, the agent's way" } });
      return route.fulfill(race);
    });
    await panel().getByRole("button", { name: "Edit the title" }).click();
    await panel().getByLabel("the title").fill("Retry the save, mine");
    await panel().getByRole("button", { name: "Save" }).click();
    await panel().getByTestId("conflict").waitFor();
    expect(await panel().getByTestId("conflict-theirs").textContent()).toBe("Retry the save, the agent's way");
    expect(puts).toBe(1);
    expect(getCard(ctx, id).card.title).toBe("Retry the save, the agent's way");
    await page.unroute(writes);
    await closeAll();
  });

  it("raised no error in the page along the way", () => {
    expect(problems).toEqual([]);
  });
}, 30_000);
