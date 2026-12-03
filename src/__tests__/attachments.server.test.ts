import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boardContext, createCards, getCard, initBoard } from "../core/index.js";
import { createBoardServer, type AttachmentCheckPayload, type CardDetail, type RefusalPayload, type WritePayload } from "../server/index.js";

/**
 * The page's process and attachments: the check of the paths a person gives (the form a card would
 * keep, whether a file is there, why not), each attachment resolved on this machine (the projects a
 * host knows included), the page's write of links and copies, and the upload of a file's bytes for a
 * copy. Made-up files in a temporary folder that stands for the machine.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function served(options: { hostKnowsProject?: boolean } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "pinboard-attach-server-"));
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const root = path.join(home, "projects", "my-app");
  const elsewhere = path.join(home, "work", "website-api");
  const outside = path.join(base, "outside");
  for (const folder of [path.join(root, ".git"), path.join(root, "docs"), path.join(home, "Documents"), path.join(elsewhere, "docs"), outside]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "plan.md"), "# The plan\n");
  fs.writeFileSync(path.join(home, "Documents", "brief.pdf"), "%PDF-1.7\u0000made up");
  fs.writeFileSync(path.join(elsewhere, "docs", "contract.md"), "# The contract\n");
  fs.writeFileSync(path.join(outside, "diagram.png"), Buffer.from([0x89, 0x50, 0, 1]));
  const dir = path.join(root, "docs", "codelead", "board");
  const ctx = boardContext({ dir, root, home });
  initBoard(ctx, { name: "my-app", participants: [{ id: "robin", kind: "person", name: "Robin" }] });
  createCards(ctx, "robin", [{ type: "task", title: "Write the plan", attachments: [{ path: "website-api:docs/contract.md" }] }], { tagCreator: false });
  const pageDir = path.join(base, "page");
  fs.mkdirSync(pageDir);
  fs.writeFileSync(path.join(pageDir, "index.html"), "<!doctype html><title>t</title>");
  const server = createBoardServer({ dir, root, home, pageDir, watch: false, log: () => undefined, schedulesEveryMs: 0, ...(options.hostKnowsProject ? { projects: () => [{ name: "website-api", folder: elsewhere }] } : {}) });
  const { url } = await server.listen(0);
  cleanups.push(() => server.close());
  const call = async <T>(method: string, route: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> => {
    const response = await fetch(new URL(route, url), {
      method,
      headers: { ...(body !== undefined && !(body instanceof Uint8Array) ? { "Content-Type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: body instanceof Uint8Array ? body : JSON.stringify(body) } : {})
    });
    return { status: response.status, body: (await response.json()) as T };
  };
  return { base, home, root, dir, elsewhere, outside, ctx, url, call };
}

describe("the page's process and attachments", () => {
  it("checks the paths a person gives: the form a card would keep, whether a file is there, and why not", async () => {
    const s = await served();
    const { status, body } = await s.call<AttachmentCheckPayload>("POST", "/api/attachments/check", {
      paths: [path.join(s.root, "docs", "plan.md"), `${path.join(s.home, "Documents", "brief.pdf")}:2-4`, path.join(s.outside, "diagram.png"), path.join(s.home, "Documents", "gone.md"), s.outside, "docs/plan.md", path.join(s.home, "Password=hunter2x;.txt")]
    });
    expect(status).toBe(200);
    expect(body.copyLimits).toEqual({ warnBytes: 5 * 1024 * 1024, maxBytes: 25 * 1024 * 1024 });
    const [plan, brief, diagram, gone, folder, typed, secret] = body.results;
    expect(plan).toMatchObject({ path: "docs/plan.md", place: "repository", where: "my-app · docs/", exists: true, copyable: true, size: 11 });
    expect(brief).toMatchObject({ path: "<home>/Documents/brief.pdf", lines: "2-4", place: "home", where: "home folder · Documents/", exists: true, copyable: true });
    expect(diagram).toMatchObject({ name: "diagram.png", exists: true, copyable: true, linkRefused: expect.stringContaining("copy it into the board instead") });
    expect(diagram!.path).toBeUndefined();
    expect(gone).toMatchObject({ path: "<home>/Documents/gone.md", exists: false, copyable: false });
    expect(folder).toMatchObject({ kind: "folder", exists: true, copyable: false });
    expect(typed).toMatchObject({ path: "docs/plan.md", exists: true });
    expect(secret).toMatchObject({ exists: false, refused: expect.stringContaining("looks like it holds a secret") });
    // Nothing was written: the check is a read.
    expect(getCard(s.ctx, 1).card.attachments).toHaveLength(1);
    // Another site's page cannot ask.
    expect((await s.call<RefusalPayload>("POST", "/api/attachments/check", { paths: ["/x"] }, { Origin: "https://example.invalid" })).status).toBe(403);
  });

  it("resolves a <project>:<path> attachment in the folder the host gives for that project, and writes a file there in that form", async () => {
    const bare = await served();
    expect((await bare.call<CardDetail>("GET", "/api/items/1")).body.attachments[0]).toMatchObject({ exists: false, where: "website-api · docs/" });
    const withHost = await served({ hostKnowsProject: true });
    const line = (await withHost.call<CardDetail>("GET", "/api/items/1")).body.attachments[0]!;
    expect(line).toMatchObject({ exists: true, place: "project", project: "website-api", where: "website-api · docs/" });
    expect(line.href).toMatch(/^vscode:\/\/file\/.+\/work\/website-api\/docs\/contract\.md$/);
    const checked = (await withHost.call<AttachmentCheckPayload>("POST", "/api/attachments/check", { paths: [path.join(withHost.elsewhere, "docs", "contract.md")] })).body.results[0];
    expect(checked).toMatchObject({ path: "website-api:docs/contract.md", place: "project" });
  });

  it("writes the page's links as the core cites them (a home-folder file as <home>/… when the page asks), removes one, and copies a link into the board", async () => {
    const s = await served();
    const brief = path.join(s.home, "Documents", "brief.pdf");
    expect((await s.call<RefusalPayload>("PUT", "/api/items/1", { changes: { addAttachments: [{ path: brief }] } })).body.refused).toBe("machine-path");
    const linked = await s.call<WritePayload>("PUT", "/api/items/1", { changes: { addAttachments: [{ path: brief }] }, rewriteHomeAttachments: true });
    expect(linked.status).toBe(200);
    expect(linked.body.card.attachments.at(-1)).toMatchObject({ path: "<home>/Documents/brief.pdf", where: "home folder · Documents/", exists: true });
    const copied = await s.call<WritePayload>("PUT", "/api/items/1", { changes: { removeAttachments: [{ path: "<home>/Documents/brief.pdf" }], copyAttachments: [{ path: "<home>/Documents/brief.pdf" }] } });
    expect(copied.status).toBe(200);
    expect(copied.body.card.attachments.map((entry) => [entry.path, entry.where])).toEqual([
      ["website-api:docs/contract.md", "website-api · docs/"],
      ["docs/codelead/board/attachments/0001/brief.pdf", "in the board"]
    ]);
    expect(copied.body.events.map((event) => event.kind)).toEqual(["attachment.removed", "attachment.added"]);
    const removed = await s.call<WritePayload>("PUT", "/api/items/1", { changes: { removeAttachments: [{ path: "docs/codelead/board/attachments/0001/brief.pdf" }] } });
    expect(removed.body.card.attachments).toHaveLength(1);
    expect(fs.existsSync(path.join(s.dir, "attachments"))).toBe(false);
  });

  it("takes a file's bytes for a copy (the page in a browser): its size asks for a confirmation, refused above the limit, and only from this site", async () => {
    const s = await served();
    const route = (query: string): string => `/api/items/1/attachments/upload?${query}`;
    const made = await s.call<WritePayload>("POST", route("name=meeting-notes.md"), new TextEncoder().encode("# Notes\n"), { "Content-Type": "application/octet-stream" });
    expect(made.status).toBe(200);
    expect(made.body.card.attachments.at(-1)).toMatchObject({ path: "docs/codelead/board/attachments/0001/meeting-notes.md", where: "in the board", exists: true });
    expect(made.body.events[0]).toMatchObject({ kind: "attachment.added", data: { copy: true, size: 8 } });
    expect(fs.readFileSync(path.join(s.dir, "attachments", "0001", "meeting-notes.md"), "utf8")).toBe("# Notes\n");
    // A large file waits on the person's confirmation; the refusal says the size for the page to ask.
    const large = new Uint8Array(5 * 1024 * 1024);
    const asked = await s.call<RefusalPayload>("POST", route("name=recording.mp4"), large, { "Content-Type": "application/octet-stream" });
    expect(asked).toMatchObject({ status: 422, body: { refused: "attachment", confirm: true, size: 5 * 1024 * 1024 } });
    expect((await s.call<WritePayload>("POST", route("name=recording.mp4&large=1"), large, { "Content-Type": "application/octet-stream" })).status).toBe(200);
    const huge = await s.call<RefusalPayload>("POST", route("name=huge.bin&large=1"), new Uint8Array(25 * 1024 * 1024 + 1), { "Content-Type": "application/octet-stream" });
    expect(huge).toMatchObject({ status: 413, body: { refused: "attachment" } });
    // A secret in a text is refused in the guard's words, and leaves no file.
    const secret = await s.call<RefusalPayload>("POST", route("name=app.env"), new TextEncoder().encode("Server=db;Password=hunter2x;\n"), { "Content-Type": "application/octet-stream" });
    expect(secret.body).toMatchObject({ refused: "secret" });
    expect(fs.existsSync(path.join(s.dir, "attachments", "0001", "app.env"))).toBe(false);
    // Not as a form another site can send, nor from another site.
    expect((await s.call<RefusalPayload>("POST", route("name=x.txt"), new TextEncoder().encode("x"), { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await s.call<RefusalPayload>("POST", route("name=x.txt"), new TextEncoder().encode("x"), { "Content-Type": "application/octet-stream", Origin: "https://example.invalid" })).status).toBe(403);
    expect(fs.existsSync(path.join(s.dir, "attachments", "0001", "x.txt"))).toBe(false);
  });
});
