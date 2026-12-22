# elevenlabs-voice-tool

A command-line tool that turns a Markdown script into narration with ElevenLabs, and gives you captions with a start and end time for every word.

Every recording uses characters from your ElevenLabs balance, so it shows you the cost first and sends nothing until you add `--yes`. Claude Code wrote the code, and other agents reviewed it.

![Terminal: without --yes the tool prints the cost and refuses. With --yes it saves the audio and the timed captions.](images/voice-run.png)

*Output of the offline demo, shortened. The audio is silent and the balance is made up.*

## How it works

![Five steps: read the script, check every word, show the cost, record, time the captions](images/voice-flow.png)

1. It reads the scenes from a Markdown file.
2. It looks up words that are written one way and said another. `app/page.tsx` is spoken as "app slash page dot T S X", but the caption still shows `app/page.tsx`. A code term that is missing from the list stops the run before you pay for it.
3. It prints how many characters it will send and what is left on your account.
4. After `--yes` it records one scene at a time. The audio is saved before anything else is checked. If it can't be saved where you asked, it goes to another file and the error tells you where.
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
- Start another scene after you press Ctrl+C. It saves the one being recorded first.
- Guess what you meant. A misspelled or empty option, or script text that is outside a scene, stops the run before anything is sent.

## When you can still lose a recording

Let a paid run finish. On Windows, a scene that is being recorded can be paid for and lost if:

- you close the window and the scene needs more than about 5 seconds
- you press Ctrl+C a second time, or while PowerShell sends the output to a file or another command
- PowerShell cuts the output short, for example with `Select-Object -First`

Windows ends the program in these cases before it can save. Scenes that were already saved are safe.

## Tests

```
npm test
```

The 32 tests cost nothing. They run offline, or against a stand-in for the API on your own machine, so the paid commands are tested to the end. They cover:

- the `--yes` rule, the balance check and stopping when the account records more characters than the tool quoted
- keeping paid audio when its file cannot be replaced, the folder is gone, the connection breaks or you stop the run
- two runs of the same recording at once
- exact caption times
- script text that would be skipped
- hiding the key

To check the tests themselves, the tool was broken on purpose in 34 places. The tests caught 32. In one of the other two, the broken tool still stopped before a paid request. The other was the check for a read-only folder, which has no test yet.

I have run it on Windows only.
