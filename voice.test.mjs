// Everything here runs with --mock: no key is read, no network is used, nothing is spent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { episodeScenes } from "./script-text.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const setup = (t, script) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.VOICE_SCRIPT;
  if (script) {
    env.VOICE_SCRIPT = path.join(dir, "SCRIPT.md");
    fs.writeFileSync(env.VOICE_SCRIPT, script);
  }
  const run = (file, ...args) => {
    const r = spawnSync(process.execPath, [path.join(here, file), ...args], { cwd: dir, env, encoding: "utf8" });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const fixture = path.join(dir, "fixture.json"), out = path.join(dir, "out");
  const speak = (...more) => run("elevenlabs.mjs", "speak", "--scene", "all", "--voice", "MOCKVOICE00", "--mock", fixture, "--out", out, ...more);
  return { dir, run, fixture, out, speak };
};
const mp3s = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")) : []);

test("captions show the script's words, not the spoken spelling, in time order", (t) => {
  const s = setup(t);
  assert.equal(s.run("make-mock-fixture.mjs", s.fixture).code, 0);
  assert.equal(s.speak("--yes").code, 0);
  for (const scene of episodeScenes()) {
    const { words } = JSON.parse(fs.readFileSync(path.join(s.out, `${scene.id}.words.json`), "utf8"));
    assert.equal(words.map((w) => w.text).join(" "), scene.displayText);
    words.forEach((w, i) => assert.ok(w.end >= w.start && (i === 0 || w.start >= words[i - 1].end)));
  }
  const all = fs.readFileSync(path.join(s.out, "S01.words.json"), "utf8");
  assert.ok(all.includes("app/page.tsx") && !all.includes("slash"));
});

test("without --yes it prints the cost, refuses, and writes no audio", (t) => {
  const s = setup(t);
  s.run("make-mock-fixture.mjs", s.fixture);
  const r = s.speak();
  assert.equal(r.code, 2);
  assert.match(r.text, /WILL SPEND/);
  assert.match(r.text, /refusing to spend without --yes/);
  assert.deepEqual(mp3s(s.out), []);
});

test("it refuses when the characters do not fit the balance", (t) => {
  const s = setup(t);
  s.run("make-mock-fixture.mjs", s.fixture);
  const f = JSON.parse(fs.readFileSync(s.fixture, "utf8"));
  f.subscription = { ...f.subscription, character_count: 99990, character_limit: 100000 };
  fs.writeFileSync(s.fixture, JSON.stringify(f));
  assert.notEqual(s.speak("--yes").code, 0);
  assert.deepEqual(mp3s(s.out), []);
});

test("a saved take is not overwritten without --overwrite", (t) => {
  const s = setup(t);
  s.run("make-mock-fixture.mjs", s.fixture);
  s.speak("--yes");
  const file = path.join(s.out, "S01.mp3");
  fs.writeFileSync(file, "a take I paid for");
  assert.notEqual(s.speak("--yes").code, 0);
  assert.equal(fs.readFileSync(file, "utf8"), "a take I paid for");
});

test("synthetic audio cannot land in takes/, where the real audio goes", (t) => {
  const s = setup(t);
  s.run("make-mock-fixture.mjs", s.fixture);
  const takes = path.join(s.dir, "takes");
  assert.notEqual(s.speak("--yes", "--out", takes).code, 0);
  assert.deepEqual(mp3s(takes), []);
});

test("a code span with no spoken form stops the run before anything is sent", (t) => {
  const s = setup(t, "## S01 — One\n\nOpen `lib/db.ts` now.\n");
  const r = s.run("elevenlabs.mjs", "estimate", "--offline");
  assert.notEqual(r.code, 0);
  assert.match(r.text, /no spoken form/);
});

test("anything shaped like an ElevenLabs key is hidden", () => {
  const fake = "sk_" + "a1b2c3d4".repeat(3);
  // in its own process: importing the tool filters everything that process prints, including this report
  const url = pathToFileURL(path.join(here, "elevenlabs.mjs")).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)}); console.log("key ${fake}!"); console.error("key ${fake}!");`], { encoding: "utf8" });
  assert.equal(r.stdout.trim(), "key [REDACTED]!");
  assert.equal(r.stderr.trim(), "key [REDACTED]!");
});

test("audio that cannot take its normal name is kept under a recovered name", (t) => {
  const s = setup(t);
  s.run("make-mock-fixture.mjs", s.fixture);
  fs.mkdirSync(path.join(s.out, "S01.mp3"), { recursive: true }); // a folder in the way: the rename fails on every system
  const r = s.speak("--yes", "--overwrite");
  assert.notEqual(r.code, 0);
  const kept = fs.readdirSync(s.out).filter((f) => /^S01\.recovered-.*\.mp3$/.test(f));
  assert.equal(kept.length, 1);
  const { responses } = JSON.parse(fs.readFileSync(s.fixture, "utf8"));
  assert.deepEqual(fs.readFileSync(path.join(s.out, kept[0])), Buffer.from(responses.S01.audio_base64, "base64"));
  assert.ok(r.text.includes(kept[0]), "the message names the file");
});
