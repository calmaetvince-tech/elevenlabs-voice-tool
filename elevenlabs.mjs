#!/usr/bin/env node
/* global AbortSignal, Buffer, URL, console, fetch, process */ // Node globals
// Narration and word-timed captions from a Markdown script, with ElevenLabs. Node 24 ESM, no packages.
// The script is example/SCRIPT.md unless VOICE_SCRIPT names another file.
//
//   node elevenlabs.mjs key                      is the key there? (prints only its last 4 characters)
//   node elevenlabs.mjs check                    account tier + characters used / limit        (free call)
//   node elevenlabs.mjs voices [--search text]   voice id, name, labels                         (free call)
//   node elevenlabs.mjs estimate [--offline] [--no-context]   characters per scene vs the remaining quota
//   node elevenlabs.mjs speak --scene S01|S01,S02|all --voice <id> [--model id] --yes   SPENDS CHARACTERS
//        [--no-context] [--accept-context-cost] [--allow-unknown-quota] [--overwrite] [--out dir]
//        [--stability n] [--similarity n] [--style n] [--speed n] [--seed n]
//   node elevenlabs.mjs words --scene S01|all [--out dir]   rebuild captions from a SAVED take (free, offline)
//   node elevenlabs.mjs design --description "…" --text "…" --out dir [--label x] [--model id] [--seed n] [--overwrite] [--allow-unknown-quota] --yes
//        Voice Design: three previews of a NEW voice (SPENDS the preview text's characters once); saves nothing to the account
//   node elevenlabs.mjs speak ... --mock <fixture.json> --out <scratch dir>   the whole pipeline offline, no key
//   node elevenlabs.mjs say --text "…" --label x --out <dir> --voice <id> [--model id] [--stability n] [--similarity n]
//        [--style n] [--speed n] [--seed n] [--overwrite] [--allow-unknown-quota] [--scope S01] --yes   ONE free-form line, SPENDS its characters
//        (--scope: also use the spoken forms that apply only to that scene)
//   node elevenlabs.mjs table                    the list of spoken forms (free, offline)
//
// API (read from the official docs on 2026-10-01, not from memory):
//   POST /v1/text-to-speech/{voice_id}/with-timestamps?output_format=mp3_44100_128   header xi-api-key
//        body { text, model_id (default eleven_multilingual_v2), voice_settings, previous_text, next_text, seed }
//        → { audio_base64, alignment {characters, character_start_times_seconds, character_end_times_seconds},
//            normalized_alignment }
//   GET  /v1/user/subscription   → tier, character_count, character_limit, next_character_count_reset_unix, status
//   GET  /v2/voices?page_size=100[&next_page_token=…][&search=…]   → voices[{voice_id,name,labels,category}], has_more
//
// THE KEY: read from the registry value HKCU\Environment ELEVENLABS_API_KEY (the one the setup steps below set) and from
// process.env.ELEVENLABS_API_KEY. When both exist and DIFFER, the registry's is used and both tails are printed (a terminal
// opened before a key change still holds the old one). It is never printed, logged, written to a file, passed on a
// command line, or put in an error: every byte this process writes to stdout/stderr goes through redact(), every file
// goes through writeSet() which refuses content containing it, and server error text is redacted. Header values are
// redacted before they are stored. The only trace allowed is "key: found (ends …XXXX)".
//
// MONEY:
//   · BEFORE spending, speak prints the characters it will send as a RANGE — the text alone, and the text plus the
//     previous_text/next_text context (the docs read do not say whether context is billed). It refuses unless the
//     UPPER bound fits the quota, or --no-context (no context sent: the bound is the text) or --accept-context-cost is
//     given. It refuses without --yes, refuses an unknown balance (no used/limit from the account) unless
//     --allow-unknown-quota, refuses to overwrite a paid take without --overwrite, and never retries on its own.
//   · A 200 answer IS PAID: its mp3 and its raw alignment (S0x.alignment.json, with the request) are written FIRST,
//     before anything is checked, so a later failure (captions that do not map back, a full disk) never throws away
//     paid audio. The captions (S0x.words.json) come after; if they fail, S0x.captions-failed.json says why, the run
//     stops, and it says "S0x WAS BILLED". `words` rebuilds the captions from the saved take later, for free.
//   · After every scene the account is re-read and the RECORDED change printed. If it is more than the text sent (plus
//     a small tolerance; plus the context when --accept-context-cost), the run STOPS before the next scene. A failed
//     read is never charged to one scene: the next reading is labelled as the scenes it covers, combined.
//   · A network failure says "nothing was spent" ONLY when the request provably never left this machine (the connection
//     was refused / the name did not resolve / TLS failed). A reset or a timeout after sending says it MAY have been
//     billed, and speak reads the account and prints the recorded change.
//
// Test-only: ELEVENLABS_API_BASE may point the tool at a LOCAL mock server (http://127.0.0.1:port); any other host is
// refused. Redirects are never followed (a 3xx is an error), so the key can never be sent anywhere but
// api.elevenlabs.io or this machine.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { episodeScenes, mergeAlignment, SPOKEN_TABLE, spokenScene } from "./script-text.mjs";

const KEY_NAME = "ELEVENLABS_API_KEY";
const API = "https://api.elevenlabs.io";
const DEFAULT_MODEL = "eleven_multilingual_v2";
const OUTPUT_FORMAT = "mp3_44100_128";
const VOICE_SETTINGS = { stability: 0.5, similarity_boost: 0.75, style: 0, use_speaker_boost: true, speed: 1 }; // the docs' defaults
export const DEFAULT_OUT = path.resolve("takes"); // real, paid takes

