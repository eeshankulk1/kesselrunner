// A picture the owner attaches to a pick in the supervisor's picker, or pastes into a line they type to a task.
// Claude Code gives the hook only the words "(Image attached)" or "[Image #3]"; the picture itself sits in the
// supervisor's transcript, as image blocks beside the tool's result, or in the line's own entry (kept even when the
// hook stops the line), written around the time the hook runs. The words go to the worker as they would without
// one. A short process apart from that then waits for the entry, saves each picture where the task keeps what the
// owner opens, and sends the worker the saved paths, which it can read. Workers once searched Downloads for these.
// That process is given no words, so nothing that starts it can type anything as the owner's: a line of rollcall's,
// with paths it made itself, is all it sends. For a typed line it reads rollcall's own record of the words, only to
// tell that line's entry from an earlier one with the same paste number.
import { closeSync, fstatSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enqueue } from "./delivery.mjs";
import { spawnDetached } from "./proc.mjs";
import { P, BIN } from "./session.mjs";
import { sameWords } from "./asked.mjs";
import * as store from "./store.mjs";
import { pump, taskEnv } from "./supervisor.mjs";

export const PICTURE = "(Image attached)";
/** What the worker hears beside words whose picture follows. */
export const PICTURE_NEXT = `${P} Their picture comes next, as a saved path: wait for it, and do not search for it.`;
// How long before its prompt hook a typed line's entry can be stamped. Claude Code can give a later paste an
// earlier one's number, so an older entry is never taken.
const TYPED_MS = 2 * 60_000;
/**
 * Names the pictures pasted into `text`, a line typed at `at`, for picturesLater: Claude Code's paste numbers and
 * a time, never a word of the line. Null when it holds none.
 */
export function pastedRef(text, at = Date.now()) {
  const ids = [...text.matchAll(/\[Image #(\d+)\]/g)].map((m) => m[1]).slice(0, 8);
  return ids.length ? `paste_${at - TYPED_MS}_${ids.join("_")}` : null;
}
const PASTED = /^paste_(\d+)_(\d+(?:_\d+)*)$/;
// How far back from the end of the transcript its entry can start, pictures and all.
const TAIL = 64 * 1024 * 1024;
const waitMs = () => Number(process.env.ROLLCALL_PICTURE_WAIT_MS) || 20_000;
const EVERY_MS = 250;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
// The id names the saved pictures, so only a plain one will do.
const PLAIN_ID = /^[\w-]{1,100}$/;

/** Whether the pictures of hook payload `p` can be found. */
export const picturesFindable = (p) => !!p.transcript_path && PLAIN_ID.test(p.tool_use_id ?? "");

/** Starts the process that sends task `id` the pictures `ref` names in `transcript`: a tool call's id, or pastedRef's. */
export function picturesLater(h, id, transcript, ref) {
  spawnDetached(process.execPath, [BIN, "_pick-pictures", h, id, transcript, ref]);
}

/** The transcript's last stretch. */
function tail(file) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const n = Math.min(size, TAIL);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    return buf;
  } finally { closeSync(fd); }
}

/** The image blocks beside tool call `use`'s result, or null until that entry is written. */
function imagesOf(file, use) {
  const buf = tail(file);
  if (!buf.includes(use)) return null;
  for (const line of buf.toString("utf8").split("\n").reverse()) {
    if (!line.includes(use)) continue;
    let e = null;
    try { e = JSON.parse(line); } catch { continue; }
    const blocks = e?.message?.content;
    if (e?.type !== "user" || !Array.isArray(blocks) || !blocks.some((b) => b.type === "tool_result" && b.tool_use_id === use)) continue;
    return blocks.filter((b) => b.type === "image" && b.source?.data);
  }
  return null;
}

/**
 * The image blocks of paste numbers `ids` in the newest line since `since` that holds them all and the words
 * `said`, or null until its entry is written. A line typed while a turn ran is a queued_command attachment, not
 * a user entry.
 */
function pastedImages(file, since, ids, said) {
  const buf = tail(file);
  if (!buf.includes('"imagePasteIds"')) return null;
  for (const line of buf.toString("utf8").split("\n").reverse()) {
    if (!line.includes('"imagePasteIds"')) continue;
    let e = null;
    try { e = JSON.parse(line); } catch { continue; }
    const queued = e?.attachment?.type === "queued_command" ? e.attachment : null;
    const pasted = queued?.imagePasteIds ?? (e?.type === "user" ? e.imagePasteIds : null);
    const blocks = queued ? queued.prompt : e?.message?.content;
    if (!Array.isArray(pasted) || !Array.isArray(blocks) || !ids.every((n) => pasted.includes(n))) continue;
    if (!(Date.parse(e.timestamp ?? queued?.timestamp) >= since)) continue;
    if (!sameWords(said, blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n"))) continue;
    const images = blocks.filter((b) => b.type === "image");
    return ids.map((n) => images[pasted.indexOf(n)]).filter((b) => b?.source?.data);
  }
  return null;
}

/** Saves `images` beside the task's other files: their paths. */
function save(h, id, use, images) {
  const dir = store.filesDir(h, id);
  mkdirSync(dir, { recursive: true });
  return images.map((b, i) => {
    const path = join(dir, `picture-${use}-${i + 1}.${EXT[b.source.media_type] ?? "png"}`);
    writeFileSync(path, Buffer.from(b.source.data, "base64"));
    return path;
  });
}

/** `rollcall _pick-pictures <home> <task> <transcript> <tool use id | paste_...>`: the wait itself. rollcall's hook starts it; a worker never does. */
export async function pickPictures([h, id, transcript, use]) {
  if (taskEnv() || !store.HOME_NAME.test(h ?? "") || !/^t\d+$/.test(id ?? "") || !PLAIN_ID.test(use ?? "")) return 1;
  const t = store.readTask(h, id);
  if (!t) return 1;
  const typed = PASTED.exec(use);
  const ids = typed ? typed[2].split("_").map(Number) : [];
  // The line as rollcall recorded it on the task, before this process started.
  const said = typed ? t.words.findLast((w) => ids.every((n) => w.text.includes(`[Image #${n}]`)))?.text : null;
  const find = typed ? () => pastedImages(transcript, Number(typed[1]), ids, said) : () => imagesOf(transcript, use);
  const until = Date.now() + waitMs();
  let images = null;
  let looked = -1;
  while (!images && Date.now() < until) {
    // The transcript is read again only when it grew: a large one is not worth reading four times a second.
    try {
      const size = statSync(transcript).size;
      if (size !== looked) { looked = size; images = find(); }
    } catch {}
    if (!images) await new Promise((r) => setTimeout(r, EVERY_MS));
  }
  let paths = [];
  try { if (images?.length) paths = save(h, id, typed ? use : use.slice(-8), images); } catch {}
  const from = typed ? "line" : "answer";
  enqueue(t, "notice", paths.length
    ? `${P} The owner's picture${paths.length === 1 ? "" : "s"} from their last ${from}: ${paths.join(", ")}`
    : `${P} rollcall could not save the picture from the owner's last ${from}: ask them for it, and do not search for it.`);
  pump(t);
  return 0;
}
