#!/usr/bin/env node
/* global Buffer, console, process */ // Node globals
// Builds a SYNTHETIC ElevenLabs "with-timestamps" response for every scene of the script, for
//   node elevenlabs.mjs speak --scene all --voice MOCKVOICE00 --mock <fixture.json> --out <scratch dir> --yes
// so the whole pipeline (text → alignment → caption words → files) runs offline, with no key and no network.
//
//   node make-mock-fixture.mjs <fixture.json>
//
// Nothing here is a real voice: the audio is valid but SILENT MP3 (MPEG-1 Layer III, 48 kHz, 32 kb/s, mono, every
// frame empty) as long as the synthetic timings, so ffprobe reads a real duration; the timings are made up from the
// characters (letters 55 ms, spaces 30 ms, a comma 220 ms, a full stop 380 ms). The shape is the documented one:
// { audio_base64, alignment {characters, character_start_times_seconds, character_end_times_seconds}, normalized_alignment }.
// normalized_alignment is deliberately DIFFERENT (lower-cased) so a test shows the tool merges on `alignment`.
import fs from "node:fs";
import path from "node:path";
import { episodeScenes } from "./script-text.mjs";

const out = process.argv[2];
if (!out) {
  console.error("usage: node make-mock-fixture.mjs <fixture.json>");
  process.exit(2);
}

const dur = (c) => (/[\p{L}\p{N}]/u.test(c) ? 0.055 : c === " " ? 0.03 : c === "," ? 0.22 : /[.?!]/.test(c) ? 0.38 : 0.05);
const LEAD = 0.12, TAIL = 0.3;

// one silent MPEG-1 Layer III frame: 48 kHz, 32 kb/s, mono → exactly 144·32000/48000 = 96 bytes, 1152 samples = 24 ms
const FRAME = Buffer.alloc(96);
FRAME.set([0xff, 0xfb, 0x14, 0xc0]); // sync · MPEG-1 · Layer III · no CRC | 32 kb/s · 48 kHz · no pad | mono
const silentMp3 = (seconds) => Buffer.concat(Array.from({ length: Math.ceil(seconds / 0.024) }, () => FRAME));

const responses = {};
for (const s of episodeScenes()) {
  const characters = [...s.text];
  const start = [], end = [];
  let t = LEAD;
  for (const c of characters) {
    start.push(Math.round(t * 1000) / 1000);
    t += dur(c);
    end.push(Math.round(t * 1000) / 1000);
  }
  const alignment = { characters, character_start_times_seconds: start, character_end_times_seconds: end };
  responses[s.id] = {
    audio_base64: silentMp3(t + TAIL).toString("base64"),
    alignment,
    normalized_alignment: { ...alignment, characters: characters.map((c) => c.toLowerCase()) },
  };
}
const fixture = {
  synthetic: true,
  note: "SYNTHETIC — made by make-mock-fixture.mjs. Silent audio, invented timings. Never a real take.",
  subscription: { tier: "mock", status: "mock", character_count: 1200, character_limit: 100000 },
  responses,
};
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify(fixture));
console.log(`wrote ${out}: ${Object.keys(responses).length} synthetic scene responses`);