// ================================ key safety ================================
const SECRETS = new Set();
const KEY_SHAPE = /\bsk_[A-Za-z0-9_]{8,}/g; // anything shaped like an ElevenLabs key, even one this process never loaded
export const redact = (text) => {
  let t = String(text);
  for (const s of SECRETS) if (s) t = t.split(s).join("[REDACTED]");
  return t.replace(KEY_SHAPE, "[REDACTED]");
};
// every write to the terminal, from any code path, is redacted
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, enc, cb) => {
    if (typeof chunk === "string") return write(redact(chunk), enc, cb);
    if (chunk instanceof Uint8Array) return write(Buffer.from(redact(Buffer.from(chunk).toString("utf8")), "utf8"), enc, cb);
    return write(chunk, enc, cb);
  };
}
const fail = (msg, code = 1) => {
  console.error(redact(msg));
  process.exit(code);
};
process.on("uncaughtException", (e) => fail(`error: ${e?.message ?? e}`));
process.on("unhandledRejection", (e) => fail(`error: ${e?.message ?? e}`));
// A paid request must not be cut off half way. Ctrl+C, a closing terminal or a closed output (`| head`) lets the scene
// that is being paid for finish and be saved, and stops before the next one. A second Ctrl+C quits at once.
// Windows does not always wait: it ends the process about 5 seconds after its window is closed, and at once when Ctrl+C
// is pressed while PowerShell redirects the output. Nothing here can stop that, so the README says it.
let paying = false;
let stopAsked = null;
const onSignal = (sig) => {
  if (!paying || stopAsked) process.exit(130);
  stopAsked = sig;
  console.error(`${sig}: saving what is being paid for, then stopping. Press again to quit now (it may be lost).`);
};
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => (stopAsked ??= "the output was closed"));
class ToolError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// ================================ files ================================
const toBuf = (data) => (typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
/**
 * Every file this tool writes goes through here. A SET of files is written all-or-nothing as far as the file system
 * allows: each goes to <name>.tmp, and only when all are written are they renamed into place. Content containing a
 * loaded secret is refused before anything is written. On failure the error lists exactly which final files exist.
 * With { paid: true } a file that could not take its name (the old one is open in a player, say) is kept as
 * <name>.recovered-<time>.<ext>, and one that could not be written at all (the folder is gone, the disk is full) goes to
 * the system's temporary folder. The error names every file kept: paid audio is never deleted.
 */
const recoveredName = (file) => {
  const { dir, name, ext } = path.parse(file);
  return path.join(dir, `${name}.recovered-${new Date().toISOString().replace(/[:.]/g, "-")}${ext}`);
};
const writeSet = (entries, { paid = false } = {}) => {
  const bufs = entries.map(([file, data]) => {
    const buf = toBuf(data);
    for (const s of SECRETS) if (s && buf.includes(Buffer.from(s, "utf8"))) throw new ToolError(`refused to write ${path.basename(file)}: it would contain the API key`);
    return [file, buf];
  });
  const tmps = [];
  try {
    for (const [file, buf] of bufs) {
      fs.writeFileSync(file + ".tmp", buf);
      tmps.push(file);
    }
    for (const file of tmps) fs.renameSync(file + ".tmp", file);
  } catch (e) {
    const kept = [];
    for (const file of tmps) {
      const tmp = file + ".tmp";
      if (!fs.existsSync(tmp)) continue; // this one already took its name
      try {
        if (!paid) fs.rmSync(tmp, { force: true });
        else {
          const safe = recoveredName(file);
          fs.renameSync(tmp, safe);
          kept.push(safe);
        }
      } catch {
        if (paid) kept.push(tmp); // still there under its temporary name
      }
    }
    if (paid) {
      for (const [file, buf] of bufs.filter(([f]) => !tmps.includes(f))) {
        const safe = path.join(os.tmpdir(), path.basename(recoveredName(file)));
        try {
          fs.writeFileSync(safe, buf);
          kept.push(safe);
        } catch {
          kept.push(`NOTHING for ${path.basename(file)} (${safe} could not be written either)`);
        }
      }
    }
    const names = entries.map(([f]) => path.basename(f));
    const onDisk = entries.map(([f]) => f).filter((f) => fs.existsSync(f)).map((f) => path.basename(f));
    throw new ToolError(`could not write ${names.join(" + ")} (${e?.code ?? e?.message ?? e}); on disk now: ${onDisk.length ? onDisk.join(", ") : "none of them"}${kept.length ? `. NEW files kept as: ${kept.join(", ")}` : ""}`);
  }
};

/** Makes the output folder and writes a test file in it, BEFORE anything is paid for. */
const prepareOut = (dir) => {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "");
    fs.rmSync(probe);
  } catch (e) {
    throw new ToolError(`cannot write to ${dir} (${e?.code ?? e}): nothing was sent. Choose another --out.`);
  }
};

/**
 * Holds these names in `dir` until this process ends, so that two runs at once cannot both pay for the same files.
 * A lock whose process is gone (a crash, a power cut) is taken over.
 */
const held = [];
process.on("exit", () => {
  for (const file of held) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // the next run sees that this process is gone
    }
  }
});
const create = (file) => {
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx" }); // fails if it exists: only one run can create it
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    throw new ToolError(`cannot create ${file} (${e?.code ?? e}): nothing was sent`);
  }
};
const lock = (dir, names) => {
  for (const name of names) {
    const file = path.join(dir, `.${name.toLowerCase()}.lock`);
    if (!create(file) && !takeOver(file)) throw new ToolError(`refusing: another run is recording ${name} in ${dir} (nothing was sent). If none is, delete ${file}`);
    held.push(file);
  }
};
/** Replaces the lock of a dead run. Only one run at a time may do it: another could remove the lock this one just made. */
const takeOver = (file) => {
  const turn = `${file}.takeover`;
  if (!ownerIsGone(file)) return false;
  if (!create(turn)) throw new ToolError(`refusing: another run is taking over ${file} (nothing was sent). If none is, delete ${turn}`);
  try {
    if (!ownerIsGone(file)) return false; // another run took it over before our turn
    fs.rmSync(file, { force: true });
    return create(file);
  } finally {
    fs.rmSync(turn, { force: true });
  }
};
const ownerIsGone = (file) => {
  try {
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (!Number.isInteger(pid) || pid < 1) return false; // being written right now, or not ours
    process.kill(pid, 0); // sends nothing: only asks if it exists
    return false;
  } catch (e) {
    return e?.code === "ESRCH";
  }
};

/** The real, long-form path of `p` (8.3 short names and junctions resolved), even if its last parts do not exist yet. */
const realOf = (p) => {
  const rest = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
};
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
const insideRealTakes = (dir) => {
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  return inside(norm(realOf(dir)), norm(realOf(DEFAULT_OUT)));
};

const envWithoutKey = () => {
  const env = { ...process.env };
  delete env[KEY_NAME];
  return env;
};

/** reg query stdout → the value of `name`, or null. Exported for tests (fed a synthetic stdout, never a real key). */
export const parseRegQuery = (stdout, name) => {
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+(REG_SZ|REG_EXPAND_SZ)\s+(.*?)\s*$/.exec(line);
    if (m && m[1].toLowerCase() === name.toLowerCase()) return m[3] || null;
  }
  return null;
};
const readRegistryKey = () => {
  if (process.platform !== "win32") return null;
  // the value NAME is on the command line; the value itself only ever comes back on this process's stdout pipe
  const r = spawnSync("reg", ["query", "HKCU\\Environment", "/v", KEY_NAME], { encoding: "utf8", windowsHide: true, env: envWithoutKey() });
  if (r.status !== 0 || !r.stdout) return null;
  return parseRegQuery(r.stdout, KEY_NAME);
};
const HOW_TO_SET = (process.platform === "win32" ? [
  `Set it once as a Windows USER environment variable named ${KEY_NAME} (never in a file, a chat or a command line):`,
  `  Win+R → rundll32 sysdm.cpl,EditEnvironmentVariables → Enter   (or Start → "Edit environment variables for your account")`,
  `  "User variables for <you>" → New… → Variable name: ${KEY_NAME} · Variable value: paste the key → OK → OK`,
  `  The key itself: https://elevenlabs.io/app/settings/api-keys (a key can be given a credit limit there).`,
  `No restart needed: this tool reads HKCU\\Environment directly, and prefers it over an older copy in this terminal.`,
] : [
  `Set it as an environment variable named ${KEY_NAME}, from your shell profile or secret manager (never in this folder).`,
  `  The key itself: https://elevenlabs.io/app/settings/api-keys (a key can be given a credit limit there).`,
]).join("\n");
/** → { key, from, note } or null. Both keys are registered for redaction the moment they are read. */
const loadKey = () => {
  const clean = (v) => (v && v.trim() ? v.trim() : null);
  const env = clean(process.env[KEY_NAME]);
  if (env) SECRETS.add(env);
  const reg = clean(readRegistryKey());
  if (reg) SECRETS.add(reg);
  if (env && reg && env !== reg) {
    return {
      key: reg,
      from: "registry HKCU\\Environment",
      note: `note: this terminal's environment holds a DIFFERENT key (ends …${env.slice(-4)}) than the registry (ends …${reg.slice(-4)}); using the registry's — the environment copy is probably from before a key change (open a new terminal to clear it)`,
    };
  }
  if (env && reg) return { key: reg, from: "registry HKCU\\Environment (the environment holds the same key)", note: null };
  if (reg) return { key: reg, from: "registry HKCU\\Environment", note: null };
  if (env) return { key: env, from: "environment", note: null };
  return null;
};
const requireKey = () => {
  const k = loadKey();
  if (!k) throw new ToolError(`key: NOT found (${KEY_NAME} is in neither HKCU\\Environment nor the environment).\n${HOW_TO_SET}`);
  return k;
};
const keyLine = (k) => `key: found in ${k.from} (ends …${k.key.slice(-4)})${k.note ? `\n${k.note}` : ""}`;

