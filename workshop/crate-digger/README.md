# Crate Digger in Workshop

The web app and its save, folder, and stem helpers are based on [Crate Digger](https://github.com/kevinoneill571-ux/crate-digger/tree/fcf23ad). Their source and AGPL-3.0 license are included here. Workshop's host runs them via the Electron runtime in the installed Crate-Digger Mac app, or a system Node.js 22+ installation. The standalone Crate Digger interface does not launch.

Dig uses the same search sources, trim controls, crate and WAV export as Crate Digger. Archive access depends on the source. Stem separation uses Crate Digger's existing mix[flow] integration.

The **Create Audio Clip** action uses Crate Digger's WAV renderer, stages the selection in Workshop's temporary session directory, and registers it as a Clip Library audio file. The Workshop app removes session files on a normal quit. Explicit WAV exports use Crate Digger's regular export controls.
