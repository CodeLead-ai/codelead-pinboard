import fs from "node:fs";
import path from "node:path";
import { expandHomeRelative } from "./paths.js";

/**
 * Where a card's attachment points, and how a file of this computer is written as one.
 *
 * A card names a file in one of three forms, none of which names this computer:
 *
 *   - a path in the repository the board is in: `docs/plan.md`;
 *   - `<repository>:<path>` for a file in another repository of the workspace (`api:src/app.ts`):
 *     the folder's name when the repository is in the workspace folder (board.json's `workspace`, the
 *     repository's parent when it gives none), or the name of a project a host knows on this
 *     computer (a desktop app's workspace) when its folder is elsewhere;
 *   - `<home>/<path>` for a file under the home folder outside the workspace
 *     (`<home>/Documents/brief.pdf`): the sanitizer's own placeholder, so the person's folder never
 *     reaches the card, and the file is found again on any computer whose home folder holds it.
 *
 * A path of this computer outside all of these (`/tmp/x`, another disk) has no such form: it would
 * hold this computer's layout, a disk's name, and work on no other computer, so a link there is
 * refused, with what to do instead (copy it into the board, or move it into a project or under the
 * home folder).
 *
 * A **copy** is the fourth kind: a file the board copied into its own folder,
 * `attachments/<card id>/<name>` (zero-padded as the card's file is), which git carries with the
 * board. The card names it by its path in the repository (`docs/codelead/board/attachments/0012/brief.pdf`):
 * its place alone says it is a copy, so a card needs no new key and an older card stays valid. A copy
 * is a regular file of at most COPY_LIMITS.maxBytes, from COPY_LIMITS.warnBytes only when the writer
 * confirmed it; a text file's content passes the guard first (the same rules as a card's text).
 */
export interface AttachmentPlaces {
  /** The repository the board is in. */
  root: string;
  /** The folder of the workspace's repositories. */
  workspace: string;
  /** The home folder. */
  home: string;
  /** The projects a host knows on this computer, by name (a desktop app's workspace); the repository's own may be among them. */
  projects?: ReadonlyArray<{ name: string; folder: string }>;
  /** The board folder: a file in its `attachments/` folder is a copy the board made. */
  board?: string;
}

/** The placeholder a card writes the home folder as. */
export const HOME_PLACEHOLDER = "<home>";

/** The board's folder of copies: `attachments/<card id>/<name>` in the board folder. */
export const ATTACHMENTS_FOLDER = "attachments";

/**
 * The limits of a copy into the board, in one place: a copy goes into git with the board.
 *
 * - `warnBytes` (5 MB): from this size the writer is told the size and must confirm the copy;
 * - `maxBytes` (25 MB): above it a copy is refused, and the file is linked instead;
 * - `textCheckBytes` (2 MB): a text file's content passes the guard before it is copied; a text file
 *   above this size is not copied (the guard is not run on that much text), and is linked instead.
 *
 * A binary file (an image, a PDF, an office document, an archive) is copied without a look at its
 * content; its name passes the guard as every path does.
 */
export const COPY_LIMITS = Object.freeze({ warnBytes: 5 * 1024 * 1024, maxBytes: 25 * 1024 * 1024, textCheckBytes: 2 * 1024 * 1024 });

/** What an attachment is, for its icon and for what a host may do with it. */
export type AttachmentKind = "document" | "image" | "code" | "folder" | "other";

/** Where an attachment is: the repository, another repository of the workspace, a project a host knows, the home folder, or a copy in the board. */
export type AttachmentPlace = "repository" | "workspace" | "project" | "home" | "board";

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tif", "tiff", "heic", "heif", "avif", "ico"]);
const DOCUMENT = new Set(["pdf", "md", "markdown", "txt", "rtf", "doc", "docx", "odt", "pages", "rst", "adoc", "tex", "csv", "tsv", "xls", "xlsx", "ods", "numbers", "ppt", "pptx", "odp", "key", "epub"]);
const CODE = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "yaml", "yml", "toml", "ini", "xml", "html", "htm", "css", "scss", "less", "sql",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "csproj", "sln", "fs", "php", "lua", "r", "scala", "dart",
  "vue", "svelte", "graphql", "proto", "gradle", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "dockerfile", "makefile", "lock", "env", "cshtml", "razor"
]);
const CODE_NAMES = new Set(["dockerfile", "makefile", "license", "readme", ".gitignore", ".editorconfig"]);

/** An attachment's kind by its name: a document, an image, code, a folder (when it is one), or other. */
export function attachmentKind(name: string, folder = false): AttachmentKind {
  if (folder) return "folder";
  const base = path.posix.basename(name.replace(/\\/g, "/")).toLowerCase();
  if (base.endsWith("/") || base === "") return "folder";
  const dot = base.lastIndexOf(".");
  const extension = dot > 0 ? base.slice(dot + 1) : "";
  if (IMAGE.has(extension)) return "image";
  if (DOCUMENT.has(extension)) return "document";
  if (CODE.has(extension) || CODE_NAMES.has(base)) return "code";
  return "other";
}