// ================================ HTTP ================================
let networkAllowed = true;
const apiBase = () => {
  const b = process.env.ELEVENLABS_API_BASE;
  if (!b) return API;
  const u = new URL(b);
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
    throw new ToolError(`ELEVENLABS_API_BASE may only point at a local test server (http://127.0.0.1:port); refusing ${u.origin}`);
  }
  return u.origin;
};
const errorText = (raw) => {
  try {
    const j = JSON.parse(raw);
    const d = j?.detail ?? j;
    if (typeof d === "string") return d;
    if (Array.isArray(d)) return d.map((x) => x?.msg ?? JSON.stringify(x)).join("; ");
    return d?.message ?? d?.status ?? JSON.stringify(d);
  } catch {
    return raw;
  }
};
// Errors that prove the request never left this machine: no connection was made (refused, no such host, no route, the
// connect itself timed out) or TLS failed before any byte of the request was sent. Everything else — a reset, a socket
// closed mid-answer, the 240 s timeout — happened AFTER the request was sent, and may have been billed.
const NEVER_SENT = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_FAIL|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|ERR_TLS_\w+|ERR_SSL_\w+|CERT_\w+|\w*_CERT\w*|UNABLE_TO_\w+|ERR_INVALID_URL)$/;
export const neverSent = (code) => NEVER_SENT.test(String(code));
const api = async (k, method, pathname, { query = {}, body, timeoutMs = 60_000, paid = false } = {}) => {
  if (!networkAllowed) throw new ToolError("network is disabled in --mock mode");
  if (paid) paying = true;
  const url = new URL(pathname, apiBase());
  for (const [q, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(q, String(v));
  let res;
  try {
    res = await fetch(url, {
      method,
      redirect: "manual", // never follow: the key would go with it
      headers: { "xi-api-key": k.key, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const why = e?.cause?.code ?? e?.cause?.errors?.[0]?.code ?? e?.cause?.name ?? e?.name ?? "error";
    const where = `${url.origin}${url.pathname}`;
    if (!paid) throw new ToolError(`network: could not reach ${where} (${why}). (A free read: nothing is spent by it.)`);
    if (neverSent(why)) throw new ToolError(`network: could not reach ${where} (${why}). The request never left this machine: nothing was spent by it.`);
    const err = new ToolError(`network: ${where} failed AFTER the request was sent (${why}). The request WAS sent and MAY HAVE BEEN BILLED. Run \`check\` and compare before retrying.`);
    err.maybeBilled = true;
    throw err;
  }
  if (res.status >= 300 && res.status < 400) {
    throw new ToolError(`${method} ${url.pathname} → HTTP ${res.status}: the server answered with a redirect${res.headers.get("location") ? ` (to ${redact(new URL(res.headers.get("location"), url).origin)})` : ""}; redirects are never followed, so the key went nowhere else${paid ? ". Whether this request was billed is unknown: run `check`" : ""}`);
  }
  let raw;
  try {
    raw = await res.text();
  } catch (e) {
    const why = e?.cause?.code ?? e?.name ?? "error";
    const err = new ToolError(`network: the answer from ${url.origin}${url.pathname} stopped half way (${why}).${paid ? " The request WAS sent and MAY HAVE BEEN BILLED. Run `check` and compare before retrying." : " (A free read: nothing is spent by it.)"}`);
    err.maybeBilled = paid;
    throw err;
  }
  if (!res.ok) {
    const why = redact(errorText(raw)).replace(/\s+/g, " ").slice(0, 400);
    const hint = res.status === 401 ? " — the key was rejected (wrong, revoked, or missing a permission)" : res.status === 429 ? " — rate limit or quota" : "";
    const unknownBill = paid && res.status >= 500 ? " (a server error after the request arrived: whether it was billed is not known — the recorded change says)" : "";
    const err = new ToolError(`${method} ${url.pathname} → HTTP ${res.status}${hint}: ${why}${unknownBill}`);
    err.maybeBilled = Boolean(unknownBill);
    throw err;
  }
  try {
    return { json: JSON.parse(raw), headers: res.headers };
  } catch {
    const err = new ToolError(`${method} ${url.pathname} → HTTP ${res.status} but the answer is not JSON${paid ? " (the request was answered with success: it MAY HAVE BEEN BILLED)" : ""}`);
    err.maybeBilled = paid;
    throw err;
  }
};

// ================================ account ================================
const readQuota = async (k) => {
  const { json: s } = await api(k, "GET", "/v1/user/subscription");
  const num0 = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));
  const used = num0(s.character_count), limit = num0(s.character_limit);
  return {
    tier: s.tier ?? "?",
    status: s.status ?? "?",
    used,
    limit,
    left: Number.isFinite(used) && Number.isFinite(limit) ? limit - used : NaN,
    resets: s.next_character_count_reset_unix ? new Date(s.next_character_count_reset_unix * 1000).toISOString().slice(0, 10) : "?",
  };
};
const known = (q) => Boolean(q) && Number.isFinite(q.used) && Number.isFinite(q.limit);
const n = (v) => (Number.isFinite(v) ? v.toLocaleString("en-US") : "?");
const quotaLine = (q) => `account: tier ${q.tier} · status ${q.status} · characters ${n(q.used)} used of ${n(q.limit)} → ${n(q.left)} left (resets ${q.resets})`;

// ================================ commands ================================
const BOOL_FLAGS = ["--yes", "--overwrite", "--offline", "--no-context", "--accept-context-cost", "--allow-unknown-quota"];
// Every option each command reads. Anything else is refused: a misspelled --stability, or --mock on a command that has no
// offline mode, must stop here and not end in a paid request with the default settings.
const VOICE_OPTIONS = ["voice", "model", "stability", "similarity", "style", "speed", "seed", "out", "overwrite", "allow-unknown-quota", "yes"];
const OPTIONS = {
  key: [], check: [], table: [],
  voices: ["search"],
  estimate: ["offline", "no-context"],
  speak: [...VOICE_OPTIONS, "scene", "no-context", "accept-context-cost", "mock"],
  say: [...VOICE_OPTIONS, "text", "label", "scope"],
  words: ["scene", "out"],
  design: ["description", "text", "out", "label", "model", "seed", "overwrite", "allow-unknown-quota", "yes"],
};
const checkOptions = (cmd, a) => {
  const unknown = Object.keys(a).filter((name) => name !== "_" && !OPTIONS[cmd].includes(name));
  if (unknown.length) {
    throw new ToolError(`${cmd} has no option ${unknown.map((name) => `--${name}`).join(", ")} (nothing was sent). It has: ${OPTIONS[cmd].map((name) => `--${name}`).join(" ") || "no options"}`, 2);
  }
  // an unset shell variable arrives here as "": it must not mean "use the default", least of all for --mock
  const empty = Object.keys(a).filter((name) => typeof a[name] === "string" && !a[name].trim());
  if (empty.length) throw new ToolError(`${empty.map((name) => `--${name}`).join(", ")} has an empty value (nothing was sent)`, 2);
  if (a._.length > 1) throw new ToolError(`${cmd}: what is "${a._.slice(1).join(" ")}"? (nothing was sent) Text with spaces needs quotes.`, 2);
};
const parseArgs = (argv) => {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith("--")) a._.push(t);
    else if (BOOL_FLAGS.includes(t)) a[t.slice(2)] = true;
    else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new ToolError(`${t} needs a value`);
      a[t.slice(2)] = v;
      i++;
    }
  }
  return a;
};

