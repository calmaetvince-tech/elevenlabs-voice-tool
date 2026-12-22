# elevenlabs-voice-tool

A command-line tool that turns a Markdown script into narration with ElevenLabs, and gives you captions with a start and end time for every word.

I built it with Claude Code, because every take costs characters. It shows you the cost first, and it sends nothing until you add `--yes`.

![Terminal: without --yes the tool prints the cost and refuses. With --yes it saves the audio and the timed captions.](images/voice-run.png)

*Output of the offline demo, shortened. The audio is silent and the balance is made up.*

## How it works

![Five steps: read the script, check every word, show the cost, record, time the captions](images/voice-flow.png)

1. It reads the scenes from a Markdown file.
2. It looks up words that are written one way and said another. `app/page.tsx` is spoken as "app slash page dot T S X", but the caption still shows `app/page.tsx`. A code term that is missing from the list stops the run before you pay for it.
3. It prints how many characters it will send and what is left on your account.
4. After `--yes` it records one scene at a time. The audio is saved before anything else is checked, so a later error can't lose a take you paid for.
5. It turns the character times from ElevenLabs into word times, in a small JSON file per scene.

## Try it without an account

You need Node 24. There is nothing to install.

```
npm run demo
```

This runs the whole process offline, with silent audio and invented timings, and writes the files to `demo/`.

## Use it with your own voice

Set `ELEVENLABS_API_KEY` as an environment variable, then:

```
node elevenlabs.mjs voices
node elevenlabs.mjs estimate
node elevenlabs.mjs speak --scene S01 --voice <voice_id> --yes
```

The script is `example/SCRIPT.md`. To use another one, set `VOICE_SCRIPT` to its path. The spoken forms are in `spoken-words.json`. All the options are listed at the top of `elevenlabs.mjs`.

## What it won't do

- Spend without `--yes`. If the characters might not fit your balance, it stops, and you need a separate option to go on.
- Replace a take you already paid for, unless you add `--overwrite`.
- Print your API key or write it to a file. It shows only the last four characters.
- Retry a paid request by itself.
- Guess what you meant. A misspelled option, or a heading that is nearly a scene, stops the run before anything is sent.

## Tests

```
npm test
```

Eleven tests cover the caption timing, the `--yes` rule, the balance check, overwriting, keeping paid audio, unknown options, scenes that would be skipped, and hiding the key on screen. They run offline and cost nothing. I checked each one by breaking the rule it guards and making sure it failed.

I have run it on Windows only.