/** Whether a text is a path of this computer: absolute (`/x`, `C:\x`, `\\server\x`), or `~/…` naming something in the home folder. */
export function isMachinePath(text: string, home?: string): boolean {
  const given = text.trim();
  if (given === "") return false;
  if (given.startsWith("/") || given.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(given)) return true;
  if (home !== undefined && /^~[\\/]/.test(given)) return expandHomeRelative(given, home) !== given;
  return false;
}

function realOf(file: string): string | undefined {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return undefined;
  }
}

/** The path of `candidate` inside `folder`, with `/` between its parts, or undefined when it is not inside it ("" for the folder itself). */
function within(folder: string, candidate: string): string | undefined {
  const relative = path.relative(folder, candidate);
  if (relative === "") return "";
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join("/");
}

/** A folder and its real path on this computer (they differ through a link: macOS's /var is /private/var). */
function spellings(folder: string): string[] {
  const resolved = path.resolve(folder);
  const real = realOf(resolved);
  return real && real !== resolved ? [resolved, real] : [resolved];
}

function inside(folder: string, candidates: string[]): string | undefined {
  for (const base of spellings(folder)) {
    for (const candidate of candidates) {
      const found = within(base, candidate);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * How a card writes a file of this computer (an absolute path, or `~/…`): its path in the
 * repository, `<repository>:<path>` in the workspace, `<project>:<path>` in a project the host
 * knows, `<home>/<path>` under the home folder, in that order; undefined when it is in none of them.
 */
export function attachmentForm(places: AttachmentPlaces, given: string): { path: string; place: AttachmentPlace; project?: string } | undefined {
  const expanded = expandHomeRelative(given.trim(), places.home);
  // A path this computer cannot read as its own (a Windows path on macOS) is in none of its folders.
  if (!isMachinePath(expanded) || !path.isAbsolute(expanded)) return undefined;
  const resolved = path.resolve(expanded);
  const real = realOf(resolved);
  const candidates = real && real !== resolved ? [resolved, real] : [resolved];
  const inRoot = inside(places.root, candidates);
  if (inRoot !== undefined) return { path: inRoot === "" ? "." : inRoot, place: "repository" };
  const inWorkspace = inside(places.workspace, candidates);
  if (inWorkspace !== undefined && inWorkspace !== "") {
    const [name, ...rest] = inWorkspace.split("/");
    // A file at the top of the workspace folder is in no repository: it is not cited as one.
    if (rest.length > 0 || probeDisk(resolved) === "folder") return { path: `${name}:${rest.length > 0 ? rest.join("/") : "."}`, place: "workspace", project: name! };
  }
  for (const project of places.projects ?? []) {
    const inProject = inside(project.folder, candidates);
    if (inProject !== undefined) return { path: `${project.name}:${inProject === "" ? "." : inProject}`, place: "project", project: project.name };
  }
  const inHome = inside(places.home, candidates);
  if (inHome !== undefined && inHome !== "") return { path: `${HOME_PLACEHOLDER}/${inHome}`, place: "home" };
  return undefined;
}

/** Where an attachment's path is on this computer, whether or not something is there. */
export interface ResolvedAttachment {
  /** The file's path on this computer. */
  absolute: string;
  place: AttachmentPlace;
  /** The repository or project it is in (the repository's folder name for the board's own). */
  project?: string;
  /** Its path inside the repository, the project or the home folder, with `/` between its parts. */
  inside: string;
  /** What is there: a file, a folder, or nothing. */
  found: "file" | "folder" | undefined;
}

type Probe = (candidate: string) => "file" | "folder" | undefined;

const probeDisk: Probe = (candidate) => {
  try {
    const stat = fs.statSync(candidate);
    return stat.isFile() ? "file" : stat.isDirectory() ? "folder" : undefined;
  } catch {
    return undefined;
  }
};

const PREFIXED = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.+)$/;

function climbs(text: string): boolean {
  return text.split(/[\\/]/).includes("..");
}

/**
 * Where an attachment's path, as a card keeps it, is on this computer: `<home>/…` under the home
 * folder; `<repository>:<path>` in that folder of the workspace, else in the project of that name
 * the host knows; a plain path in the repository (or, `repository/path`, in the workspace). The
 * first place where something is wins; with nothing anywhere, the first place it would be.
 * Undefined for a path that climbs out (`..`), or that is a path of this computer itself.
 */
export function resolveAttachment(places: AttachmentPlaces, stored: string, probe: Probe = probeDisk): ResolvedAttachment | undefined {
  const text = stored.trim();
  if (text === "" || climbs(text) || text.includes("://")) return undefined;
  const at = (absolute: string, place: AttachmentPlace, insidePath: string, project?: string): ResolvedAttachment => ({
    absolute,
    place,
    ...(project !== undefined ? { project } : {}),
    inside: insidePath,
    found: probe(absolute)
  });
  const home = /^<home>[\\/](.+)$/.exec(text);
  if (home) {
    const rest = home[1]!.replace(/\\/g, "/");
    return at(path.join(places.home, ...rest.split("/")), "home", rest);
  }
  if (isMachinePath(text)) return undefined;
  const prefixed = PREFIXED.exec(text);
  if (prefixed && prefixed[1]!.length > 1) {
    const name = prefixed[1]!;
    const rest = prefixed[2]!.replace(/\\/g, "/");
    const parts = rest === "." ? [] : rest.split("/");
    const options: ResolvedAttachment[] = [at(path.join(places.workspace, name, ...parts), "workspace", rest, name)];
    for (const project of places.projects ?? []) if (project.name === name) options.push(at(path.join(project.folder, ...parts), "project", rest, name));
    return options.find((option) => option.found !== undefined) ?? options[0]!;
  }
  const plain = text.replace(/\\/g, "/");
  // The repository's own name: the project a host knows at its folder, else its folder's name.
  const own = (places.projects ?? []).find((project) => path.resolve(project.folder) === path.resolve(places.root))?.name ?? path.basename(path.resolve(places.root));
  const inRepository = path.join(places.root, ...plain.split("/"));
  // A file in the board's own folder of copies: a copy the board made.
  const copies = places.board !== undefined ? within(path.join(path.resolve(places.board), ATTACHMENTS_FOLDER), path.resolve(inRepository)) : undefined;
  if (copies !== undefined && copies !== "") return at(inRepository, "board", copies);
  const options: ResolvedAttachment[] = [at(inRepository, "repository", plain, own)];
  if (plain.includes("/")) {
    const [name, ...rest] = plain.split("/");
    options.push(at(path.join(places.workspace, name!, ...rest), "workspace", rest.join("/"), name));
  }
  return options.find((option) => option.found !== undefined) ?? options[0]!;
}

/** An attachment as a reader shows it: its name, its kind, where it is, and whether it is on this computer. */
export interface AttachmentView {
  /** `path:lines`, as the card says it. */
  label: string;
  /** The file's name (the last part of its path). */
  name: string;
  kind: AttachmentKind;
  place?: AttachmentPlace;
  /** The repository or project it is in. */
  project?: string;
  /** The folder it is in, inside the repository, the project or the home folder ("" at the top). */
  folder: string;
  /** Where it is on this computer, when something is there. */
  absolute?: string;
  exists: boolean;
}

/** How a reader shows an attachment (`pinboard show`, the page's tiles): see AttachmentView. */
export function viewAttachment(places: AttachmentPlaces, attachment: { path: string; lines?: string }, probe: Probe = probeDisk): AttachmentView {
  const label = `${attachment.path}${attachment.lines ? `:${attachment.lines}` : ""}`;
  const resolved = resolveAttachment(places, attachment.path, probe);
  const shown = (resolved?.inside ?? attachment.path).replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = shown === "." || shown === "" ? [] : shown.split("/");
  const name = parts[parts.length - 1] ?? resolved?.project ?? attachment.path;
  const copy = resolved?.place === "board";
  return {
    label,
    name,
    kind: attachmentKind(name, resolved?.found === "folder" || /[\\/]$/.test(attachment.path)),
    ...(resolved ? { place: resolved.place } : {}),
    ...(resolved?.project !== undefined && resolved.place !== "home" && !copy ? { project: resolved.project } : {}),
    // A copy is "in the board": the card's folder of copies is no folder the person looks for.
    folder: copy ? "" : parts.slice(0, -1).join("/"),
    ...(resolved?.found ? { absolute: resolved.absolute } : {}),
    exists: resolved?.found !== undefined
  };
}

/** Where a reader says an attachment is, in words: `my-app · docs/`, `home folder · Documents/`, `in the board`. */
export function attachmentWhere(view: AttachmentView): string {
  if (view.place === "board") return "in the board";
  const head = view.place === "home" ? "home folder" : (view.project ?? "");
  return [head, view.folder === "" ? "" : `${view.folder}/`].filter((part) => part !== "").join(" · ");
}

// ---------------------------------------------------------------------------------------------
// Copies into the board

/** The folder of a card's copies: `<board>/attachments/<id>`, the id zero-padded as the card's file is (`0012`). */
export function copiesFolderOf(boardDir: string, id: string | number): string {
  const head = typeof id === "number" || /^\d+$/.test(String(id)) ? String(id).padStart(4, "0") : String(id);
  return path.join(path.resolve(boardDir), ATTACHMENTS_FOLDER, head);
}

/** Whether an attachment's path, as a card keeps it, names a copy in the board (its place in the board's folder of copies). */
export function isCopyPath(places: Pick<AttachmentPlaces, "root"> & { board: string }, stored: string): boolean {
  const text = stored.trim().replace(/\\/g, "/");
  if (text === "" || isMachinePath(text) || climbs(text) || PREFIXED.test(text) || text.startsWith(`${HOME_PLACEHOLDER}/`)) return false;
  const found = within(path.join(path.resolve(places.board), ATTACHMENTS_FOLDER), path.resolve(places.root, ...text.split("/")));
  return found !== undefined && found !== "";
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A file's name as the board keeps a copy of it: the file's own name, with only what a file system or
 * git handles badly replaced by `-` (a slash or backslash, `: * ? " < > |`, a control character, a
 * leading or trailing space or dot), a name Windows keeps for itself given a `_` in front, and a name
 * longer than 120 characters shortened before its extension. Nothing left: `file`.
 */
export function copyName(name: string): string {
  let cleaned = name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "-")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .replace(/-{2,}/g, "-");
  if (cleaned === "" || cleaned === "-") cleaned = "file";
  const dot = cleaned.lastIndexOf(".");
  const base = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  const extension = dot > 0 ? cleaned.slice(dot) : "";
  const fixed = RESERVED.test(base) ? `_${base}` : base;
  const room = Math.max(1, 120 - extension.length);
  return `${fixed.slice(0, room)}${extension.slice(0, 20)}`;
}

/** A name free in the card's folder of copies: the name, else `name-2.ext`, `name-3.ext` …; `taken` holds names given in the same write (compared without case, as macOS and Windows do). */
export function freeCopyName(folder: string, name: string, taken: ReadonlySet<string> = new Set()): string {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const free = (candidate: string): boolean => !taken.has(candidate.toLowerCase()) && !fs.existsSync(path.join(folder, candidate));
  if (free(name)) return name;
  for (let number = 2; ; number += 1) {
    const candidate = `${base}-${number}${extension}`;
    if (free(candidate)) return candidate;
  }
}

/** Sizes as a person reads them: `840 KB`, `7.2 MB`. */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

const BINARY = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "ico", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp",
  "pages", "numbers", "key", "epub", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "mp3", "mp4", "mov", "m4a", "wav", "ogg", "webm", "avi", "woff", "woff2", "ttf", "otf", "sqlite", "db"
]);