const cmdKey = () => {
  const k = loadKey();
  console.log(k ? keyLine(k) : `key: NOT found.\n${HOW_TO_SET}`);
};

const cmdCheck = async () => {
  const k = requireKey();
  console.log(keyLine(k));
  console.log(quotaLine(await readQuota(k)));
};

const cmdVoices = async (a) => {
  const k = requireKey();
  console.log(keyLine(k));
  const rows = [];
  let token = null;
  for (let page = 0; page < 20; page++) {
    const { json } = await api(k, "GET", "/v2/voices", { query: { page_size: 100, next_page_token: token, search: a.search } });
    for (const v of json.voices ?? []) rows.push(v);
    if (!json.has_more || !json.next_page_token) break;
    token = json.next_page_token;
  }
  console.log(`${rows.length} voice(s)${a.search ? ` matching "${a.search}"` : ""}:`);
  for (const v of rows) {
    const labels = Object.entries(v.labels ?? {}).map(([kk, vv]) => `${kk}=${vv}`).join(", ");
    console.log(`  ${v.voice_id}  ${String(v.name ?? "").padEnd(28)} ${String(v.category ?? "").padEnd(12)} ${labels}`);
  }
  console.log("Speak with:  node elevenlabs.mjs speak --scene S01 --voice <voice_id> --yes   (one scene first; listen before 'all')");
};

const charsOf = (t) => (t ? [...t].length : 0);
/** The context a scene sends (previous_text + next_text), or none with --no-context. */
const contextOf = (scenes, s, withContext) => {
  const i = scenes.indexOf(s);
  const prev = withContext ? scenes[i - 1]?.text ?? null : null, next = withContext ? scenes[i + 1]?.text ?? null : null;
  return { prev, next, chars: charsOf(prev) + charsOf(next) };
};
/** Prints the per-scene table and the range. → { lo, hi } (hi = lo + the context, if context is sent). */
const estimateTable = (scenes, picked, withContext) => {
  const rows = picked.map((s) => ({ id: s.id, title: s.title, words: s.words, chars: s.characters, ctx: contextOf(scenes, s, withContext).chars, subs: s.tokens.filter((t) => t.sub).length }));
  const lo = rows.reduce((t, r) => t + r.chars, 0), ctx = rows.reduce((t, r) => t + r.ctx, 0);
  console.log("scene  caption-words  characters-sent  context-sent  substitutions  title");
  for (const r of rows) console.log(`${r.id}    ${String(r.words).padStart(13)}  ${String(r.chars).padStart(15)}  ${String(r.ctx).padStart(12)}  ${String(r.subs).padStart(13)}  ${r.title}`);
  console.log(`TOTAL  ${String(rows.reduce((t, r) => t + r.words, 0)).padStart(13)}  ${String(lo).padStart(15)}  ${String(ctx).padStart(12)}`);
  if (withContext) {
    console.log(`(characters-sent = the spoken text after substitutions. context-sent = previous_text + next_text; the docs read do not`);
    console.log(` say whether context is billed, so the cost is a RANGE: ${n(lo)} (text only) to ${n(lo + ctx)} (if context is billed).`);
    console.log(` --no-context sends none, making the cost exactly the text.)`);
  } else {
    console.log("(--no-context: previous_text/next_text are not sent, so the cost is the text alone.)");
  }
  return { lo, hi: lo + ctx };
};
const spendWords = ({ lo, hi }) => (lo === hi ? `~${n(lo)} characters` : `between ${n(lo)} and ${n(hi)} characters (${n(hi)} if previous_text/next_text are billed)`);

const cmdEstimate = async (a) => {
  const scenes = episodeScenes();
  const withContext = !a["no-context"];
  const range = estimateTable(scenes, scenes, withContext);
  if (a.offline) return console.log("quota: not read (--offline)");
  const k = loadKey();
  if (!k) return console.log(`quota: not read (no key).\n${HOW_TO_SET}`);
  console.log(keyLine(k));
  const q = await readQuota(k);
  console.log(quotaLine(q));
  if (!known(q)) return console.log("quota: UNKNOWN — the account did not report characters used/limit; cannot say whether it fits");
  if (range.hi <= q.left) console.log(`fits: ${spendWords(range)} of ${n(q.left)} left`);
  else if (range.lo <= q.left) console.log(`fits ONLY if context is not billed: ${spendWords(range)}, ${n(q.left)} left — speak needs --no-context or --accept-context-cost`);
  else console.log(`DOES NOT FIT: needs at least ${n(range.lo)}, ${n(q.left)} left`);
};

const pickScenes = (scenes, which) => {
  if (!which) throw new ToolError("--scene S01, --scene S01,S02 or --scene all");
  if (which === "all") return scenes;
  const ids = which.split(",").map((s) => s.trim().toUpperCase());
  const bad = ids.filter((id) => !scenes.some((s) => s.id === id));
  if (bad.length) throw new ToolError(`no scene ${bad.join(", ")} in SCRIPT.md (have ${scenes.map((s) => s.id).join(", ")})`);
  return scenes.filter((s) => ids.includes(s.id));
};
const num = (a, name, lo, hi) => {
  if (a[name] === undefined) return undefined;
  const v = Number(a[name]);
  if (!Number.isFinite(v) || v < lo || v > hi) throw new ToolError(`--${name} must be a number from ${lo} to ${hi}`);
  return v;
};
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const wordsJson = (words) => `{\n  "words": [\n${words.map((w) => "    " + JSON.stringify({ text: w.text, start: w.start, end: w.end })).join(",\n")}\n  ]\n}\n`;
const sceneFiles = (out, id) => ({
  mp3: path.join(out, `${id}.mp3`),
  alignment: path.join(out, `${id}.alignment.json`),
  words: path.join(out, `${id}.words.json`),
  failed: path.join(out, `${id}.captions-failed.json`),
});
/** The caption words of a take, or a throw saying why not. Every caption word must map back to the script, in order. */
const buildWords = (s, alignment) => {
  const words = mergeAlignment(s, alignment).words;
  const back = words.map((w) => w.text).join(" ");
  if (back !== s.displayText || words.length !== s.tokens.length) throw new Error("caption words do not map back to the script");
  return words;
};

