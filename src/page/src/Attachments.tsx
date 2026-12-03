import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type FormEvent, type ReactNode, type RefObject } from "react";
import type { AttachmentCheck, AttachmentLine, AttachmentRef, CardChangesInput, HostAnswer, PinboardHost, WritePayload } from "../../server/contract.js";
import { api, Refused, wordsOf } from "./api.js";
import { useDraft } from "./Editors.js";
import { ClipIcon, CloseIcon, CodeIcon, DocumentIcon, FileIcon, FolderIcon, ImageIcon, RevealIcon } from "./icons.js";
import { classes } from "./model.js";

/**
 * A card's attachments on the page: the tiles, the ways to attach (a typed path, the host's file
 * dialog, a drop, a paste), and the choice between a link and a copy in the board.
 *
 * A link points at a file where it is (in a project of the workspace, or under the home folder as
 * `<home>/…`); a copy is a file the board copies into its own folder (`attachments/<id>/`), which git
 * carries with the board. A file in a project of the workspace is linked with no question; a file
 * from anywhere else asks Link or Copy (the last answer is the next default; Link the first time).
 *
 * A web page cannot learn a dropped or chosen file's path. The host may tell it, through its bridge
 * (`window.pinboardHost`, contract.ts's PinboardHost: a desktop app); without the bridge (the page
 * in a browser) a dropped, pasted or chosen file has its bytes only, so it can be copied (an upload
 * to the board's own process) but not linked, and a path pasted as text still works through the
 * process's check.
 */

/** The host's bridge as the page reads it: only the functions it really gives. */
export type Host = Partial<PinboardHost>;

/** The bridge on `window.pinboardHost`, when a host gives one with at least one of its functions. */
export function hostOf(scope: unknown = typeof window === "undefined" ? undefined : window): Host | undefined {
  const value = (scope as { pinboardHost?: unknown } | undefined)?.pinboardHost;
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as Record<string, unknown>;
  return ["pickFiles", "pathOfFile", "openFile", "showInFolder"].some((name) => typeof entry[name] === "function") ? (value as Host) : undefined;
}

