// The script's words, in two forms: what the captions SHOW and what the voice SAYS.
//
// The ONE place that reads SCRIPT.md (elevenlabs.mjs and make-mock-fixture.mjs
// both import it), so the text sent to ElevenLabs and the caption words can never drift apart.
//
// What is read: the paragraphs under each "## S0x — Title" heading, up to the next heading or the "---" rule. Never the
// headings, the front matter or the pronunciation note at the end.
//
// SPOKEN vs DISPLAY: some words must be said differently from how they are shown ("Next.js" is said "Next J S"; a code
// path is shown verbatim and said piece by piece). Every such word is in spoken-words.json. A code span (`...`) that
// is not in the table is an ERROR, not a guess: add it to the table first.
//
// EVERY CHECK THAT CAN FAIL RUNS HERE, BEFORE ANY SPEND: a caption word with no letter or digit
// ("—", "-", "&") cannot be timed from the voice's alignment, and a VARIANT of a table word ("Next.js's", "Next.js—React",
// "Slash dashboard", "slash dashboard's") would be sent without its substitution. Both used to fail only AFTER the paid
// call (or not at all); tokenize() now refuses them, so speak stops before anything is sent.
//
// Pure functions, no I/O except readScript(); Node 24 ESM, no packages.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// example/SCRIPT.md unless VOICE_SCRIPT names another script (relative to the folder you run from, or absolute).
export const SCRIPT_PATH = process.env.VOICE_SCRIPT ? resolve(process.env.VOICE_SCRIPT) : resolve(HERE, "example", "SCRIPT.md");

// ---------- the table ----------
// kind "word": a plain word of the script (matched without its surrounding punctuation).
// kind "code": the content of a `code span` in the script.
// kind "phrase": a run of plain words in the script that is shown as one caption word.
// A row may carry "scopes": ["<folder>/<file>#<scene id>"], and is then used only there, ahead of the unscoped row.
export const SPOKEN_TABLE = JSON.parse(readFileSync(resolve(HERE, "spoken-words.json"), "utf8"));

const WORDS = new Map(SPOKEN_TABLE.filter((r) => r.kind === "word" && !r.scopes).map((r) => [r.script, r]));
// scoped word rows: script word → [rows]; a scope may name each word once
const SCOPED = SPOKEN_TABLE.filter((r) => r.kind === "word" && r.scopes);
for (const r of SCOPED) if (!WORDS.has(r.script)) throw new Error(`SPOKEN_TABLE: the scoped row for "${r.script}" has no unscoped row (the near-miss checks rely on it)`);
const scopedWord = (core, scope) => (scope ? SCOPED.find((r) => r.script === core && r.scopes.includes(scope)) : undefined);
const CODES = new Map(SPOKEN_TABLE.filter((r) => r.kind === "code").map((r) => [r.script, r]));
const PHRASES = SPOKEN_TABLE.filter((r) => r.kind === "phrase").map((r) => ({ ...r, parts: r.script.split(" ") }));
// a table word inside a longer token, in any case ("Next.js's", "Next.js—React", "Slash"): no letter or digit touches it
const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORD_INSIDE = [...WORDS.keys()].map((w) => ({ w, re: new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w)}($|[^\\p{L}\\p{N}])`, "iu") }));
const loose = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const HAS_SPOKEN = /[\p{L}\p{N}]/u;

// ---------- reading SCRIPT.md ----------
export const readScript = (path = SCRIPT_PATH) => readFileSync(path, "utf8");

/** → [{ id: "S01", title, text }] — text = the scene's paragraphs joined by one space. */
export const parseScenes = (md) => {
  const lines = md.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const scenes = [];
  let cur = null;
  let ruled = false; // a "---" has come after a scene
  let afterRule = null; // the first line of text after a "---": fine as closing notes, lost if another scene follows
  let cutBy = null; // a non-scene heading that closed a scene: text after it (before the next scene or the rule) is lost
  lines.forEach((line, n) => {
    const h = /^##\s+(S\d{2})\s+[—–-]\s+(.+?)\s*$/.exec(line);
    if (h) {
      if (afterRule) throw new Error(`SCRIPT.md: line ${afterRule} comes after a "---" but before ${h[1]}, so it would never be spoken. Remove the rule, or move the notes below the last scene.`);
      cur = { id: h[1], title: h[2], paras: [] };
      scenes.push(cur);
      cutBy = null;
      return;
    }
    if (/^---+\s*$/.test(line)) {
      cur = null; // the rule ends the scenes (the note after "---" is never read)
      cutBy = null;
      ruled = scenes.length > 0;
      return;
    }
    if (/^\s*(#{1,6}|\*\*|__)[\s*_]*(S|scene)\s*\d+\b/i.test(line) || /^\s*S\d+\s+[—–-]\s/.test(line)) {
      throw new Error(`SCRIPT.md: "${line.trim()}" (line ${n + 1}) looks like a scene but would be skipped. Write it as: ## S01 — Title (two digits, then a dash)`);
    }
    if (/^#{1,6}\s/.test(line)) {
      if (cur) cutBy = { id: cur.id, heading: line.trim(), line: n + 1 };
      cur = null; // any other heading ends the scene
      return;
    }
    if (cutBy && line.trim()) {
      throw new Error(`SCRIPT.md: the heading "${cutBy.heading}" (line ${cutBy.line}) inside ${cutBy.id} ends its spoken text early, but text follows it (line ${n + 1}) — that text would never be spoken. Move the heading or the text.`);
    }
    if (!scenes.length && line.trim()) {
      throw new Error(`SCRIPT.md: line ${n + 1} ("${line.trim().slice(0, 40)}") comes before the first scene, so it would never be spoken. Give it a scene heading, like ## S01 — Title, or move it below a "---" at the end.`);
    }
    if (cur && line.trim()) cur.paras.push(line.trim());
    else if (ruled && !afterRule && line.trim()) afterRule = n + 1;
  });
  const out = scenes.map((s) => ({ id: s.id, title: s.title, text: s.paras.join(" ") }));
  if (!out.length) throw new Error("SCRIPT.md: no scenes found. A scene starts with a line like: ## S01 — Title");
  const empty = out.filter((s) => !s.text);
  if (empty.length) throw new Error(`SCRIPT.md: no spoken text under ${empty.map((s) => s.id).join(", ")}`);
  const ids = out.map((s) => s.id);
  if (new Set(ids).size !== ids.length) throw new Error(`SCRIPT.md: a scene id appears twice (${ids.join(", ")})`);
  return out;
};

