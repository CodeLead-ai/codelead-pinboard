import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boardContext, createCards, initBoard, type BoardContext } from "../core/index.js";
import { buildPage, createBoardServer, pageLocation, type BoardServer } from "../server/index.js";

const browser: Browser | undefined = await (async () => {
  try {
    const { chromium } = await import("playwright");
    return await chromium.launch();
  } catch {
    return undefined;
  }
})();

/**
 * A board made the way a newcomer's is (`init` with a person and Claude Code, in docs/pinboard): the
 * page names no other program. CodeLead's queue (Send to CodeLead, the For CodeLead filter) is
 * offered only on a board CodeLead takes part in (codelead.browser.test.ts).
 */
describe.skipIf(!browser)("the page of a board without CodeLead", () => {
  let base: string;
  let ctx: BoardContext;
  let server: BoardServer;
  let context: BrowserContext;
  let page: Page;

  /** Every text the page shows or says: the body's text, and each title, label and placeholder. */
  const everyText = async (): Promise<string> =>
    String(
      await page.evaluate(
        `[document.body.innerText, ...[...document.querySelectorAll("[title], [aria-label], [placeholder], [alt]")].flatMap((element) => ["title", "aria-label", "placeholder", "alt"].map((name) => element.getAttribute(name) ?? ""))].join("\\n")`
      )
    );

  beforeAll(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-newcomer-"));
    const root = path.join(base, "storefront");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    const dir = path.join(root, "docs", "pinboard");
    ctx = boardContext({ dir, root, home: "/home/tester" });
    initBoard(ctx, {
      name: "storefront-workspace",
      participants: [
        { id: "robin", kind: "person", name: "Robin" },
        { id: "claude", kind: "agent", name: "Claude Code" }
      ]
    });
    createCards(ctx, "robin", [
      { type: "task", title: "Add a sign-in page", column: "backlog", tags: ["area:auth"] },
      { type: "question", title: "Which port should the dev server use?", column: "inbox" }
    ]);
    const pageDir = path.join(base, "page");
    await buildPage(pageLocation(), pageDir);
    server = createBoardServer({ dir, root, pageDir, log: () => undefined, command: "pinboard" });
    const url = (await server.listen(0)).url;
    context = await browser!.newContext({ viewport: { width: 1600, height: 900 } });
    page = await context.newPage();
    await page.goto(url);
    await page.locator(".tile[data-card='1']").waitFor();
  }, 120_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await server?.close();
    if (base) fs.rmSync(base, { recursive: true, force: true });
  }, 120_000);

  it("shows no CodeLead on the board: no filter, no badge, no word", async () => {
    expect(await page.getByRole("button", { name: "For CodeLead" }).count()).toBe(0);
    expect(await page.locator(".chip-codelead").count()).toBe(0);
    expect(await everyText()).not.toMatch(/codelead/i);
  });

  it("shows no Send to CodeLead on an open card, and no CodeLead word in the panel", async () => {
    await page.locator(".tile[data-card='1']").click();
    const panel = page.getByTestId("panel");
    await panel.getByTestId("panel-title").waitFor();
    expect(await panel.getByRole("button", { name: /CodeLead/ }).count()).toBe(0);
    expect(await everyText()).not.toMatch(/codelead/i);
    await page.keyboard.press("Escape");
  });
});
