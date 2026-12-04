// How the last recording's save ended. Module state, because the save finishes after the
// turn ends or the room unmounts, and the notice has to outlive both.

export interface RecordingNotice {
  id: number;
  ok: boolean;
  text: string;
}

export interface RecordingNoticeState {
  notice: RecordingNotice | null;
  // Ranks of the mounted places that show the notice in their own layout; the highest one
  // shows it, and the floating fallback (rank 0) only when none is mounted
  hosts: readonly number[];
}

const INITIAL: RecordingNoticeState = { notice: null, hosts: [] };

let state = INITIAL;
let nextId = 1;
const listeners = new Set<() => void>();

function update(change: Partial<RecordingNoticeState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

export function showRecordingNotice(ok: boolean, text: string): void {
  update({ notice: { id: nextId++, ok, text } });
}

export function dismissRecordingNotice(id: number): void {
  if (state.notice?.id === id) update({ notice: null });
}

export function hostRecordingNotice(rank: number): () => void {
  update({ hosts: [...state.hosts, rank] });
  return () => {
    const index = state.hosts.indexOf(rank);
    if (index !== -1) update({ hosts: state.hosts.filter((_, at) => at !== index) });
  };
}

export function topRecordingNoticeHost({ hosts }: RecordingNoticeState): number {
  return hosts.length === 0 ? 0 : Math.max(...hosts);
}

export function readRecordingNotice(): RecordingNoticeState {
  return state;
}

export function readInitialRecordingNotice(): RecordingNoticeState {
  return INITIAL;
}

export function subscribeRecordingNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