/**
 * The account's RECORDED cost, scene by scene. A reading covers every scene since the last good one; when a read
 * fails, the next good one is labelled with all the scenes it covers ("S01+S02 combined"), never charged to one.
 */
const makeLedger = (k, q0) => {
  let before = known(q0) ? q0.used : null;
  let pending = [];
  return {
    /** → { line, delta, sent, ctx, ids } (delta null when unknown) */
    async read(s, sent, ctx) {
      pending.push({ id: s.id, sent, ctx });
      const ids = pending.map((p) => p.id).join("+") + (pending.length > 1 ? " combined" : "");
      let q2;
      try {
        q2 = await readQuota(k);
      } catch (e) {
        return { delta: null, line: `recorded cost: could not read the account (${e.message}); the next good reading will cover ${pending.map((p) => p.id).join("+")} and any scene after it, combined` };
      }
      if (!known(q2) || before === null) {
        if (known(q2)) before = q2.used;
        return { delta: null, line: `recorded cost: UNKNOWN for ${ids} (the account did not report characters used before and after)` };
      }
      const delta = q2.used - before;
      const sum = (f) => pending.reduce((t, p) => t + f(p), 0);
      const r = { delta, ids, sent: sum((p) => p.sent), ctx: sum((p) => p.ctx) };
      before = q2.used;
      pending = [];
      r.line = `recorded: +${n(delta)} characters for ${ids} (account now ${n(q2.used)} of ${n(q2.limit)}; sent ${n(r.sent)} text${r.ctx ? ` + ${n(r.ctx)} context` : ""})${delta === 0 ? " — the counter may update late: compare with `check` later" : ""}`;
      return r;
    },
  };
};

/** Removes captions of an earlier take, which would not fit the new audio. → "" or a sentence for the error; never throws. */
const dropOldCaptions = (file) => {
  try {
    fs.rmSync(file, { force: true });
    return "";
  } catch (e) {
    return ` The old ${path.basename(file)} could not be removed (${e?.code ?? e}) and its times do NOT fit this audio.`;
  }
};
/** Was every file of this scene made by --mock? If its timings file does not say so, it may be a paid take. */
const isSynthetic = (files) => {
  try {
    return JSON.parse(fs.readFileSync(files.alignment, "utf8")).request.mock === true;
  } catch {
    return false;
  }
};

/** The --mock fixture. Anything that is not a fixture stops here: it must never fall through to a paid run. */
const readMock = (file) => {
  const mock = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  if (!mock || typeof mock !== "object" || !mock.responses || typeof mock.responses !== "object") throw new ToolError(`--mock ${file} is not a fixture (nothing was sent). Make one with: node make-mock-fixture.mjs <file>`);
  return mock;
};