/** A path of this machine as a person pastes it: absolute (`/…`, `C:\…`, `\\server\…`) or from the home folder (`~/…`), one line. */
export function looksLikeMachinePath(text: string): boolean {
  return /^(\/|~[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(text) && !/[\r\n]/.test(text);
}

/** The paths of a pasted text when every line is one (file:// addresses read as their paths); undefined otherwise. */
export function pathsOfText(text: string, uris = ""): string[] | undefined {
  const fromUris = uris
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .flatMap((line) => {
      try {
        const url = new URL(line);
        if (url.protocol !== "file:" || (url.host !== "" && url.host !== "localhost")) return [];
        const decoded = decodeURIComponent(url.pathname);
        return [/^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded];
      } catch {
        return [];
      }
    });
  if (fromUris.length > 0) return fromUris;
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length > 0 && lines.every(looksLikeMachinePath) ? lines : undefined;
}

/** Sizes as a person reads them (the core's sizeWords). */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** Where the page remembers the last choice between a link and a copy. */
const CHOICE_KEY = "pinboard.attach.choice";

function rememberedChoice(): "link" | "copy" {
  try {
    return window.localStorage.getItem(CHOICE_KEY) === "copy" ? "copy" : "link";
  } catch {
    return "link";
  }
}

function remember(choice: "link" | "copy"): void {
  try {
    window.localStorage.setItem(CHOICE_KEY, choice);
  } catch {
    // The page works without it: Link is the default then.
  }
}

/** The words for a drop or a paste of files the page cannot read the path of, when the board's process cannot take a copy either. */
export const NEEDS_APP = "Attaching a dropped or pasted file by its place needs Pinboard's desktop app: a browser does not tell the page where the file is.";

function KindIcon({ kind, size = 16 }: { kind: AttachmentLine["kind"]; size?: number }) {
  switch (kind) {
    case "document":
      return <DocumentIcon size={size} />;
    case "image":
      return <ImageIcon size={size} />;
    case "code":
      return <CodeIcon size={size} />;
    case "folder":
      return <FolderIcon size={size} />;
    default:
      return <FileIcon size={size} />;
  }
}

/** What a panel's attachments may do: write the card, and say what happened. */
export interface AttachActions {
  /** A write of the card's attachments (a link, a copy, an upload, a removal): applied to the page, or its refusal. */
  write: (id: string, work: () => Promise<WritePayload>) => Promise<Refused | null>;
  say: (words: string) => void;
  tell: (words: string) => void;
}

/** One file to attach: a path of this machine the board's process checked, or a File the page holds (its bytes, no path). */
export type AttachItem =
  /** `replaces`: a link of the card the copy takes the place of (Copy into the board, on its tile). */
  | { kind: "path"; check: AttachmentCheck; replaces?: { path: string; lines?: string } }
  | { kind: "file"; file: File };

/** What waits on the person: the choice between a link and a copy, the confirmation of a large copy, a refused copy with Link offered. */
type Pending =
  | { kind: "choose"; items: AttachItem[] }
  | { kind: "large"; items: AttachItem[]; large: Array<{ name: string; size: number }> }
  | { kind: "refused"; words: string; linkable: AttachItem[] };

function nameOf(item: AttachItem): string {
  return item.kind === "file" ? item.file.name : (item.check.name ?? item.check.given);
}

function sizeOf(item: AttachItem): number | undefined {
  return item.kind === "file" ? item.file.size : item.check.size;
}

/** Whether a link can be made: a path the process can cite (in a project, or under the home folder). */
function linkable(item: AttachItem): boolean {
  // A link being replaced by its copy is linked already: "Link instead" is no way out for it.
  return item.kind === "path" && item.replaces === undefined && item.check.path !== undefined && item.check.linkRefused === undefined;
}

/** A file in a project of the workspace: linked with no question. */
function inProject(item: AttachItem): boolean {
  return item.kind === "path" && linkable(item) && (item.check.place === "repository" || item.check.place === "workspace" || item.check.place === "project");
}

export interface UseAttachments {
  /** Attaches paths of this machine (chosen, dropped, pasted, typed): checked first, then linked or offered the choice; false when a path was refused (said in the message bar). */
  attachPaths: (paths: string[]) => Promise<boolean>;
  /** Attaches files the page holds without their paths (the page in a browser): a copy is the one way. */
  attachFiles: (files: File[]) => void;
  /** Copies a card's link into the board, replacing the link in one write. */
  copyLink: (attachment: AttachmentLine) => Promise<void>;
  pending: Pending | null;
  dismiss: () => void;
  /** Answers the choice: link or copy. */
  choose: (how: "link" | "copy") => Promise<void>;
  /** Confirms a large copy. */
  confirmLarge: () => Promise<void>;
  /** Links instead (after a refused or a large copy). */
  linkInstead: () => Promise<void>;
  dragging: boolean;
  dropHandlers: {
    onDragEnter: (event: DragEvent) => void;
    onDragOver: (event: DragEvent) => void;
    onDragLeave: (event: DragEvent) => void;
    onDrop: (event: DragEvent) => void;
  };
  hint: PasteHintState | null;
  attachHint: () => Promise<void>;
  dismissHint: () => void;
}

export interface PasteHintState {
  field: HTMLTextAreaElement | HTMLInputElement;
  /** The text pasted, as it went into the field. */
  pasted: string;
  /** Where it went in. */
  start: number;
  check: AttachmentCheck;
}

const hasFiles = (event: { dataTransfer: DataTransfer | null }): boolean => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/**
 * The panel's attaching: the link or copy flow, the drop target, the paste outside a text field
 * (files, or one path a line), and the "Attach this file instead" hint for a path pasted into a text
 * field. `top`: only the panel on top listens.
 */
export function useAttachments(options: { id: string; top: boolean; host: Host | undefined; actions: AttachActions; panel: RefObject<HTMLElement | null> }): UseAttachments {
  const latest = useRef(options);
  latest.current = options;
  const [pending, setPending] = useState<Pending | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hint, setHint] = useState<PasteHintState | null>(null);
  const depth = useRef(0);
  const copyLimits = useRef({ warnBytes: 5 * 1024 * 1024, maxBytes: 25 * 1024 * 1024 });

  // An attachment added, copied or removed overwrites nothing anyone else wrote: each write goes without the card's
  // `updated`, so that it is never refused because something else on the card changed meanwhile.
  const link = useCallback(async (items: AttachItem[]): Promise<Refused | null> => {
    const { id, actions } = latest.current;
    const changes: CardChangesInput = {
      addAttachments: items.flatMap((item) => (item.kind === "path" && item.check.path ? [{ path: item.check.path, ...(item.check.lines ? { lines: item.check.lines } : {}) }] : []))
    };
    if (changes.addAttachments!.length === 0) return null;
    return actions.write(id, () => api.update(id, undefined, changes));
  }, []);

  /** Makes the copies; a refusal of the guard offers Link instead, a size that asks for it the confirmation. */
  const copy = useCallback(async (items: AttachItem[], large: boolean): Promise<void> => {
    const { id, actions } = latest.current;
    // The core's COPY_LIMITS, as the process's check gives them: the page asks before it sends a large file (the process holds the limits too).
    const limits = { warn: copyLimits.current.warnBytes, max: copyLimits.current.maxBytes };
    const tooLarge = items.filter((item) => (sizeOf(item) ?? 0) > limits.max);
    for (const item of tooLarge) actions.say(`${nameOf(item)} is ${sizeText(sizeOf(item) ?? 0)}, and a copy into the board is at most 25 MB (it goes into git with the board). Link to it instead.`);
    const rest = items.filter((item) => !tooLarge.includes(item));
    const heavy = rest.filter((item) => (sizeOf(item) ?? 0) >= limits.warn);
    if (!large && heavy.length > 0) {
      setPending({ kind: "large", items: rest, large: heavy.map((item) => ({ name: nameOf(item), size: sizeOf(item) ?? 0 })) });
      return;
    }
    setPending(null);
    for (const item of rest) {
      const refused =
        item.kind === "file"
          ? await actions.write(id, () => api.upload(id, item.file, item.file.name, large ? { large: true } : {}))
          : await actions.write(id, () =>
              api.update(id, undefined, {
                ...(item.replaces ? { removeAttachments: [item.replaces] } : {}),
                copyAttachments: [{ path: item.check.given, ...(item.check.lines ? { lines: item.check.lines } : {}), ...(large ? { large: true } : {}) }]
              })
            );
      if (!refused) continue;
      if (refused.code === "attachment" && refused.copy.confirm) {
        setPending({ kind: "large", items: [item], large: [{ name: nameOf(item), size: refused.copy.size ?? 0 }] });
        return;
      }
      if (["secret", "machine-path", "private-name"].includes(refused.code)) {
        setPending({ kind: "refused", words: refused.message, linkable: linkable(item) ? [item] : [] });
        return;
      }
      actions.say(refused.message);
    }
  }, []);

  const attachPaths = useCallback(
    async (paths: string[]): Promise<boolean> => {
      const { actions } = latest.current;
      if (paths.length === 0) return true;
      let checked: AttachmentCheck[];
      try {
        const payload = await api.checkAttachments(paths);
        checked = payload.results;
        copyLimits.current = payload.copyLimits;
      } catch (error) {
        actions.say(wordsOf(error));
        return false;
      }
      const words: string[] = [];
      const items: AttachItem[] = [];
      for (const check of checked) {
        if (check.refused) words.push(check.refused);
        else if (!check.exists) words.push(`There is no file at ${check.name ?? check.given}.`);
        else if (check.linkRefused && !check.copyable) words.push(`${check.name ?? check.given} cannot be linked (it is not in a project of the workspace or under the home folder) and is not a file the board can copy.`);
        else items.push({ kind: "path", check });
      }
      if (words.length > 0) actions.say(words.join(" "));
      const now = items.filter(inProject);
      const ask = items.filter((item) => !inProject(item));
      let refused: Refused | null = null;
      if (now.length > 0) {
        refused = await link(now);
        if (refused) actions.say(refused.message);
      }
      if (ask.length > 0) setPending({ kind: "choose", items: ask });
      return words.length === 0 && refused === null;
    },
    [link]
  );

  const attachFiles = useCallback((files: File[]): void => {
    if (files.length === 0) return;
    setPending({ kind: "choose", items: files.map((file) => ({ kind: "file", file })) });
  }, []);

  const copyLink = useCallback(
    async (attachment: AttachmentLine): Promise<void> => {
      // The link's own path is the source, and the copy takes the link's place in the same write.
      const item: AttachItem = {
        kind: "path",
        replaces: { path: attachment.path, ...(attachment.lines ? { lines: attachment.lines } : {}) },
        check: { given: attachment.path, path: attachment.path, ...(attachment.lines ? { lines: attachment.lines } : {}), name: attachment.name ?? attachment.label, exists: true, copyable: true }
      };
      await copy([item], false);
    },
    [copy]
  );

  const choose = useCallback(
    async (how: "link" | "copy"): Promise<void> => {
      const current = pending;
      if (!current || current.kind !== "choose") return;
      remember(how);
      if (how === "link") {
        setPending(null);
        const refused = await link(current.items.filter(linkable));
        if (refused) latest.current.actions.say(refused.message);
        return;
      }
      await copy(current.items, false);
    },
    [pending, link, copy]
  );

  const confirmLarge = useCallback(async (): Promise<void> => {
    if (pending?.kind !== "large") return;
    await copy(pending.items, true);
  }, [pending, copy]);

  const linkInstead = useCallback(async (): Promise<void> => {
    const items = pending?.kind === "large" ? pending.items.filter(linkable) : pending?.kind === "refused" ? pending.linkable : [];
    setPending(null);
    remember("link");
    const refused = await link(items);
    if (refused) latest.current.actions.say(refused.message);
  }, [pending, link]);

  // Dragging files over the card: a drop target over the panel; anything that is not a file is left alone.
  const dropHandlers = {
    onDragEnter: (event: DragEvent): void => {
      if (!latest.current.top || !hasFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: DragEvent): void => {
      if (!latest.current.top || !hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      received(Array.from(event.dataTransfer.files));
    }
  };

  /** Files dropped or pasted: by their paths when the host tells them, else as files the board can copy. */
  const received = (files: File[]): void => {
    if (files.length === 0) return;
    const { host } = latest.current;
    if (host?.pathOfFile) {
      const paths = files.map((file) => host.pathOfFile!(file) ?? "").filter((entry) => entry !== "");
      if (paths.length > 0) {
        void attachPaths(paths);
        return;
      }
    }
    attachFiles(files);
  };

  // A drop that misses the card does not take the window to the file.
  useEffect(() => {
    if (!options.top) return;
    const away = (event: globalThis.DragEvent): void => {
      if (hasFiles(event) && !options.panel.current?.contains(event.target as Node)) event.preventDefault();
    };
    window.addEventListener("dragover", away);
    window.addEventListener("drop", away);
    return () => {
      window.removeEventListener("dragover", away);
      window.removeEventListener("drop", away);
    };
  }, [options.top, options.panel]);

  // A paste with the card open: outside a text field, files or one path a line attach; inside one, a path offers the hint.
  useEffect(() => {
    if (!options.top) return;
    const onPaste = (event: ClipboardEvent): void => {
      const panel = latest.current.panel.current;
      const data = event.clipboardData;
      if (!panel || !data) return;
      const target = event.target instanceof Element ? event.target : null;
      const field = target?.closest("input, textarea, select, [contenteditable='true']");
      if (field) {
        if (!panel.contains(field) || !(field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type === "text"))) return;
        const pasted = data.getData("text/plain");
        const one = pasted.trim();
        if (!looksLikeMachinePath(one)) return;
        const start = field.selectionStart ?? field.value.length;
        void (async () => {
          try {
            const [check] = (await api.checkAttachments([one])).results;
            if (check && !check.refused && check.exists && check.copyable && check.path && !check.linkRefused) setHint({ field, pasted, start, check });
          } catch {
            // No hint: the paste stays the plain paste it was.
          }
        })();
        return;
      }
      if (target && !panel.contains(target) && target !== document.body && target !== document.documentElement) return;
      const files = Array.from(data.files ?? []);
      if (files.length > 0) {
        event.preventDefault();
        received(files);
        return;
      }
      const paths = pathsOfText(data.getData("text/plain"), data.getData("text/uri-list"));
      if (!paths) return;
      event.preventDefault();
      void attachPaths(paths);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.top, attachPaths]);

  const attachHint = useCallback(async (): Promise<void> => {
    if (!hint) return;
    const { field, pasted, start, check } = hint;
    setHint(null);
    // "Instead": the pasted text leaves the field, as the field's own edit (so the editor keeps its draft).
    const value = field.value;
    let at = value.indexOf(pasted, Math.max(0, start - 1));
    if (at === -1) at = value.indexOf(pasted.trim());
    const length = at === -1 ? 0 : value.startsWith(pasted, at) ? pasted.length : pasted.trim().length;
    if (at !== -1) {
      const next = value.slice(0, at) + value.slice(at + length);
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, next);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.focus();
      field.setSelectionRange(at, at);
    }
    await attachPaths([check.given]);
  }, [hint, attachPaths]);

  return {
    attachPaths,
    attachFiles,
    copyLink,
    pending,
    dismiss: () => setPending(null),
    choose,
    confirmLarge,
    linkInstead,
    dragging,
    dropHandlers,
    hint,
    attachHint,
    dismissHint: () => setHint(null)
  };
}

/** The drop target over the open card while files are dragged over it. */
export function DropTarget({ id, host }: { id: string; host: Host | undefined }) {
  return (
    <div className="attach-drop" data-testid="drop-target" aria-hidden="true">
      <div className="attach-drop-inner">
        <ClipIcon size={22} />
        <b>Drop to attach to #{id}</b>
        <span>{host?.pathOfFile ? "A file in a project is linked where it is; any other asks: a link, or a copy in the board." : "In a browser the page cannot see where a file is: it can copy it into the board."}</span>
      </div>
    </div>
  );
}

/** The question for files from outside the workspace's projects: a link, or a copy in the board; then a large copy's confirmation, or a refused copy. */
export function AttachDialog({ attaching }: { attaching: UseAttachments }) {
  const { pending } = attaching;
  const [how, setHow] = useState<"link" | "copy">(rememberedChoice);
  const box = useRef<HTMLDivElement>(null);
  // The dialog takes the focus (Tab reaches its choices and buttons, Esc closes it), without a ring on a choice.
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
  }, [pending?.kind]);
  if (!pending) return null;
  const close = (event: { key: string; preventDefault: () => void; stopPropagation: () => void }): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    attaching.dismiss();
  };
  if (pending.kind === "choose") {
    const canLink = pending.items.every(linkable);
    const chosen = canLink ? how : "copy";
    const names = pending.items.map(nameOf);
    const title = names.length === 1 ? `Attach ${names[0]}` : `Attach ${names.length} files`;
    return (
      <div className="attach-dialog" role="dialog" aria-modal="false" aria-label={title} data-testid="attach-choice" ref={box} tabIndex={-1} onKeyDown={close}>
        <div className="attach-dialog-title">
          <ClipIcon size={15} /> {title}
        </div>
        <fieldset className="attach-choices">
          <legend className="sr-only">Link to it, or copy it into the board</legend>
          <label className={classes("attach-choice", chosen === "link" && "on", !canLink && "off")} data-testid="choice-link">
            <input type="radio" name="attach-how" value="link" checked={chosen === "link"} disabled={!canLink} onChange={() => setHow("link")} />
            <span>
              <b>Link to it</b>
              <span className="attach-choice-line">
                {canLink
                  ? "Stays where it is; opens on this computer only."
                  : pending.items.some((item) => item.kind === "file")
                    ? "Needs the desktop app: a browser does not tell the page where the file is."
                    : "Not in a project of the workspace or under the home folder, so a card cannot link to it."}
              </span>
            </span>
          </label>
          <label className={classes("attach-choice", chosen === "copy" && "on")} data-testid="choice-copy">
            <input type="radio" name="attach-how" value="copy" checked={chosen === "copy"} onChange={() => setHow("copy")} />
            <span>
              <b>Copy it into the board</b>
              <span className="attach-choice-line">Travels with the project; everyone who has the project gets it.</span>
            </span>
          </label>
        </fieldset>
        <div className="attach-dialog-actions">
          <button type="button" className="secondary small" onClick={attaching.dismiss}>
            Cancel
          </button>
          <button type="button" className="primary small" onClick={() => void attaching.choose(chosen)} data-testid="attach-go">
            {chosen === "link" ? "Link" : "Copy"}
          </button>
        </div>
      </div>
    );
  }
  if (pending.kind === "large") {
    const canLink = pending.items.some(linkable);
    return (
      <div className="attach-dialog" role="alertdialog" aria-label="A large copy" data-testid="attach-large" ref={box} tabIndex={-1} onKeyDown={close}>
        <div className="attach-dialog-title">A large copy</div>
        <p className="attach-dialog-text">
          {pending.large.map((entry) => `${entry.name} is ${sizeText(entry.size)}`).join("; ")}. A copy goes into git with the board, and from 5 MB it makes the repository heavier for everyone who has it.
        </p>
        <div className="attach-dialog-actions">
          <button type="button" className="secondary small" onClick={attaching.dismiss}>
            Cancel
          </button>
          {canLink ? (
            <button type="button" className="secondary small" onClick={() => void attaching.linkInstead()}>
              Link instead
            </button>
          ) : null}
          <button type="button" className="primary small" onClick={() => void attaching.confirmLarge()} data-testid="attach-large-go">
            Copy anyway
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="attach-dialog attach-dialog-refused" role="alertdialog" aria-label="The copy was refused" data-testid="attach-refused" ref={box} tabIndex={-1} onKeyDown={close}>
      <div className="attach-dialog-title">Not copied</div>
      <p className="attach-dialog-text">{pending.words}</p>
      <div className="attach-dialog-actions">
        <button type="button" className={pending.linkable.length > 0 ? "secondary small" : "primary small"} onClick={attaching.dismiss}>
          {pending.linkable.length > 0 ? "Cancel" : "OK"}
        </button>
        {pending.linkable.length > 0 ? (
          <button type="button" className="primary small" onClick={() => void attaching.linkInstead()} data-testid="attach-link-instead">
            Link instead
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** The card's attachments, one tile each: its kind, its name, where it is, and what can be done with it. */
export function AttachmentTiles({
  cardId,
  attachments,
  host,
  onRemove,
  onCopy,
  say,
  tell
}: {
  cardId: string;
  attachments: AttachmentLine[];
  host: Host | undefined;
  onRemove: (attachment: AttachmentLine) => void;
  onCopy: (attachment: AttachmentLine) => void;
  say: (words: string) => void;
  tell: (words: string) => void;
}) {
  const refOf = (attachment: AttachmentLine): AttachmentRef => ({ card: cardId, attachment: attachment.label, ...(attachment.index !== undefined ? { index: attachment.index } : {}) });
  const answered = (answer: HostAnswer | undefined): void => {
    if (!answer) return;
    if (!answer.done) say(answer.words ?? "The desktop app did not open it.");
    else if (answer.words) tell(answer.words);
  };
  const ask = (run: () => Promise<HostAnswer>): void => {
    run().then(answered, (error: unknown) => say(wordsOf(error)));
  };
  if (attachments.length === 0) return <p className="empty-words">No attachments.</p>;
  return (
    <ul className="attachment-tiles" data-testid="attachment-tiles">
      {attachments.map((attachment) => {
        const name = attachment.name ?? attachment.label;
        const where = attachment.where ?? "";
        const isCopy = attachment.place === "board";
        let title: ReactNode;
        if (attachment.exists && host?.openFile) {
          title = (
            <button type="button" className="attachment-name" onClick={() => ask(() => host.openFile!(refOf(attachment)))} title={`Open ${attachment.label}`} data-testid="attachment-open">
              {name}
            </button>
          );
        } else if (attachment.exists && attachment.href) {
          title = (
            <a className="attachment-name" href={attachment.href} title="Open in the editor" data-testid="attachment-open">
              {name}
            </a>
          );
        } else title = <span className="attachment-name attachment-name-plain">{name}</span>;
        return (
          <li key={`${attachment.label}-${attachment.index ?? ""}`} className={classes("attachment-tile", !attachment.exists && "attachment-missing", isCopy && "attachment-copy")} data-testid="attachment" data-kind={attachment.kind ?? "other"} data-label={attachment.label} title={attachment.label}>
            <span className={classes("attachment-icon", `attachment-icon-${attachment.kind ?? "other"}`)}>
              <KindIcon kind={attachment.kind} />
            </span>
            <span className="attachment-text">
              {title}
              <span className="attachment-where" data-testid="attachment-where">
                {where}
                {attachment.lines ? <span className="attachment-lines">{where ? " · " : ""}lines {attachment.lines.replace("-", "–")}</span> : null}
                {attachment.exists ? null : <span className="attachment-gone">{where || attachment.lines ? " · " : ""}not here</span>}
              </span>
            </span>
            <span className="attachment-actions">
              {attachment.exists && !isCopy && attachment.kind !== "folder" ? (
                <button type="button" className="icon-button small" onClick={() => onCopy(attachment)} aria-label={`Copy ${name} into the board`} title="Copy into the board: it travels with the project" data-testid="attachment-copy">
                  <CopyIntoIcon />
                </button>
              ) : null}
              {attachment.exists && host?.showInFolder ? (
                <button type="button" className="icon-button small" onClick={() => ask(() => host.showInFolder!(refOf(attachment)))} aria-label={`Show ${name} in its folder`} title="Show in folder" data-testid="attachment-reveal">
                  <RevealIcon size={15} />
                </button>
              ) : null}
              <button type="button" className="icon-button small" onClick={() => onRemove(attachment)} aria-label={`Remove the attachment ${attachment.label}`} title={isCopy ? "Remove (the copy in the board goes too)" : "Remove the attachment (the file stays)"} data-testid="attachment-remove">
                <CloseIcon size={13} />
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** Copy into the board: two pages, one over the other (a copy). */
function CopyIntoIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.4" />
      <path d="M10.6 5.4V3.4c0-.6-.4-1-1-1H3.4c-.6 0-1 .4-1 1v6.2c0 .6.4 1 1 1h2" />
    </svg>
  );
}

/**
 * The ways to attach under the tiles: a typed path (as before), the host's file dialog when there is
 * one, and, in a browser, a file input whose files can be copied into the board.
 */
export function AttachmentAdder({ host, onTyped, onPaths, onFiles }: { host: Host | undefined; onTyped: (path: string, lines?: string) => Promise<string | null>; onPaths: (paths: string[]) => Promise<boolean>; onFiles: (files: File[]) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useDraft(open, text.trim() !== "", "an attachment's path");
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const value = text.trim();
    if (value === "") return;
    // A path of this machine goes through the process's check (a project's form, or the choice of a link or a copy);
    // the typed path stays in the field until it is taken, so that a refusal does not lose it.
    if (looksLikeMachinePath(value)) {
      if (await onPaths([value])) {
        setText("");
        setOpen(false);
      }
      return;
    }
    const lined = /^(.*?):(\d+(?:-\d+)?)$/.exec(value);
    const refused = await onTyped(lined ? lined[1]! : value, lined ? lined[2] : undefined);
    setError(refused);
    if (!refused) {
      setText("");
      setOpen(false);
    }
  };
  const choose = async (): Promise<void> => {
    const paths = await host!.pickFiles!();
    if (paths.length > 0) await onPaths(paths);
  };
  return (
    <div className="attachment-adder" data-testid="attachment-adder">
      {open ? (
        <form
          className="adder"
          onSubmit={submit}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            }
          }}
        >
          <input className="field-input" value={text} onChange={(event) => setText(event.target.value)} placeholder="docs/plan.md:40-60 or a full path" title="A path in the repository (docs/plan.md:40-60), repository:path, or a file's full path" autoFocus aria-label="The file to attach" data-testid="attach-path" />
          <button type="submit" className="secondary small">
            Attach
          </button>
          {error ? (
            <p className="refusal" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      ) : (
        <div className="attachment-ways">
          {host?.pickFiles ? (
            <button type="button" className="secondary small" onClick={() => void choose()} data-testid="attach-choose">
              <ClipIcon size={13} /> Choose files…
            </button>
          ) : (
            <>
              <button type="button" className="secondary small" onClick={() => input.current?.click()} data-testid="attach-upload" title="Copy a file into the board: it travels with the project">
                <ClipIcon size={13} /> Copy a file in…
              </button>
              <input
                ref={input}
                type="file"
                multiple
                hidden
                data-testid="attach-upload-input"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  onFiles(files);
                }}
              />
            </>
          )}
          <button type="button" className="text-button add-line" onClick={() => setOpen(true)} data-testid="attach-type">
            Type a path
          </button>
        </div>
      )}
      <p className="attachment-help">{host?.pathOfFile ? "Or drop files on the card, or paste them." : "Or paste a file's full path on the card, one a line. Linking a dropped file needs the desktop app."}</p>
    </div>
  );
}

/** "Attach this file instead": beside a text field a path of a file was pasted into, never in the way. */
export function PasteHint({ attaching, scroller }: { attaching: UseAttachments; scroller: RefObject<HTMLDivElement | null> }) {
  const { hint } = attaching;
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!hint) return;
    const measure = (): void => {
      const box = scroller.current;
      if (!box || !hint.field.isConnected) {
        attaching.dismissHint();
        return;
      }
      if (!hint.field.value.includes(hint.pasted.trim())) {
        attaching.dismissHint();
        return;
      }
      const field = hint.field.getBoundingClientRect();
      const outer = box.getBoundingClientRect();
      setPlace({ top: field.bottom - outer.top + box.scrollTop + 6, left: Math.max(12, field.left - outer.left) });
    };
    measure();
    hint.field.addEventListener("input", measure);
    window.addEventListener("resize", measure);
    return () => {
      hint.field.removeEventListener("input", measure);
      window.removeEventListener("resize", measure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hint, scroller]);
  if (!hint || !place) return null;
  const keep = (event: { preventDefault: () => void }): void => event.preventDefault();
  return (
    <div className="paste-hint" role="status" style={{ top: place.top, left: place.left }} data-testid="paste-hint">
      <button type="button" className="paste-hint-attach" onMouseDown={keep} onClick={() => void attaching.attachHint()} data-testid="paste-hint-attach">
        <ClipIcon size={13} /> Attach {hint.check.name ?? "this file"} instead
      </button>
      <button type="button" className="chip-x" onMouseDown={keep} onClick={attaching.dismissHint} aria-label="Keep it as text" title="Keep it as text">
        <CloseIcon size={10} />
      </button>
    </div>
  );
}
