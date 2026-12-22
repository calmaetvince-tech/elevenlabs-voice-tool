// Nothing here is spent and no real key is read: the tests use --mock, or a fake key and a server on this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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

// A server on this machine that stands in for the API. The key is fake, and with no PATH the tool cannot run `reg`,
// so a real key saved in Windows is never read here.
const FAKE_KEY = "sk_" + "0".repeat(24);
// The fake speech answer gives every character 50 ms, so the right caption times are known exactly.
const speech = (text, n) => ({
  audio_base64: Buffer.from(`paid audio ${n}`).toString("base64"),
  alignment: {
    characters: [...text],
    character_start_times_seconds: [...text].map((_, i) => i * 0.05),
    character_end_times_seconds: [...text].map((_, i) => (i + 1) * 0.05),
  },
});
const previews = (n) => ({ previews: [1, 2, 3].map((i) => ({ generated_voice_id: `v${i}`, audio_base_64: Buffer.from(`paid audio ${n}`).toString("base64"), duration_secs: 1 })) });
/** account(paid) → the subscription answer; answer(req, res, body, paid) → true if it answered a paid request itself. */
const withServer = async (t, { account = () => ({ character_count: 0, character_limit: 100000 }), answer = () => false, env: more = {}, onOutput = () => {} } = {}) => {
  const paid = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") return res.end(JSON.stringify({ tier: "fake", status: "active", ...account(paid) }));
      const body = JSON.parse(raw);
      paid.push(body);
      if (answer(req, res, body, paid)) return;
      res.end(JSON.stringify(req.url.includes("/design") ? previews(paid.length) : speech(body.text, paid.length)));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: "", SystemRoot: process.env.SystemRoot, ELEVENLABS_API_KEY: FAKE_KEY, ELEVENLABS_API_BASE: `http://127.0.0.1:${server.address().port}`, ...more };
  const run = (...args) => new Promise((ok) => {
    let text = "";
    const p = spawn(process.execPath, [path.join(here, "elevenlabs.mjs"), ...args], { cwd: dir, env });
    p.stdout.on("data", (d) => { text += d; onOutput(p, text); });
    p.stderr.on("data", (d) => (text += d));
    p.on("close", (code) => ok({ code, text }));
  });
  const out = path.join(dir, "out");
  const speak = (...more) => run("speak", "--scene", "all", "--voice", "VOICE00000", "--out", out, ...more);
  const say = (...more) => run("say", "--text", "One two three.", "--voice", "VOICE00000", "--label", "a", "--out", out, ...more);
  const design = (...more) => run("design", "--description", "A calm, warm narrator.", "--text", "A line to read aloud. ".repeat(6), "--out", out, ...more);
  return { dir, out, env, paid, run, speak, say, design };
};
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");

test("an option the command does not have stops the run before any request", async (t) => {
  const s = await withServer(t);
  const line = ["say", "--text", "Hello there.", "--voice", "VOICE00000", "--label", "a", "--out", path.join(s.dir, "o"), "--yes"];
  for (const extra of [["--mock", "fixture.json"], ["--stabilty", "0.1"]]) {
    const r = await s.run(...line, ...extra);
    assert.notEqual(r.code, 0);
    assert.ok(r.text.includes(extra[0]), "the message names the option");
  }
  assert.deepEqual(s.paid, []);
});

test("design does not replace earlier previews without --overwrite", async (t) => {
  const s = await withServer(t);
  const out = path.join(s.dir, "previews");
  const design = (...more) => s.run("design", "--description", "A calm, warm narrator.", "--text", "A line to read aloud. ".repeat(6), "--out", out, "--yes", ...more);
  assert.equal((await design()).code, 0);
  const first = fs.readFileSync(path.join(out, "design-1.mp3"), "utf8");
  assert.notEqual((await design()).code, 0);
  assert.equal(s.paid.length, 1, "refused before paying");
  assert.equal(fs.readFileSync(path.join(out, "design-1.mp3"), "utf8"), first);
  assert.equal((await design("--overwrite")).code, 0);
  assert.notEqual(fs.readFileSync(path.join(out, "design-1.mp3"), "utf8"), first);
});