const cmdSpeak = async (a) => {
  const mock = a.mock === undefined ? null : readMock(a.mock);
  if (mock) networkAllowed = false; // --mock: no network at all, no key
  const scenes = episodeScenes();
  const picked = pickScenes(scenes, a.scene);
  const voice = a.voice;
  if (!voice || !/^[A-Za-z0-9]{8,64}$/.test(voice)) throw new ToolError("--voice <voice_id> is required (list them with: voices)");
  const model = a.model ?? DEFAULT_MODEL;
  if (!/^[a-z0-9_.-]{3,64}$/i.test(model)) throw new ToolError(`--model ${model}: not a model id`);
  const out = path.resolve(a.out ?? DEFAULT_OUT);
  // synthetic audio must never land among the real takes: compared on the REAL path (8.3 names, junctions)
  if (mock && (!a.out || insideRealTakes(out))) throw new ToolError("--mock writes synthetic audio: give --out <scratch dir> outside takes/ (that folder is for real, paid audio)");
  const settings = { ...VOICE_SETTINGS };
  // sanity bounds only — the docs (read 2026-10-01) give defaults but no ranges; the server's own 422 answer is shown as is
  for (const [flag, field, lo, hi] of [["stability", "stability", 0, 1], ["similarity", "similarity_boost", 0, 1], ["style", "style", 0, 1], ["speed", "speed", 0.25, 4]]) {
    const v = num(a, flag, lo, hi);
    if (v !== undefined) settings[field] = v;
  }
  const seed = num(a, "seed", 0, 4294967295);
  const withContext = !a["no-context"];
  const acceptContext = withContext && Boolean(a["accept-context-cost"]);

  // 1 · the price, before anything is spent
  console.log(`${mock ? "MOCK (offline, synthetic responses, nothing is spent) · " : ""}voice ${voice} · model ${model} · ${OUTPUT_FORMAT}${withContext ? "" : " · no context"}`);
  const range = estimateTable(scenes, picked, withContext);
  let k = null, q = null;
  if (mock) {
    const sub = mock.subscription;
    q = sub ? { tier: sub.tier, status: sub.status, used: Number(sub.character_count), limit: Number(sub.character_limit), resets: "mock" } : null;
    if (q) q.left = q.limit - q.used;
  } else {
    k = loadKey();
    if (!k) throw new ToolError(`cost: ${spendWords(range)}. key: NOT found, so nothing can be spent.\n${HOW_TO_SET}`);
    console.log(keyLine(k));
    q = await readQuota(k);
  }
  if (q) console.log(`${mock ? "(mock) " : ""}${quotaLine(q)}`);
  console.log(`THIS WILL SPEND ${spendWords(range)}${known(q) ? ` of ${n(q.left)} left → ~${n(q.left - range.hi)} after at worst` : " (quota UNKNOWN)"}.`);
  if (!known(q)) {
    if (!mock && !a["allow-unknown-quota"]) {
      throw new ToolError("refusing: the account did not report characters used/limit, so the balance is unknown (nothing was sent). Run `check`; add --allow-unknown-quota only if you accept spending blind.");
    }
  } else if (range.hi > q.left) {
    if (range.lo > q.left) throw new ToolError(`refusing: at least ${n(range.lo)} characters needed, only ${n(q.left)} left (nothing was sent)`);
    if (!acceptContext) {
      throw new ToolError(`refusing: the upper bound (${n(range.hi)}, if previous_text/next_text are billed) does not fit in ${n(q.left)} left (nothing was sent). Add --no-context (sends no context: cost = ${n(range.lo)}) or --accept-context-cost.`);
    }
    console.log(`--accept-context-cost: going ahead although the upper bound does not fit; the run stops if the account records more than the text + context.`);
  }
  if (!a.yes) throw new ToolError("refusing to spend without --yes (nothing was sent). Re-run the same command with --yes.", 2);

  // 2 · never overwrite audio that was paid for
  prepareOut(out);
  lock(out, picked.map((s) => s.id));
  const exists = picked.flatMap((s) => Object.values(sceneFiles(out, s.id))).filter((f) => fs.existsSync(f));
  if (exists.length && !a.overwrite) {
    throw new ToolError(`refusing: ${exists.length} file(s) already exist (paid audio is never replaced silently): ${exists.map((f) => path.basename(f)).join(", ")}. Add --overwrite to replace them.`);
  }
  if (mock) {
    const real = picked.map((s) => sceneFiles(out, s.id)).filter((f) => fs.existsSync(f.mp3) && !isSynthetic(f));
    if (real.length) throw new ToolError(`refusing: ${real.map((f) => path.basename(f.mp3)).join(", ")} was not made by --mock, so it may be paid audio. Synthetic audio never replaces it; choose another --out.`);
  }

  // 3 · one request per scene, with the neighbouring scenes as context (unless --no-context)
  const ledger = mock ? null : makeLedger(k, q);
  const done = [];
  const notSpoken = (s) => picked.slice(picked.indexOf(s) + 1).map((x) => x.id);
  const stopLine = (s) => {
    const rest = notSpoken(s);
    return `Saved complete before this: ${done.length ? done.join(", ") : "none"}.${rest.length ? ` Not spoken (nothing sent): ${rest.join(", ")}.` : ""} Not retried automatically.`;
  };
  for (const s of picked) {
    if (stopAsked) throw new ToolError(`stopped (${stopAsked}) before ${s.id}: nothing was sent for it.\nSaved complete before this: ${done.length ? done.join(", ") : "none"}.`, 130);
    const { prev, next, chars: ctxChars } = contextOf(scenes, s, withContext);
    const files = sceneFiles(out, s.id);
    const body = { text: s.text, model_id: model, voice_settings: settings, previous_text: prev, next_text: next, ...(seed !== undefined ? { seed } : {}) };

    // the paid call
    let res, headers;
    if (mock) {
      res = mock.responses?.[s.id];
      if (!res) throw new ToolError(`${s.id} FAILED: fixture has no response for ${s.id}\n${stopLine(s)}`);
    } else {
      try {
        ({ json: res, headers } = await api(k, "POST", `/v1/text-to-speech/${encodeURIComponent(voice)}/with-timestamps`, { query: { output_format: OUTPUT_FORMAT }, body, timeoutMs: 240_000, paid: true }));
      } catch (e) {
        // the request may have reached the server: read the account before saying anything about money
        const rec = await ledger.read(s, s.characters, ctxChars);
        throw new ToolError(`${s.id} FAILED: ${e?.message ?? e}\n    ${rec.line}\n${stopLine(s)}`);
      }
    }

    // a 200 answer is PAID — keep the audio and the raw answer before checking anything else
    const billed = mock ? "SYNTHETIC (mock, nothing was spent)" : "WAS BILLED";
    const request = {
      scene: s.id, voice_id: voice, model_id: model, output_format: OUTPUT_FORMAT, voice_settings: settings, seed: seed ?? null,
      text: body.text, previous_text: body.previous_text, next_text: body.next_text,
      request_id: headers?.get?.("request-id") ? redact(headers.get("request-id")) : null, // a header shaped like the key is stored redacted
      mock: Boolean(mock),
    };
    // redacted as text, so an answer that somehow echoes the key can never block saving the paid audio next to it
    const audio = Buffer.from(typeof res?.audio_base64 === "string" ? res.audio_base64 : "", "base64");
    const raw = redact(JSON.stringify({ request, audio_sha256: sha256(audio), response: { alignment: res?.alignment ?? null, normalized_alignment: res?.normalized_alignment ?? null } })) + "\n";
    const paidFail = async (why, kept) => {
      const rec = mock ? null : await ledger.read(s, s.characters, ctxChars);
      return new ToolError(`${s.id} ${billed}${rec ? ` (${rec.line})` : ""}. ${kept} ${why}\n${stopLine(s)}`);
    };
    if (!audio.length) {
      try {
        writeSet([[files.alignment, raw]]);
      } catch (e) {
        throw await paidFail(`The answer has no audio, and its raw answer could not be kept either: ${e.message}`, "");
      }
      throw await paidFail(`The answer has no audio_base64; its raw answer is kept at ${files.alignment}.`, "");
    }
    try {
      writeSet([[files.alignment, raw], [files.mp3, audio]], { paid: true });
    } catch (e) {
      throw await paidFail(`The paid audio could not be saved under its normal name: ${e.message}`, "");
    }

    // the captions — a failure here keeps the paid take and says why
    let words;
    try {
      words = buildWords(s, res.alignment);
      writeSet([[files.words, wordsJson(words)]]);
      fs.rmSync(files.failed, { force: true });
    } catch (e) {
      const reason = e?.message ?? String(e);
      const old = dropOldCaptions(files.words);
      try {
        writeSet([[files.failed, JSON.stringify({ scene: s.id, reason, at: new Date().toISOString(), rebuild: `node elevenlabs.mjs words --scene ${s.id}${a.out ? ` --out "${a.out}"` : ""}` }, null, 2) + "\n"]]);
      } catch {
        // the reason is printed below either way
      }
      throw await paidFail(`Captions not built because: ${reason}. (Rebuild them later, free and offline: node elevenlabs.mjs words --scene ${s.id}${a.out ? ` --out "${a.out}"` : ""}.)`, `Audio kept at ${files.mp3} (raw alignment: ${path.basename(files.alignment)}).${old}`);
    }
    const last = words[words.length - 1];
    console.log(`${s.id} saved: ${s.id}.mp3, ${s.id}.alignment.json, ${s.id}.words.json · ${words.length}/${s.tokens.length} caption words map back · voice ends ${last.end.toFixed(2)} s`);
    words.forEach((w, j) => {
      if (s.tokens[j].sub) console.log(`    ${JSON.stringify(s.tokens[j].spoken)} → ${JSON.stringify(w.text)}  ${w.start.toFixed(3)}–${w.end.toFixed(3)} s`);
    });
    done.push(s.id);
    paying = false;

    // the recorded cost of this scene, from the account itself — and a stop if it is more than was quoted
    if (!mock) {
      const rec = await ledger.read(s, s.characters, ctxChars);
      console.log(`    ${rec.line}`);
      if (rec.delta !== null) {
        const allowed = rec.sent + (acceptContext ? rec.ctx : 0);
        const tol = Math.max(5, Math.ceil(rec.sent * 0.02));
        if (rec.delta > allowed + tol && notSpoken(s).length) {
          throw new ToolError(
            `STOPPED: ${rec.ids} recorded +${n(rec.delta)} characters, more than the ${n(allowed)} quoted for it (${n(rec.sent)} text${acceptContext ? ` + ${n(rec.ctx)} context` : ""}). ` +
              `The account counts more than the text${withContext && !acceptContext ? " — probably previous_text/next_text" : ""}.\n${stopLine(s)}` +
              (withContext && !acceptContext ? " Re-run the rest with --no-context, or with --accept-context-cost if that price is fine." : ""),
          );
        }
        if (rec.delta > allowed + tol) console.log(`    NOTE: more than quoted (${n(allowed)}); this was the last scene of the run.`);
      }
    }
  }
  console.log(`done: ${done.join(", ")} → ${out}`);
};

