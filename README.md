# Yadlo's Workshop

Yadlo's Workshop is an Apple Silicon macOS workspace for turning band recordings
into shareable video. Open local recordings, select ranges in Studio, and pair a
saved video clip with a saved audio clip in the Clip Library.

- **Merge** saves the pair as one H.264/AAC MP4.
- **Add Effects** opens Visual Flow's native controls. It uses the chosen clip's
  audio and draws live while the preview plays.
- **Post-overlay preview** blends the original picture and the visualizer with
  a wet/dry dial. **Export MP4** records the 1080p composite in real time using
  the source audio.

This build opens local media and keeps the Workshop clip list for the current
window session. The sample shared-library screens and Studio export presets
illustrate workflows for a future shared backend.

## Build the macOS app

Use an Apple Silicon Mac with macOS Command Line Tools, Node 26, npm, Python 3,
Rust, and CMake. From the repository root:

```sh
npm ci
npm run workshop:check
npm run workshop:build
```

The last command writes an ad hoc signed app to
`dist-workshop/Yadlo's Workshop.app`. Open it and select any bundled preset from
**Add Effects → Visual Flow controls** to try the live overlay.

To publish a build to an existing local Desktop shortcut target, first build
as above, then run `python3 workshop/package.py --publish-to <directory>`. The
publisher checks the signed bundle and switches the stable app link atomically.

## Upstream Visual Flow