test("a scene that would be dropped without a word stops the run", (t) => {
  const dropped = {
    "a heading that is nearly right": "## S1 — One\n\nHello there.\n\n## S02 — Two\n\nHello again.\n",
    "no scenes at all": "# Title\n\nHello there.\n",
    "text after a rule, with another scene below it": "## S01 — One\n\nHello there.\n\n---\n\nLost words.\n\n## S02 — Two\n\nHello again.\n",
  };
  for (const [name, script] of Object.entries(dropped)) {
    assert.notEqual(setup(t, script).run("elevenlabs.mjs", "estimate", "--offline").code, 0, name);
  }
  const notes = "## S01 — One\n\nHello there.\n\n---\n\nNotes at the end are fine.\n";
  assert.equal(setup(t, notes).run("elevenlabs.mjs", "estimate", "--offline").code, 0);
});

test("an empty value or a broken fixture never turns into a paid request", async (t) => {
  const s = await withServer(t);
  const nothing = path.join(s.dir, "null.json");
  fs.writeFileSync(nothing, "null");
  for (const r of [
    await s.speak("--yes", "--mock", ""),
    await s.speak("--yes", "--mock", nothing),
    await s.speak("--yes", "--stability", ""),
    await s.say("--yes", "--stability", " "),
    await s.say("--yes", "--speed", "fast"),
    await s.design("--yes", "--seed", "abc"),
  ]) assert.notEqual(r.code, 0);
  assert.deepEqual(s.paid, []);
});

test("a folder that cannot be used stops the run before any request", async (t) => {
  const s = await withServer(t);
  fs.writeFileSync(path.join(s.dir, "file"), "");
  const bad = path.join(s.dir, "file", "out"); // a folder inside a file cannot be made on any system
  for (const command of [s.speak, s.say, s.design]) {
    const r = await command("--yes", "--out", bad);
    assert.notEqual(r.code, 0);
    assert.match(r.text, /nothing was sent/);
  }
  assert.deepEqual(s.paid, []);
});

test("paid audio is kept elsewhere if its folder disappears during the request", async (t) => {
  for (const command of ["speak", "say", "design"]) {
    const s = await withServer(t, { answer: () => { fs.rmSync(s.out, { recursive: true, force: true }); return false; } });
    const r = await s[command]("--yes");
    assert.notEqual(r.code, 0);
    const kept = [...r.text.matchAll(/[^\s,:]*(?::[^\s,]*)?\.recovered-[\w-]+\.mp3/g)].map((m) => m[0]);
    assert.ok(kept.length >= 1, `${command} names the file: ${r.text}`);
    for (const file of kept) {
      assert.match(fs.readFileSync(file, "utf8"), /^paid audio/);
      fs.rmSync(file);
    }
    for (const m of r.text.matchAll(/[^\s,:]*(?::[^\s,]*)?\.recovered-[\w-]+\.json/g)) fs.rmSync(m[0], { force: true });
  }
});

test("design treats Voice and voice as the same label", async (t) => {
  const s = await withServer(t);
  assert.equal((await s.design("--yes", "--label", "voice")).code, 0);
  assert.notEqual((await s.design("--yes", "--label", "Voice")).code, 0); // on Windows these are the same files
  assert.equal(s.paid.length, 1);
  assert.equal(read(s.out, "voice-1.mp3"), "paid audio 1");
});

test("design fails out loud when a paid answer has no audio, and keeps the rest", async (t) => {
  for (const [name, list] of [["none", []], ["one empty", [{ generated_voice_id: "v1", audio_base_64: "" }, { generated_voice_id: "v2", audio_base_64: "aGk=" }]]]) {
    const s = await withServer(t, { answer: (req, res) => { res.end(JSON.stringify({ previews: list })); return true; } });
    const r = await s.design("--yes");
    assert.notEqual(r.code, 0, name);
    assert.match(r.text, /WAS BILLED/);
    assert.deepEqual(mp3s(s.out), list.length ? ["design-2.mp3"] : []);
    assert.ok(fs.existsSync(path.join(s.out, "design.json")));
  }
});