// Rebuilds S0x.words.json from a SAVED take (S0x.alignment.json), free and offline. The take must have been recorded
// from exactly the current script text (request.text), so an older take is refused by name, never silently re-timed.
const cmdWords = (a) => {
  networkAllowed = false;
  const scenes = episodeScenes();
  const picked = pickScenes(scenes, a.scene);
  const out = path.resolve(a.out ?? DEFAULT_OUT);
  let bad = 0;
  for (const s of picked) {
    const files = sceneFiles(out, s.id);
    if (!fs.existsSync(files.mp3) || !fs.existsSync(files.alignment)) {
      console.log(`${s.id}: no saved take (needs ${s.id}.mp3 + ${s.id}.alignment.json in ${out})`);
      bad++;
      continue;
    }
    try {
      const saved = JSON.parse(fs.readFileSync(files.alignment, "utf8"));
      if (saved?.request?.text !== s.text) throw new Error("this take was recorded from a DIFFERENT script text than SCRIPT.md has now — re-record it, or restore the script");
      if (saved.audio_sha256 && saved.audio_sha256 !== sha256(fs.readFileSync(files.mp3))) throw new Error(`${s.id}.mp3 is not the audio that ${s.id}.alignment.json was timed on (is the right one saved as ${s.id}.recovered-…?)`);
      const words = buildWords(s, saved?.response?.alignment);
      writeSet([[files.words, wordsJson(words)]]);
      fs.rmSync(files.failed, { force: true });
      console.log(`${s.id}: rebuilt ${s.id}.words.json from the saved take (${words.length} caption words)${saved.request.mock ? " — SYNTHETIC (mock) take" : ""}`);
    } catch (e) {
      console.log(`${s.id}: captions NOT rebuilt: ${e?.message ?? e}`);
      bad++;
    }
  }
  if (bad) throw new ToolError(`${bad} scene(s) not rebuilt (nothing was spent: this command never uses the network)`);
};

const cmdTable = () => {
  console.log("display (captions)  ←  spoken (sent to the voice)   · why");
  for (const r of SPOKEN_TABLE) console.log(`  ${JSON.stringify(r.display).padEnd(30)} ← ${JSON.stringify(r.spoken).padEnd(52)} · ${r.why}`);
};

// Voice Design — POST /v1/text-to-voice/design (official docs, read 2026-10-01): one call returns three previews of a NEW
// voice made from a description. The product guide says it is charged once, by the characters of the preview text.
// Nothing is saved to the account here; keeping a voice is a separate, explicit step by you in ElevenLabs.
const cmdDesign = async (a) => {
  const desc = String(a.description ?? "");
  const text = String(a.text ?? "");
  if (charsOf(desc) < 20 || charsOf(desc) > 1000) throw new ToolError(`design needs --description "…" of 20–1000 characters (got ${charsOf(desc)})`);
  if (charsOf(text) < 100 || charsOf(text) > 1000) throw new ToolError(`design needs --text "…" (the preview line) of 100–1000 characters (got ${charsOf(text)})`);
  if (!a.out) throw new ToolError("design needs --out <dir> (a scratch folder for the three previews)");
  const label = String(a.label ?? "design").replace(/[^A-Za-z0-9_-]/g, "_");
  const seed = num(a, "seed", 0, 4294967295);
  const k = requireKey();
  console.log(keyLine(k));
  const before = await readQuota(k);
  console.log(quotaLine(before));
  const cost = charsOf(text);
  if (!known(before) && !a["allow-unknown-quota"]) throw new ToolError("the balance is unknown: refusing to spend (pass --allow-unknown-quota to accept that)");
  if (known(before) && cost > before.left) throw new ToolError(`not enough characters: ${n(cost)} needed, ${n(before.left)} left`);
  console.log(`THIS WILL SPEND ~${n(cost)} characters (the preview text; charged once for all three previews, per ElevenLabs' guide).`);
  if (!a.yes) throw new ToolError("add --yes to spend");
  const low = label.toLowerCase(); // Windows and macOS see Voice-1.mp3 and voice-1.mp3 as one file
  const mine = (f) => f.toLowerCase() === `${low}.json` || (f.toLowerCase().startsWith(`${low}-`) && /^\d+\.mp3$/i.test(f.slice(label.length + 1)));
  prepareOut(path.resolve(a.out));
  lock(path.resolve(a.out), [label, `${label}-1`, `${label}-2`, `${label}-3`]); // `say` could be using one of these names
  const exists = fs.readdirSync(a.out).filter(mine);
  if (exists.length && !a.overwrite) throw new ToolError(`refusing: ${exists.join(", ")} already exist (paid audio is never replaced silently; nothing was sent). Use another --label, or add --overwrite to replace them.`);
  const body = { voice_description: desc, text, model_id: a.model ?? "eleven_multilingual_ttv_v2", ...(seed !== undefined ? { seed } : {}) };
  const recorded = async () => {
    try {
      const after = await readQuota(k);
      return `recorded: +${n(after.used - before.used)} characters (${quotaLine(after)}) — the counter may update late`;
    } catch (e) {
      return `recorded: unknown (${e.message}); run \`check\``;
    }
  };
  let json;
  try {
    ({ json } = await api(k, "POST", "/v1/text-to-voice/design", { query: { output_format: OUTPUT_FORMAT }, body, timeoutMs: 240_000, paid: true }));
  } catch (e) {
    throw new ToolError(`design FAILED: ${e?.message ?? e}\n    ${await recorded()}\nNot retried automatically.`);
  }
  const all = Array.isArray(json?.previews) ? json.previews : [];
  const previews = all.map((p, i) => ({ ...p, file: `${label}-${i + 1}.mp3` })).filter((p) => typeof p.audio_base_64 === "string" && p.audio_base_64);
  const files = previews.map((p) => [path.join(a.out, p.file), Buffer.from(p.audio_base_64, "base64")]);
  const meta = { at: new Date().toISOString(), description: desc, text: json?.text ?? text, model_id: body.model_id,
    previews: previews.map((p) => ({ file: p.file, generated_voice_id: p.generated_voice_id, duration_secs: p.duration_secs, language: p.language ?? null })) };
  try {
    writeSet([...files, [path.join(a.out, `${label}.json`), redact(JSON.stringify(meta, null, 2))]], { paid: true });
  } catch (e) {
    throw new ToolError(`design WAS BILLED (${await recorded()}). The previews could not be saved under their normal names: ${e.message}`);
  }
  for (const p of meta.previews) console.log(`  ${p.file}  ${Number(p.duration_secs ?? 0).toFixed(1)} s  generated_voice_id ${p.generated_voice_id}`);
  const line = await recorded();
  if (!previews.length || previews.length < all.length) throw new ToolError(`design WAS BILLED (${line}), but ${all.length ? `${all.length - previews.length} of ${all.length} previews have` : "the answer has"} no audio. Saved: ${previews.map((p) => p.file).join(", ") || "none"}.`);
  console.log(line);
  console.log(`saved ${previews.length} preview(s) to ${a.out} — nothing was added to the account`);
};

