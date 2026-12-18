// src/storage/runtimeHistory.ts
//
// Output-over-time runs recorded with a TKLamp tester (see components/TkLampLive.tsx), kept on the phone so they can be
// looked at, renamed and uploaded to the user's Runtime list on hCRI.io later. Values are lumens at a fixed interval.
// Part of the cloud backup (hcri/backup.ts, ids prefixed "rt_"): every change schedules a backup, a deletion here is queued
// like a reading's (the app never deletes from the backup itself), and uploading to the Runtime list never deletes it here.

import { createChunkedStore } from './chunkedList';
import { notifyHistoryChanged } from './readingHistory';
import { queueBackupDelete } from './backupState';
import { runtimeBackupId } from '../hcri/backupPlan';

export interface SavedRuntime {
  id: string;
  label: string;
  savedAt: number;
  intervalSeconds: number;
  /** Lumens at intervalSeconds apart. */
  values: number[];
  /** The counts-per-lumen scale in force when it was recorded. */
  rawPerLm?: number;
  /** The Live note's details when the run ended (cell, driver mode, what was tested); uploaded as the run's note. */
  notes?: string;
  /** Sent to hCRI.io (under this label) at least once. */
  uploaded?: boolean;
}

export const RUNTIME_LIMIT = 100;

const store = createChunkedStore<SavedRuntime>('hcri.io.runtimeHistory.v1', 'hcri.io.runtimeHistory.legacy');
const listeners = new Set<() => void>();
/** Called after every change, so an open History list refreshes. Returns an unsubscribe function. */
export function onRuntimeHistoryChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
const changed = () => listeners.forEach((cb) => { try { cb(); } catch { /* a listener must never break saving */ } });

export async function loadRuntimes(): Promise<SavedRuntime[]> {
  try { return await store.load(); } catch { return []; }
}

async function saveAll(list: SavedRuntime[]): Promise<void> {
  await store.save(list.slice(0, RUNTIME_LIMIT));
  changed();
  notifyHistoryChanged();   // schedules the cloud backup
}

export async function addRuntime(r: Omit<SavedRuntime, 'id' | 'savedAt'>): Promise<SavedRuntime> {
  const entry: SavedRuntime = { ...r, id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, savedAt: Date.now() };
  await saveAll([entry, ...(await loadRuntimes())]);
  return entry;
}

export async function updateRuntime(id: string, patch: Partial<Pick<SavedRuntime, 'label' | 'uploaded' | 'intervalSeconds' | 'values' | 'notes'>>): Promise<void> {
  const list = await loadRuntimes();
  await saveAll(list.map((r) => (r.id === id ? { ...r, ...patch } : r)));
}

export async function deleteRuntime(id: string): Promise<void> {
  await saveAll((await loadRuntimes()).filter((r) => r.id !== id));
  queueBackupDelete([runtimeBackupId(id)]);
}

/** Overwrites the saved runs with exactly these (used by "Refresh history from server"). */
export async function replaceRuntimes(list: SavedRuntime[]): Promise<void> {
  await saveAll([...list].sort((a, b) => b.savedAt - a.savedAt));
}

/** Adds runs restored from the cloud backup that aren't here yet. Returns how many ended up in the list. */
export async function mergeRestoredRuntimes(restored: SavedRuntime[]): Promise<number> {
  const existing = await loadRuntimes();
  const have = new Set(existing.map((r) => r.id));
  const fresh = restored.filter((r) => !have.has(r.id));
  if (!fresh.length) return 0;
  const merged = [...existing, ...fresh].sort((a, b) => b.savedAt - a.savedAt).slice(0, RUNTIME_LIMIT);
  await saveAll(merged);
  const kept = new Set(merged.map((r) => r.id));
  return fresh.filter((r) => kept.has(r.id)).length;
}