/** Whether a file's bytes are a binary file's, whose content the guard does not read: a known binary kind by its name, or a NUL in its first 8,000 bytes. */
export function isBinaryContent(name: string, bytes: Uint8Array): boolean {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && BINARY.has(name.slice(dot + 1).toLowerCase())) return true;
  const end = Math.min(bytes.length, 8000);
  for (let index = 0; index < end; index += 1) if (bytes[index] === 0) return true;
  return false;
}

/**
 * A file to copy into the board: from a file of this computer (`path`: absolute, `~/…`, or a link as
 * a card keeps it), or from the bytes a page uploaded with the file's `name`. `large`: the writer
 * confirmed a copy from COPY_LIMITS.warnBytes.
 */
export type AttachmentCopy = ({ path: string } | { name: string; bytes: Uint8Array }) & { lines?: string; large?: boolean };

/** A source file read for a copy: its bytes, its name and its size; or why it cannot be copied. */
export type CopySourceRead = { bytes: Buffer; name: string; size: number } | { problem: "missing" | "link" | "folder" | "not-a-file" | "too-large"; size?: number };

/**
 * Reads a file of this computer for a copy, never following a link: a link (a symlink) is refused, and
 * so is anything that is not a regular file (a folder); a file above COPY_LIMITS.maxBytes is not read.
 */
export function readCopySource(absolute: string): CopySourceRead {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return { problem: "missing" };
  }
  if (stat.isSymbolicLink()) return { problem: "link" };
  if (stat.isDirectory()) return { problem: "folder" };
  if (!stat.isFile()) return { problem: "not-a-file" };
  if (stat.size > COPY_LIMITS.maxBytes) return { problem: "too-large", size: stat.size };
  let handle: number | undefined;
  try {
    // O_NOFOLLOW where the system has it: a link put in the file's place since the look above is not followed either.
    handle = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(handle);
    if (!opened.isFile()) return { problem: "not-a-file" };
    if (opened.size > COPY_LIMITS.maxBytes) return { problem: "too-large", size: opened.size };
    const bytes = fs.readFileSync(handle);
    return { bytes, name: path.basename(absolute), size: bytes.length };
  } catch {
    return { problem: "missing" };
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}