// say — ONE free-form line, with the same money rules as speak:
// the cost is printed first (the text alone: no previous_text/next_text is sent), it refuses without --yes, refuses an
// unknown balance unless --allow-unknown-quota, refuses a cost above what is left, refuses to overwrite a paid take
// without --overwrite, never retries. A 200 answer is PAID: <label>.mp3 + <label>.alignment.json are written first,
// then <label>.words.json (caption words = the text's words, same tokenizer as the script). The recorded change is read
// back from the account afterwards. The key goes nowhere but the request header (redact() / writeSet() as everywhere).
const cmdSay = async (a) => {
  const text = String(a.text ?? "").trim();
  if (!text || charsOf(text) > 1000) throw new ToolError(`say needs --text "…" of 1–1000 characters (got ${charsOf(text)})`);
  const label = String(a.label ?? "");
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(label)) throw new ToolError("say needs --label <name> (letters, digits, _ or -): the files are <label>.mp3/.alignment.json/.words.json");
  if (!a.out) throw new ToolError("say needs --out <dir>");
  const out = path.resolve(a.out);
  const voice = a.voice;
  if (!voice || !/^[A-Za-z0-9]{8,64}$/.test(voice)) throw new ToolError("--voice <voice_id> is required (list them with: voices)");
  const model = a.model ?? DEFAULT_MODEL;
  if (!/^[a-z0-9_.-]{3,64}$/i.test(model)) throw new ToolError(`--model ${model}: not a model id`);
  const settings = { ...VOICE_SETTINGS };
  for (const [flag, field, lo, hi] of [["stability", "stability", 0, 1], ["similarity", "similarity_boost", 0, 1], ["style", "style", 0, 1], ["speed", "speed", 0.25, 4]]) {
    const v = num(a, flag, lo, hi);
    if (v !== undefined) settings[field] = v;
  }
  const seed = num(a, "seed", 0, 4294967295);
  // --scope <label>: use the scene-scoped spoken rows for this line (e.g. a row that says "AI" as "A.I." in one scene only)
  const sp = spokenScene(text, a.scope ? String(a.scope) : null); // throws on a word that cannot be timed, BEFORE anything is spent
  const s = { id: label, ...sp, characters: charsOf(sp.text) };
  const files = sceneFiles(out, label);

  // 1 · the price, before anything is spent
  console.log(`say "${label}" · voice ${voice} · model ${model} · ${OUTPUT_FORMAT} · no context`);
  console.log(`text sent: ${JSON.stringify(sp.text)} → ${n(s.characters)} characters, ${sp.tokens.length} caption words`);
  const k = requireKey();
  console.log(keyLine(k));
  const q = await readQuota(k);
  console.log(quotaLine(q));
  console.log(`THIS WILL SPEND ~${n(s.characters)} characters${known(q) ? ` of ${n(q.left)} left → ~${n(q.left - s.characters)} after` : " (quota UNKNOWN)"}.`);
  if (!known(q)) {
    if (!a["allow-unknown-quota"]) throw new ToolError("refusing: the balance is unknown (nothing was sent). Run `check`; add --allow-unknown-quota only if you accept spending blind.");
  } else if (s.characters > q.left) throw new ToolError(`refusing: ${n(s.characters)} characters needed, only ${n(q.left)} left (nothing was sent)`);
  if (!a.yes) throw new ToolError("refusing to spend without --yes (nothing was sent). Re-run the same command with --yes.", 2);
  prepareOut(out);
  lock(out, [label]);
  const exists = [files.mp3, files.alignment, files.words].filter((f) => fs.existsSync(f));
  if (exists.length && !a.overwrite) throw new ToolError(`refusing: ${exists.map((f) => path.basename(f)).join(", ")} already exist (paid audio is never replaced silently). Add --overwrite to replace them.`);

  // 2 · the paid call
  const ledger = makeLedger(k, q);
  const body = { text: sp.text, model_id: model, voice_settings: settings, ...(seed !== undefined ? { seed } : {}) };
  let res, headers;
  try {
    ({ json: res, headers } = await api(k, "POST", `/v1/text-to-speech/${encodeURIComponent(voice)}/with-timestamps`, { query: { output_format: OUTPUT_FORMAT }, body, timeoutMs: 240_000, paid: true }));
  } catch (e) {
    const rec = await ledger.read(s, s.characters, 0);
    throw new ToolError(`${label} FAILED: ${e?.message ?? e}\n    ${rec.line}\nNot retried automatically.`);
  }
  // 3 · a 200 answer is PAID: keep the audio and the raw answer first
  const request = {
    say: label, voice_id: voice, model_id: model, output_format: OUTPUT_FORMAT, voice_settings: settings, seed: seed ?? null,
    text: sp.text, previous_text: null, next_text: null,
    request_id: headers?.get?.("request-id") ? redact(headers.get("request-id")) : null, mock: false,
  };
  const audio = Buffer.from(typeof res?.audio_base64 === "string" ? res.audio_base64 : "", "base64");
  const raw = redact(JSON.stringify({ request, audio_sha256: sha256(audio), response: { alignment: res?.alignment ?? null, normalized_alignment: res?.normalized_alignment ?? null } })) + "\n";
  if (!audio.length) {
    writeSet([[files.alignment, raw]]);
    const rec = await ledger.read(s, s.characters, 0);
    throw new ToolError(`${label} WAS BILLED (${rec.line}) but the answer has no audio; its raw answer is kept at ${files.alignment}.`);
  }
  try {
    writeSet([[files.alignment, raw], [files.mp3, audio]], { paid: true });
  } catch (e) {
    const rec = await ledger.read(s, s.characters, 0);
    throw new ToolError(`${label} WAS BILLED (${rec.line}). The paid audio could not be saved under its normal name: ${e.message}`);
  }
  // 4 · the caption words (a failure keeps the paid take and says why)
  let words;
  try {
    words = buildWords(s, res.alignment);
    writeSet([[files.words, wordsJson(words)]]);
  } catch (e) {
    const old = dropOldCaptions(files.words);
    const rec = await ledger.read(s, s.characters, 0);
    throw new ToolError(`${label} WAS BILLED (${rec.line}). Audio kept at ${files.mp3}.${old} Captions not built because: ${e?.message ?? e}`);
  }
  console.log(`${label} saved: ${label}.mp3, ${label}.alignment.json, ${label}.words.json · ${words.length} caption words · voice ${words[0].start.toFixed(3)}–${words[words.length - 1].end.toFixed(3)} s`);
  for (const w of words) console.log(`    ${JSON.stringify(w.text).padEnd(16)} ${w.start.toFixed(3)}–${w.end.toFixed(3)} s`);
  const rec = await ledger.read(s, s.characters, 0);
  console.log(`    ${rec.line}`);
};

const USAGE = `usage: node elevenlabs.mjs <key|check|voices|estimate|speak|say|words|table|design> [options]   (see the header of this file)`;
const main = async () => {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (Object.hasOwn(OPTIONS, cmd)) checkOptions(cmd, a);
  if (cmd === "key") return cmdKey();
  if (cmd === "check") return cmdCheck();
  if (cmd === "voices") return cmdVoices(a);
  if (cmd === "estimate") return cmdEstimate(a);
  if (cmd === "speak") return cmdSpeak(a);
  if (cmd === "words") return cmdWords(a);
  if (cmd === "table") return cmdTable();
  if (cmd === "design") return cmdDesign(a);
  if (cmd === "say") return cmdSay(a);
  throw new ToolError(USAGE, 2);
};

const same = (p, q) => (process.platform === "win32" ? p.toLowerCase() === q.toLowerCase() : p === q);
const isMain = Boolean(process.argv[1]) && same(path.resolve(process.argv[1]), fileURLToPath(import.meta.url));
if (isMain) {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, onSignal);
  main().catch((e) => {
    console.error(redact(e instanceof ToolError ? e.message : `error: ${e?.message ?? e}`));
    process.exitCode = e instanceof ToolError ? e.code : 1;
  });
}