Yadlo's Workshop uses the native player and renderer from the
[Visual Flow project](https://github.com/openflowfm/visuals). The upstream MIT
license and bundled preset credits are included. The rest of this README
describes the upstream player and its development tools.

---

# visual[flow]

The visuals module of **open[flow]**: a MilkDrop player for the Mac. Open it, let it hear
your music, pick something to play. It draws MilkDrop presets natively on Metal, listens
straight to your DAW (or the whole Mac, or an interface), and keeps time with Ableton Link,
changing presets on the bar. A full-screen output sends the picture to a projector or a
second display.

It's a player, not an editor: the preset editor lives on in this repo as a lab build for
development (see [For developers](#for-developers)).

```
your DAW, the Mac or an input ──> engine (wgpu on Metal) ──> the window and the output
                                      ^
Ableton Link ──> the app (Tauri) <──> its page (React, app/src)
```

## Getting started

### Download

visual[flow] is a signed, notarised disk image for Macs with Apple silicon. There's no
stable release yet (1.0 is planned; see [the plan](docs/milkdrop-engine.md#the-plan-03-to-10)).
Until then, there's the
[latest build](https://github.com/openflowfm/visuals/releases/download/latest/visual-flow-latest_aarch64.dmg),
built from every push to `main`. Open the DMG and drag visual[flow] to
Applications.

It updates itself: it checks on launch, and **visual[flow] › Check for Updates…** checks
now. Nothing installs until you say so.

visual[flow] 1.0 is dark only: it keeps its dark look whether macOS is set to Light or
Dark. An Appearance setting comes in 1.1.

### First run

The first time it opens, a short welcome walks through:

1. **Listen to:** what the visuals hear, with a test beat to see them move without music.
2. **Keep in time with Ableton:** shown when a Link session is on the network; choose how
   often the preset changes on the bar.
3. **The full library:** the app comes with 250 presets; the full Cream of the Crop pack
   (9,795) is one download (about 53 MB, with its thumbnails) that carries on while you play. Later is fine:
   the library offers it too.
4. **Flashing lights:** a photosensitivity warning.
5. **Pick a vibe:** a playlist, or something at random, and it plays.

**visual[flow] › Welcome…** runs it again. **visual[flow] › Credits** lists who made the
presets (the bundled ones are credited in
[`app/src-tauri/presets/starter/CREDITS.md`](app/src-tauri/presets/starter/CREDITS.md)). The
presets are projectM's
[Cream of the Crop](https://github.com/projectM-visualizer/presets-cream-of-the-crop),
curated by ISOSCELES, each by its own author; thank you to projectM and to every preset
author. The full pack downloads from
[openflowfm/visual-presets](https://github.com/openflowfm/visual-presets), which keeps
projectM's LICENSE beside the presets and takes takedown requests as
[issues](https://github.com/openflowfm/visual-presets/issues/new?title=Preset%20takedown);
a removal applies from the next pinned commit, so to new app builds and fresh downloads.

### Listen to your DAW

On macOS 14.4 and later, visual[flow] hears your DAW directly: no driver, no loopback
device, no change to your audio settings. Choose Ableton Live, Logic Pro, Bitwig Studio or
any other running music app, **everything on this Mac**, or a mic or interface. macOS asks
once for permission to hear other apps (System Settings › Privacy & Security › Screen &
System Audio Recording).

Use **Mixer** beside the audio selector, or Audio in Settings, to add a microphone
or interface alongside the main source. Each has its own channel pair and Off
choice. Both drive the visuals; the app does not play either input through your
speakers. [Main audio and microphone](docs/audio-lanes.md) describes the routing.

[`docs/connect-your-daw.md`](docs/connect-your-daw.md) is the full guide: each DAW, the
permission, Link, BlackHole for older macOS, and what to do when the meter doesn't move.

### Link

The app joins your Ableton Link session and **only follows it**: tempo, beat and transport
are never set from here. It can change the preset every beat, every 2 beats, or every 1 to
32 bars, landing exactly on the bar line. Bars count from *the one*, which you can set,
nudge or reset in live mode's Link panel. Turn Link off in Settings › Ableton Link and it
stays off at the next launch until you turn it on again.

### Live mode

Live mode is the show: it plays in the window, and **Go full screen on…** puts the
picture full screen on a display of your choice (remembered for next time), performance effects (strobe, blackout, punch, freeze, mirror, speed, trails…)
with keys, playlists that move on by themselves, and **stay on this one** to hold a
preset. Hold Esc for 3 s, or press ⌘⇧L, to leave it.

### Camera

Open **Camera** from Home or Live to feed your outlines into the playing preset.
Person-only isolation removes the room; separate camera and outline opacity controls
let you hide the photograph while recognizable edges shed trails. Edge steadiness
and curve smoothing reduce jitter. The existing music input, preset library and
fullscreen output keep working. Camera starts off, asks for video permission only
when enabled, and processes images locally. Closing the panel keeps it running;
turning **Enable camera** off releases capture. See [the camera guide](docs/camera-player.md).

### Privacy

visual[flow] has no telemetry and no server: it never sends anything about you or how you
use it. What it hears stays on your Mac; the only things it fetches are updates and the
preset pack.

When something crashes, a report is written on your Mac, in `~/.openflow/visuals/crashes/`
(the last 20 are kept). It holds the app and macOS versions, the chip, the error with its
backtrace and the name of the preset on screen; never audio, your files' paths or your
name or your Mac's (a name shorter than 3 characters is only removed as part of your home
folder's path). Crash reports are off by default. With **Send crash reports** turned on
in Settings (⌘, or the sidebar's Settings row) › Privacy, the app shows you a new one on the next launch, and **Send
report** opens it as a GitHub issue for you to read and submit yourself.

## For developers

### Running it

macOS, with Node (see `.nvmrc`), Rust, the Tauri CLI (`cargo install tauri-cli`) and
`cmake` (Ableton Link is built from source).

```sh
git clone https://github.com/openflowfm/visuals.git
cd visuals
npm ci
npm run app      # the player: app/run.sh runs cargo tauri dev, with the page's vite on $PORT or a free port, against the pinned zen
npm run app:lab  # the lab build: the same with the preset editor
npm run dev      # the player's page in your browser with hot reload, driving the real app headless, plus Storybook on port 6006 with zen's composed in, against the local zen (dev:lab for the editor)
npm run dev:app  # the player's real window with hot reload (app/run.sh), plus the same Storybook, against the local zen (dev:app:lab for the editor)
npm run storybook  # every screen and part, and the whole page, on a fake app, with hot reload, on port 6006 (or $PORT); no app needed
```

The page's UI lives in `app/src/ui/` (`VisualsApp`: the home, live mode, the sheets and
prompts; `app/src/ui/README.md` is its layout), built on the design OS
[zen](https://github.com/satoramoto/zen) through its public package entries
(`@satoramoto/zen`, pinned to a commit in `package.json`), in zen's `visuals` theme pack.
It reaches the app only through the Tauri bridge `app/src/main.tsx` installs
(`app/src/zenBridge.ts`). Storybook shows each screen and part in its important states
(`open[flow]/visuals/…`, next to each part as `<Name>.stories.tsx`) and the whole app as
`main.tsx` renders it (`App`: a launch, a start in live mode, the first run, an update
waiting), over fake apps answering the commands from fixtures made of the starter set's
real presets and thumbnails (`app/src/ui/fixtures/`, `app/src/stories/`), so no story needs
Rust. The toolbar has zen's theme pack, mode and facets, and a Desk menu that swaps the
stand-in for the frosted window between a dark desktop, a light one and Reduce
transparency. `npm run build-storybook` builds it into `storybook-static/`. None of it
reaches the app's build.

`npm run dev` and `npm run dev:app` work on this app and zen together. First they link
node_modules/@satoramoto/zen to your zen checkout (`npm install --no-save "$ZEN_SOURCE"`;
`ZEN_SOURCE` is `~/Code/satoramoto/zen` by default) and set `ZEN_SOURCE` for vite and
Storybook, which then resolve zen to its source (zen's `zen-source` export condition), so
an edit in zen hot-reloads in the app. With no checkout there, or `ZEN_SOURCE=` (empty),
they say so and use the pinned zen. Both then start the Storybooks (`app/dev-zen.sh`):
zen's own launcher (`PREVIEW_LABEL=Zen PREVIEW_PORT=$ZEN_PREVIEW_PORT
STORYBOOK_PORT=$ZEN_STORYBOOK_PORT npm --prefix "$ZEN_SOURCE" run dev`, ports 4191 and
6022 by default) unless a Storybook already answers on `ZEN_STORYBOOK_PORT`, and this
Storybook (on `$STORYBOOK_PORT`, 6006, or a free port) with zen's composed in under "zen".
Then:

- `npm run dev` (`app/dev.sh`) runs the app headless with its dev bridge and vite (on
  `$PORT`), and prints the page's URL (open it in your browser) and Storybook's.
- `npm run dev:app` (`app/run.sh` with `VISUALS_DEV_APP=1`) runs `cargo tauri dev`, the
  real window with hot reload, and prints Storybook's URL.

Ctrl-C stops what they started and nothing else. The link stays afterwards: a plain
`npm install` puts the pinned zen back. Land a zen change as a zen PR first (pin its
branch's sha here meanwhile), then pin zen's merged sha.

The lab build adds the editor: the preset as MilkDrop's stage graph, each stage's picture,
its EEL or HLSL and numbers, and every edit reloading the preset as it plays. It's the
`lab` Cargo feature on `visuals-app` (its commands) and `VITE_LAB=1` for the page
(`npm run app:build-ui:lab` builds that page). It's a tool for working on the engine, not
part of the app people download.

`app/run.sh` runs `cargo tauri dev` (and with it vite and the app) in a process group of
its own, and stops the whole group when it is stopped (Ctrl-C, SIGTERM, hangup) or
whatever started it goes away, so nothing is left running.

### Where things are kept

Everything lives in `~/.openflow/visuals`: the presets folder (`presets/`, where the full
library downloads), the playlists (`playlists.json`), your library data (`library.json`),
and the small files the app remembers its choices in (the audio source, the output
display, the tempo, the effects' settings and brightness, whether Link is on, whether
the welcome has run). The 250 starter presets are bundled
inside the app. The variables below move each of these; `OPENFLOW_HOME` moves the
library data and the small files, not the presets or the playlists.

### Environment variables

| variable | what it does |
|---|---|
| `VISUALS_PRESET=<path>` | start on that preset: absolute, or a path in the pack |
| `VISUALS_LIVE=1` | start in live mode with the output window full screen on a display (when another one can take it; going live in the app never opens it by itself) |
| `VISUALS_VIEW=<view>` | start in `home`, `library` (the home on its library pane), `live` (as `VISUALS_LIVE=1`) or `live-windowed` (live in the main window, no output, as going live from the home does); wins over `VISUALS_LIVE` |
| `VISUALS_DISPLAY=<n>` | the display for the output window, from 0 (otherwise the one chosen last) |
| `VISUALS_LINK=0` | start with Link off (any other value starts it on); without it, Link is on or off as it was left |
| `VISUALS_LINK_EVERY=<bars>` | start with preset changes on the bar on, every that many bars |
| `VISUALS_LINK_LOG=1` | print Link's frame every second, and each change's beat |
| `VISUALS_HEADLESS=1` | keep off the screen: no Dock icon or menu bar, never the active app, and the windows (main and output) drawn beyond every display; with a capture, quit once it is written |
| `VISUALS_CAPTURE=<file.png>`, `VISUALS_CAPTURE_OUTPUT=<file.png>` | save a picture of the main window, or of the output window, after `VISUALS_CAPTURE_AFTER` seconds (8 by default) |
| `VISUALS_FX='[{"kind":"mirror","mode":"quad"}]'` | send those live actions `VISUALS_FX_AFTER` seconds (5 by default) after start |
| `OPENFLOW_HOME=<dir>` | keep the library data and the remembered choices in `<dir>/visuals` instead of `~/.openflow/visuals` |
| `OPENFLOW_VISUALS_PRESETS=<dir>` | the presets folder (also read by the engine's bins) |
| `OPENFLOW_VISUALS_PLAYLISTS=<file>` | the playlists file |
| `OPENFLOW_VISUALS_LIBRARY=<file>` | the library data file (stars, tags, hidden presets) |
| `PORT` | the page's dev port; otherwise a free one |

In a dev run, for captures of the home once it is the inspector view: `VITE_HOME_PANEL=1` or `0` starts with the
inspector (the pane about the preset) open or closed, `VITE_HOME_SIDEBAR=1` or `0` with
the sidebar shown or hidden, and `VITE_HOME_PICK=<path in the pack>` with that preset
picked and shown in the inspector. `AGENTS.md` lists the rest.

At build time, `VISUALS_CHANNEL=latest` makes `latest` the update channel the app follows
until one is chosen in zen's Settings sheet (the Updates choice, `satoramoto/zen` branch
`visuals/update-channel`, arriving with the next zen pin; otherwise `release`), and `VISUALS_BUILD=<n>` is the
build's number; `release.yml` sets both. [`docs/releasing.md`](docs/releasing.md) says
how the channels work and how to cut a release.

### The engine on its own

The engine runs without the app: `cargo run --release -p visuals-engine --bin play --
<folder>` plays a library in a window, and `snapshot`, `check`, `gpucheck`, `explain`,
`record`, `motion`, `stages` and `index` are the other tools (see
[`docs/milkdrop-engine.md`](docs/milkdrop-engine.md) and [`AGENTS.md`](AGENTS.md)).

### Tests and checks

[`AGENTS.md`](AGENTS.md) lists every command and when to run it. In short:
`npm run typecheck`, `npm test` (the page's unit tests), `npm run test:stories` (every
story rendered in headless Chromium), `npm run format:check`,
`npm run app:build-ui` (and `app:build-ui:lab`), `cargo test -p visuals-engine --lib`,
`cargo test -p visuals-app`, `cargo build -p visuals-app --features lab` and
`cargo fmt --all --check`.

### Releases

`.github/workflows/release.yml` builds the Tauri app signed and notarised on macOS. A
`vX.Y.Z-rc.N` or `vX.Y.Z` tag matching `app/src-tauri/tauri.conf.json`'s version opens a
draft release with the disk image and the update bundle; publishing a final `vX.Y.Z`
draft feeds the `release` channel, while an rc tag makes a draft prerelease that no
channel reads. Every push to `main` replaces the `latest` prerelease, always at the same
link, and feeds the `latest` channel. Running the workflow by hand on any
branch builds the same image as a build artifact, without a release. It needs the
signing secrets listed at the top of the file; [`docs/releasing.md`](docs/releasing.md)
says how a release goes out.

## Where the reasoning lives

- [`docs/milkdrop-engine.md`](docs/milkdrop-engine.md): the plan from 0.3 to 1.0 and
  where it stands, then the engine's reference: the app's playlists, live actions and
  effects, Link and the one, the live output, the preset clock, the preset index,
  performance, and what can't match Butterchurn.
- [`docs/connect-your-daw.md`](docs/connect-your-daw.md): the user guide to hearing your
  DAW and keeping time with Link.
- [`app/src-tauri/presets/starter/CREDITS.md`](app/src-tauri/presets/starter/CREDITS.md): who made the bundled presets (also in the app's Credits).
- [`docs/pack.md`](docs/pack.md): the full preset pack the app downloads (projectM's presets
  with their index and thumbnails, kept in openflowfm/visual-presets), and how to build and
  publish it.
- [`docs/design/flow-outlet/intent.md`](docs/design/flow-outlet/intent.md): the product
  intent recorded for the graph editor, now the lab's.
- [`teaser/README.md`](teaser/README.md): the teaser, cut from the engine's own footage.

The old visual[flow] (a Node server, a WebGL2 renderer, its MCP server, stories and
tools) is deleted; the last commit with it is `3bcc202`.
