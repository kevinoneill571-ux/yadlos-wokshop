import { invoke, listen, type UnlistenFn } from './ipc';
import { plural } from './controls';
import type { Change, Lists } from './playlists';

/** `link::Unit`. */
export type Unit = 'bars' | 'beats';

/** `link::Every`: change the preset every `every` bars or beats; 0 is off. */
export interface Every {
  every: number;
  unit: Unit;
}

/** `link::Frame`: Ableton Link and the one, ten times a second as the `link` event. */
export interface Frame {
  /** On the network. Off, the clock still runs at the last tempo. */
  enabled: boolean;
  networkAvailable?: boolean;
  tempo: number;
  peers: number;
  /** Link's start/stop state. A session already playing when we joined reads false. */
  playing: boolean;
  /** Link's session beat: continuous and not aligned to anything musical. */
  beat: number;
  /** Link's phase in the bar, 0 to `quantum`. */
  phase: number;
  quantum: number;
  /** The Link beat the bars are counted from. */
  one: number;
  /** From 1 at the one. */
  bar: number;
  /** From 1 to `quantum`. */
  beatInBar: number;
  /** Beats into the bar counted from the one, 0 to `quantum`. */
  barPhase: number;
  every: Every;
  /** The Link beat of the next change, when changes are on. */
  next: number | null;
  /** `Date.now()` when sampled. */
  at: number;
}

/** An interval the "change preset" picker offers. */
export interface Choice extends Every {
  name: string;
}

/** What the picker offers, in order. */
export const CHOICES: readonly Choice[] = [
  { every: 0, unit: 'bars', name: 'off' },
  { every: 1, unit: 'beats', name: 'every beat' },
  { every: 2, unit: 'beats', name: 'every 2 beats' },
  { every: 1, unit: 'bars', name: 'every bar' },
  { every: 2, unit: 'bars', name: 'every 2 bars' },
  { every: 4, unit: 'bars', name: 'every 4 bars' },
  { every: 8, unit: 'bars', name: 'every 8 bars' },
  { every: 16, unit: 'bars', name: 'every 16 bars' },
  { every: 32, unit: 'bars', name: 'every 32 bars' },
];

const same = (a: Every, b: Every) => a.every === b.every && (a.every === 0 || a.unit === b.unit);

/** The choices, with `current` added first when it is one the picker doesn't offer (set by a controller, say). */
export function choicesFor(current: Every): Choice[] {
  if (CHOICES.some((c) => same(c, current))) return CHOICES.map((c) => (c.every === 0 && current.every === 0 ? { ...c, unit: current.unit } : c));
  return [{ ...current, name: `every ${plural(current.every, current.unit.replace(/s$/, ''))}` }, ...CHOICES];
}

/** Where the bar is now: the last frame run on at its tempo, so the light moves smoothly between frames. */
export function runOn(frame: Frame, now: number): { bar: number; phase: number } {
  const beats = Math.max(0, now - frame.at) * (frame.tempo / 60000);
  const q = frame.quantum;
  const since = frame.bar - 1 + (frame.barPhase + beats) / q;
  const bar = Math.floor(since);
  return { bar: bar + 1, phase: (since - bar) * q };
}

/** Beats until the next change on the beat, run on from the frame; null when changes are off. */
export function beatsToNext(frame: Frame, now: number): number | null {
  if (frame.next === null) return null;
  return frame.next - (frame.beat + Math.max(0, now - frame.at) * (frame.tempo / 60000));
}

/** Whose timing the "change preset" picker shows: the one outside playlists (the welcome's choice, kept), the playing playlist's own, or a live change of it. */
export type TimingSays = { kind: 'outside' } | { kind: 'playlist'; name: string } | { kind: 'changed'; name: string; own: Change };

/** What the picker's timing is, from the deck and the playlists. */
export function timingSays(lists: Lists | null): TimingSays {
  const id = lists?.deck.playlist;
  const list = id ? lists.playlists.find((p) => p.id === id) : undefined;
  if (!lists || !list) return { kind: 'outside' };
  return lists.deck.differs.includes('change') ? { kind: 'changed', name: list.name, own: list.settings.change } : { kind: 'playlist', name: list.name };
}

/** Who the clock follows, in a few words. */
export function statusText(frame: Frame): string {
  if (frame.networkAvailable === false) return 'local clock';
  const who = !frame.enabled ? 'off the network: our own clock' : frame.peers === 0 ? 'no one else in the session: our own clock' : plural(frame.peers, 'peer');
  return frame.playing ? `${who} · playing` : who;
}

export const state = () => invoke<Frame>('link_state');
/** Join or leave the Link session. Visuals never set its tempo or transport. */
export const enable = (on: boolean) => invoke<Frame>('link_enable', { on });
/** "Here is the one": the nearest bar line, or the coming one late in a bar. */
export const setOne = () => invoke<Frame>('link_set_one');
/** Move the one by `beats`. */
export const nudge = (beats: number) => invoke<Frame>('link_nudge', { beats });
/** Back to Link's own bar lines. */
export const resetOne = () => invoke<Frame>('link_reset_one');
/**
 * Change the preset every `every` bars or beats, on the boundary; 0 is off. Turns auto-advance off.
 * With a playlist playing it is a live change of its timing, until another loads or it is put back
 * (`{ kind: 'put_back' }`); with none, it is the timing outside playlists, kept across launches.
 */
export const sync = (every: number, unit: Unit) => invoke<Frame>('link_sync', { every, unit });
export const onFrame = (f: (frame: Frame) => void): Promise<UnlistenFn> => listen<Frame>('link', (e) => f(e.payload));