test("a connection that breaks after sending says the request may have been billed, and is not retried", async (t) => {
  const breaks = {
    "before the answer": (req) => req.socket.destroy(),
    "in the middle of the answer": (req, res) => { res.writeHead(200, { "content-length": 1000 }); res.write("{"); setTimeout(() => req.socket.destroy(), 50); },
  };
  for (const [name, cut] of Object.entries(breaks)) {
    for (const command of ["speak", "say", "design"]) {
      const s = await withServer(t, { answer: (req, res) => { cut(req, res); return true; } });
      const r = await s[command]("--yes");
      assert.notEqual(r.code, 0);
      assert.match(r.text, /MAY HAVE BEEN BILLED/, `${command}, ${name}`);
      assert.match(r.text, /recorded/, `${command} reads the account, ${name}`);
      assert.equal(s.paid.length, 1);
    }
  }
});

test("text that is not inside a scene stops the run, however its heading is written", (t) => {
  const second = "\n\nHello there.\n\n## S02 — Two\n\nHello again.\n";
  for (const first of ["## Scene 1 — One", " ## S01 — One", "**S01 — One**", "S01 — One", "## Intro", "## S01: One", "# S01 — One", "## **S01** — One"]) {
    assert.notEqual(setup(t, first + second).run("elevenlabs.mjs", "estimate", "--offline").code, 0, first);
    const last = `## S01 — One\n\nHello there.\n\n${first.replace("01", "02")}\n\nHello again.\n`;
    assert.notEqual(setup(t, last).run("elevenlabs.mjs", "estimate", "--offline").code, 0, `${first}, as the second scene`);
  }
  const afterRule = "## S01 — One\n\nHello there.\n\n---\n\n## Scene 2 — Two\n\nHello again.\n"; // not closing notes: a scene
  assert.notEqual(setup(t, afterRule).run("elevenlabs.mjs", "estimate", "--offline").code, 0, "a scene after the rule");
  const bom = setup(t, "\uFEFF## S01 — One" + second).run("elevenlabs.mjs", "estimate", "--offline"); // Windows editors add this mark
  assert.equal(bom.code, 0);
  assert.match(bom.text, /^S01 /m);
});

test("captions are never built from the timings of another take", async (t) => {
  const s = await withServer(t);
  assert.equal((await s.speak("--yes")).code, 0);
  assert.equal((await s.run("words", "--scene", "all", "--out", s.out)).code, 0);
  fs.writeFileSync(path.join(s.out, "S01.mp3"), "another take");
  const r = await s.run("words", "--scene", "S01", "--out", s.out);
  assert.notEqual(r.code, 0);
  assert.match(r.text, /not the audio/);
});

test("when a new take has no usable timings, the old captions do not stay beside it", async (t) => {
  for (const [command, file] of [["speak", "S01"], ["say", "a"]]) {
    let broken = false;
    const s = await withServer(t, { answer: (req, res, body, paid) => { if (broken) res.end(JSON.stringify({ ...speech(body.text, paid.length), alignment: null })); return broken; } });
    assert.equal((await s[command]("--yes")).code, 0);
    broken = true;
    const r = await s[command]("--yes", "--overwrite");
    assert.notEqual(r.code, 0);
    assert.match(r.text, /WAS BILLED/);
    assert.equal(read(s.out, `${file}.mp3`), `paid audio ${s.paid.length}`);
    assert.ok(!fs.existsSync(path.join(s.out, `${file}.words.json`)));
  }
});

test("a paid run saves the audio and captions with the exact times, and no key", async (t) => {
  const s = await withServer(t);
  const spoken = await s.speak("--yes");
  assert.equal(spoken.code, 0, spoken.text);
  assert.deepEqual(s.paid.map((b) => b.text), episodeScenes().map((x) => x.text));
  assert.deepEqual(["S01.mp3", "S02.mp3"].map((f) => read(s.out, f)), ["paid audio 1", "paid audio 2"]);
  const said = await s.say("--yes");
  assert.equal(said.code, 0, said.text);
  assert.equal(read(s.out, "a.mp3"), "paid audio 3");
  const words = JSON.parse(read(s.out, "a.words.json")).words.map((w) => [w.text, Math.round(w.start * 1000), Math.round(w.end * 1000)]);
  assert.deepEqual(words, [["One", 0, 150], ["two", 200, 350], ["three.", 400, 650]]);
  for (const f of fs.readdirSync(s.out)) assert.ok(!read(s.out, f).includes(FAKE_KEY), f);
  assert.ok(!(spoken.text + said.text).includes(FAKE_KEY));
});