// ---------- tokens ----------
// Each token is ONE caption word: { display, spoken, sub } (sub = it came from SPOKEN_TABLE).
const PUNCT = /^([("'“‘]*)(.*?)([.,;:!?)"'”’]*)$/s;

export const tokenize = (text, scope = null) => {
  // code spans first (they can contain spaces: `use client`) → \u0001n\u0001
  const codes = [];
  const masked = text.replace(/`([^`]+)`/g, (_, c) => `\u0001${codes.push(c) - 1}\u0001`);
  if (masked.includes("`")) throw new Error(`unbalanced backtick in: ${text.slice(0, 80)}…`);
  const raw = masked.split(/\s+/).filter(Boolean);
  const tokens = [];
  for (let i = 0; i < raw.length; i++) {
    const [, pre, core, post] = PUNCT.exec(raw[i]);
    // eslint-disable-next-line no-control-regex -- \u0001 is the mask this function puts round code spans (above)
    const code = /^\u0001(\d+)\u0001$/.exec(core);
    if (code) {
      const c = codes[Number(code[1])];
      const row = CODES.get(c);
      if (!row) throw new Error(`code span \`${c}\` has no spoken form in spoken-words.json — add it, do not guess`);
      tokens.push({ display: pre + row.display + post, spoken: pre + row.spoken + post, sub: true, rule: row.script });
      continue;
    }
    if (core.includes("\u0001")) {
      // eslint-disable-next-line no-control-regex -- the same mask
      const shown = raw[i].replace(/\u0001(\d+)\u0001/g, (_, n) => "`" + codes[Number(n)] + "`");
      throw new Error(`a code span is glued to other text in "${shown}" — put a space around it`);
    }
    if (!HAS_SPOKEN.test(raw[i])) {
      throw new Error(`"${raw[i]}" has no letter or digit, so it cannot be timed as a caption word (it used to fail only AFTER the paid call) — reword it in SCRIPT.md (e.g. "and" for "&", a comma for a dash)`);
    }
    // phrases: this word and the next ones, compared without punctuation (only the last may carry trailing punctuation)
    const phrase = PHRASES.find((p) => {
      if (pre || i + p.parts.length > raw.length) return false;
      return p.parts.every((part, k) => {
        const m = PUNCT.exec(raw[i + k]);
        const lastOk = k === p.parts.length - 1 || !m[3];
        return m[2] === part && !m[1] && lastOk;
      });
    });
    if (phrase) {
      const last = PUNCT.exec(raw[i + phrase.parts.length - 1]);
      tokens.push({ display: phrase.display + last[3], spoken: phrase.spoken + last[3], sub: true, rule: phrase.script });
      i += phrase.parts.length - 1;
      continue;
    }
    // a near-miss of a phrase ("Slash dashboard", "slash dashboard's", "slash, dashboard") would be sent half-substituted
    const nearPhrase = PHRASES.find((p) => {
      if (i + p.parts.length > raw.length) return false;
      return p.parts.every((part, k) => (k < p.parts.length - 1 ? loose(raw[i + k]) === loose(part) : loose(raw[i + k]).startsWith(loose(part))));
    });
    if (nearPhrase) {
      const seen = raw.slice(i, i + nearPhrase.parts.length).join(" ");
      throw new Error(`"${seen}" is a variant of the table phrase "${nearPhrase.script}" but not an exact match — add it to spoken-words.json or write it exactly; not guessing`);
    }
    const row = scopedWord(core, scope) ?? WORDS.get(core);
    if (!row) {
      const near = WORD_INSIDE.find((x) => x.re.test(raw[i]));
      if (near) {
        throw new Error(`"${raw[i]}" contains the table word "${near.w}" but is not an exact match, so it would be sent without its spoken form — add it to spoken-words.json or reword it; not guessing`);
      }
    }
    if (row) tokens.push({ display: pre + row.display + post, spoken: pre + row.spoken + post, sub: row.display !== row.spoken, rule: row.script });
    else tokens.push({ display: raw[i], spoken: raw[i], sub: false });
  }
  return tokens;
};

/**
 * The text sent to the voice, plus where each caption word sits in it.
 * → { text, displayText, tokens: [{ display, spoken, sub, from, to }] } (from/to = UTF-16 offsets into text)
 */
export const spokenScene = (sceneText, scope = null) => {
  const tokens = tokenize(sceneText, scope);
  let text = "";
  const placed = tokens.map((t, k) => {
    if (k) text += " ";
    const from = text.length;
    text += t.spoken;
    return { ...t, from, to: text.length };
  });
  return { text, displayText: tokens.map((t) => t.display).join(" "), tokens: placed };
};

/** The script's scope key: "<episode folder>/<file>" ("example/SCRIPT.md"). */
export const scriptKeyOf = (p = SCRIPT_PATH) => p.split("\\").join("/").split("/").slice(-2).join("/");
/** Every scene, ready for the voice and the timeline. Each scene's scope is "<scriptKey>#<id>" (scoped table rows). */
export const episodeScenes = (md = readScript(), scriptKey = scriptKeyOf()) =>
  parseScenes(md).map((s) => {
    const sp = spokenScene(s.text, `${scriptKey}#${s.id}`);
    return { id: s.id, title: s.title, scriptText: s.text, ...sp, words: sp.tokens.length, characters: [...sp.text].length };
  });

// ---------- the merge: ElevenLabs character alignment → caption words ----------
const SPOKEN_CHAR = /[\p{L}\p{N}]/u;

/**
 * alignment = { characters[], character_start_times_seconds[], character_end_times_seconds[] } for exactly `text`.
 * Each caption word gets the START of its first spoken letter/digit and the END of its last one (punctuation and the
 * pause after it are not part of the word). "Next J S" → one word "Next.js".
 * → { words: [{ text, start, end }] } — the kit's caption format, seconds.
 */
export const mergeAlignment = (scene, alignment) => {
  const chars = alignment?.characters, st = alignment?.character_start_times_seconds, en = alignment?.character_end_times_seconds;
  if (!Array.isArray(chars) || !Array.isArray(st) || !Array.isArray(en) || chars.length !== st.length || chars.length !== en.length) {
    throw new Error("alignment is missing or its three arrays differ in length");
  }
  // offsets: alignment chars are single characters of the sent text; map them back by position
  const joined = chars.join("");
  if (joined !== scene.text) {
    const at = [...joined].findIndex((c, k) => c !== [...scene.text][k]);
    throw new Error(`alignment text differs from the text that was sent (first difference at character ${at}); not guessing a mapping`);
  }
  const offs = [];
  let o = 0;
  for (const c of chars) {
    offs.push(o);
    o += c.length;
  }
  const words = scene.tokens.map((t) => {
    const idx = [];
    for (let k = 0; k < chars.length; k++) if (offs[k] >= t.from && offs[k] < t.to && SPOKEN_CHAR.test(chars[k])) idx.push(k);
    if (!idx.length) throw new Error(`no spoken character for caption word "${t.display}"`);
    const start = st[idx[0]], end = en[idx[idx.length - 1]];
    if (!(Number.isFinite(start) && Number.isFinite(end) && end >= start)) throw new Error(`bad times for "${t.display}"`);
    return { text: t.display, start: round3(start), end: round3(end) };
  });
  for (let k = 1; k < words.length; k++) {
    if (words[k].start < words[k - 1].start) throw new Error(`caption words out of order at "${words[k].text}"`);
  }
  return { words };
};
const round3 = (v) => Math.round(v * 1000) / 1000;
