// How the last recording's save ended. Module state, because the save finishes after the
// turn ends or the room unmounts, and the notice has to outlive both.

export interface RecordingNotice {
  id: number;
  ok: boolean;
  text: string;
}

let current: RecordingNotice | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function showRecordingNotice(ok: boolean, text: string): void {
  current = { id: nextId++, ok, text };
  emit();
}

export function dismissRecordingNotice(id: number): void {
  if (current?.id !== id) return;
  current = null;
  emit();
}

export function readRecordingNotice(): RecordingNotice | null {
  return current;
}

export function readInitialRecordingNotice(): RecordingNotice | null {
  return null;
}

export function subscribeRecordingNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