test("no paid command sends anything without --yes, or when the balance is unknown or too low", async (t) => {
  for (const command of ["speak", "say", "design"]) {
    const normal = await withServer(t);
    const r = await normal[command]();
    assert.notEqual(r.code, 0);
    assert.match(r.text, /WILL SPEND/);
    for (const [name, account] of [["unknown", {}], ["too low", { character_count: 99999, character_limit: 100000 }]]) {
      const s = await withServer(t, { account: () => account });
      assert.notEqual((await s[command]("--yes")).code, 0, `${command}, ${name}`);
      normal.paid.push(...s.paid);
    }
    assert.deepEqual(normal.paid, [], command);
  }
});

test("say does not replace a paid take without --overwrite", async (t) => {
  const s = await withServer(t);
  assert.equal((await s.say("--yes")).code, 0);
  assert.notEqual((await s.say("--yes")).code, 0);
  assert.equal(s.paid.length, 1);
  assert.equal(read(s.out, "a.mp3"), "paid audio 1");
});

test("speak stops before the next scene when the account records more than was quoted", async (t) => {
  const s = await withServer(t, { account: (paid) => ({ character_count: paid.length * 5000, character_limit: 100000 }) });
  const r = await s.speak("--yes", "--no-context");
  assert.notEqual(r.code, 0);
  assert.match(r.text, /STOPPED/);
  assert.equal(s.paid.length, 1);
});

test("a redirect is not followed, so the key goes nowhere else", async (t) => {
  const s = await withServer(t, { answer: (req, res, body, paid) => { if (paid.length > 1) return false; res.writeHead(307, { location: "/elsewhere" }); res.end(); return true; } });
  assert.notEqual((await s.say("--yes")).code, 0);
  assert.equal(s.paid.length, 1);
});

test("if the old captions cannot be removed, the message still says it was billed and where the audio is", async (t) => {
  for (const [command, file] of [["speak", "S01"], ["say", "a"]]) {
    const s = await withServer(t);
    fs.mkdirSync(path.join(s.out, `${file}.words.json`, "x"), { recursive: true }); // cannot be replaced or removed, like a file open elsewhere
    const r = await s[command]("--yes", "--overwrite");
    assert.notEqual(r.code, 0);
    assert.match(r.text, /WAS BILLED/);
    assert.ok(r.text.includes(`${file}.mp3`));
    assert.match(r.text, /do NOT fit/);
    assert.equal(read(s.out, `${file}.mp3`), "paid audio 1");
  }
});

test("synthetic audio never replaces a take that is not synthetic, even with --overwrite", (t) => {
  const s = setup(t);
  s.run("make-mock-fixture.mjs", s.fixture);
  assert.equal(s.speak("--yes").code, 0);
  assert.equal(s.speak("--yes", "--overwrite").code, 0); // over its own synthetic files: fine, the demo does this
  fs.rmSync(path.join(s.out, "S01.alignment.json"));
  fs.writeFileSync(path.join(s.out, "S01.mp3"), "a take I paid for");
  assert.notEqual(s.speak("--yes", "--overwrite").code, 0);
  assert.equal(read(s.out, "S01.mp3"), "a take I paid for");
});

test("audio that cannot take its normal name is kept under a recovered name", async (t) => {
  for (const [command, file] of [["speak", "S01"], ["say", "a"]]) {
    const s = await withServer(t);
    fs.mkdirSync(path.join(s.out, `${file}.mp3`), { recursive: true }); // a folder in the way: the rename fails on every system
    const r = await s[command]("--yes", "--overwrite");
    assert.notEqual(r.code, 0);
    const kept = fs.readdirSync(s.out).filter((f) => f.startsWith(`${file}.recovered-`) && f.endsWith(".mp3"));
    assert.equal(kept.length, 1);
    assert.equal(read(s.out, kept[0]), "paid audio 1");
    assert.ok(r.text.includes(kept[0]), "the message names the file");
  }
});

test("two runs of the same recording at once: only one pays", async (t) => {
  for (const command of ["speak", "say", "design"]) {
    const s = await withServer(t, { answer: (req, res, body, paid) => { const n = paid.length; setTimeout(() => res.end(JSON.stringify(req.url.includes("/design") ? previews(n) : speech(body.text, n))), 1500); return true; } });
    const both = await Promise.all([s[command]("--yes", ...(command === "speak" ? ["--scene", "S01"] : [])), s[command]("--yes", ...(command === "speak" ? ["--scene", "S01"] : []))]);
    assert.deepEqual(both.map((r) => r.code === 0).sort(), [false, true], command);
    assert.equal(s.paid.length, 1, command);
    assert.match(both.find((r) => r.code !== 0).text, /nothing was sent/);
    assert.deepEqual(fs.readdirSync(s.out).filter((f) => f.endsWith(".lock")), []);
  }
});

test("a lock left by a run that is gone does not block the next one", async (t) => {
  const s = await withServer(t);
  fs.mkdirSync(s.out);
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(path.join(s.out, ".a.lock"), String(gone));
  assert.equal((await s.say("--yes")).code, 0);
});

test("two runs that find the same lock of a dead run: only one takes it over and pays", async (t) => {
  // slows down removing the lock, so that both runs have seen the dead one before either replaces it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const slow = (ms) => {
    const file = path.join(dir, `slow-${ms}.mjs`);
    fs.writeFileSync(file, `import fs from "node:fs"; const rm = fs.rmSync; let first = true; fs.rmSync = (f, o) => { if (first && String(f).endsWith(".a.lock")) { first = false; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); } return rm(f, o); };`);
    return `--import ${pathToFileURL(file).href}`;
  };
  const s = await withServer(t, { answer: (req, res, body, paid) => { const n = paid.length; setTimeout(() => res.end(JSON.stringify(speech(body.text, n))), 2000); return true; } });
  fs.mkdirSync(s.out);
  fs.writeFileSync(path.join(s.out, ".a.lock"), String(spawnSync(process.execPath, ["-e", ""]).pid));
  const both = await Promise.all([500, 1200].map((ms) => {
    s.env.NODE_OPTIONS = slow(ms); // read when the run starts, so each run gets its own
    return s.say("--yes");
  }));
  assert.equal(s.paid.length, 1);
  assert.deepEqual(both.map((r) => r.code === 0).sort(), [false, true]);
  assert.deepEqual(fs.readdirSync(s.out).filter((f) => f.includes(".lock")), []);
});

test("a script with many scenes runs without warnings", (t) => {
  const s = setup(t, Array.from({ length: 14 }, (_, i) => `## S${String(i + 1).padStart(2, "0")} — Part\n\nHello there.\n`).join("\n"));
  assert.equal(s.run("make-mock-fixture.mjs", s.fixture).code, 0);
  const r = s.speak("--yes");
  assert.equal(r.code, 0, r.text);
  assert.equal(mp3s(s.out).length, 14);
  assert.doesNotMatch(r.text, /Warning/);
});

test("if the output is closed or the run is asked to stop, the scene being paid for is still saved and no other starts", async (t) => {
  // Windows cannot send a real Ctrl+C to one process, so a preloaded file raises the same event right after the request
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, "stop.mjs");
  fs.writeFileSync(preload, `const f = globalThis.fetch; globalThis.fetch = (u, o) => { if (o.method === "POST") setTimeout(() => process.emit("SIGINT", "SIGINT"), 50); return f(u, o); };`);
  const cases = {
    "stop signal": { env: { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` } },
    "closed output": { onOutput: (p, text) => { if (text.includes("WILL SPEND")) p.stdout.destroy(); } },
  };
  for (const [name, options] of Object.entries(cases)) {
    const s = await withServer(t, { ...options, answer: (req, res, body, paid) => { const n = paid.length; setTimeout(() => res.end(JSON.stringify(speech(body.text, n))), 300); return true; } });
    const r = await s.speak("--yes");
    assert.notEqual(r.code, 0, name);
    assert.ok(s.paid.length <= 1, `${name}: ${s.paid.length} paid`);
    assert.equal(mp3s(s.out).length, s.paid.length, `${name}: every paid scene is saved`);
    if (name === "stop signal") assert.equal(s.paid.length, 1);
  }
});
