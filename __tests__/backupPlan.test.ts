import { fingerprint, planBackup, isRestorableReading, readingItem, flickerItem, flickerBackupId, isFlickerBackupId } from '../src/hcri/backupPlan';

const reading = (id: string, label = 'x', extra: any = {}): any => ({
  id,
  label,
  savedAt: 1000,
  result: { spectrum: [1, 2, 3] },
  ...extra,
});

describe('fingerprint', () => {
  it('is stable and changes when the reading is edited', () => {
    const a = reading('a');
    expect(fingerprint(a)).toBe(fingerprint(reading('a')));
    expect(fingerprint(a)).not.toBe(fingerprint(reading('a', 'renamed')));
    expect(fingerprint(a)).not.toBe(fingerprint(reading('a', 'x', { reportId: 5 })));
  });
});

describe('planBackup', () => {
  it('sends everything the first time (catch-up after signing in)', () => {
    const h = [reading('a'), reading('b')];
    const p = planBackup(h.map(readingItem), { synced: {}, pendingDelete: [] });
    expect(p.upload.map((r) => r.id)).toEqual(['a', 'b']);
    expect(p.deleteIds).toEqual([]);
  });
  it('sends only new or edited readings', () => {
    const a = reading('a');
    const b = reading('b');
    const synced = { a: fingerprint(a), b: fingerprint(b) };
    expect(planBackup([a, b].map(readingItem), { synced, pendingDelete: [] }).upload).toEqual([]);
    const b2 = reading('b', 'renamed');
    expect(planBackup([a, b2].map(readingItem), { synced, pendingDelete: [] }).upload.map((r) => r.id)).toEqual(['b']);
  });
  it('passes on deletions and never re-sends a deleted reading', () => {
    const a = reading('a');
    const p = planBackup([a].map(readingItem), { synced: {}, pendingDelete: ['a', 'z'] });
    expect(p.upload).toEqual([]);
    expect(p.deleteIds).toEqual(['a', 'z']);
  });
});

describe('isRestorableReading', () => {
  it('accepts a normal reading', () => expect(isRestorableReading(reading('a'))).toBe(true));
  it('rejects malformed items', () => {
    expect(isRestorableReading(null)).toBe(false);
    expect(isRestorableReading({ id: 'a' })).toBe(false);
    expect(isRestorableReading({ ...reading('a'), result: {} })).toBe(false);
    expect(isRestorableReading({ ...reading('a'), savedAt: 'x' })).toBe(false);
  });
});

describe('saved flickers in the backup', () => {
  const fl = { id: '17-ab', savedAt: 5, label: 'f', flicker: { frequencyHz: 120, percentFlicker: 10, flickerIndex: 0.03, cycleMs: 8, waveform: [1, 2] } };
  it('use a prefixed id so they never collide with readings', () => {
    expect(flickerBackupId('17-ab')).toBe('fl_17-ab');
    expect(isFlickerBackupId('fl_17-ab')).toBe(true);
    expect(isFlickerBackupId('17-ab')).toBe(false);
    expect(flickerItem(fl).id).toBe('fl_17-ab');
  });
  it('are planned together with readings and a delete of a flicker is by its prefixed id', () => {
    const p = planBackup([readingItem(reading('a')), flickerItem(fl)], { synced: {}, pendingDelete: ['fl_gone'] });
    expect(p.upload.map((i) => i.id)).toEqual(['a', 'fl_17-ab']);
    expect(p.deleteIds).toEqual(['fl_gone']);
  });
});

describe('TKLamp runs in the cloud backup', () => {
  const {
    runtimeItem, runtimeBackupId, isRuntimeBackupId, isRestorableRuntime, batchItems, planBackup,
  } = require('../src/hcri/backupPlan');
  const run = { id: '1760000000000-ab12cd', label: 'Warrior 3 turbo', savedAt: 1760000000000, intervalSeconds: 1, values: [1000, 990, 980], uploaded: false };

  it('gives runs their own prefix and backs them up', () => {
    const it = runtimeItem(run);
    expect(it.id).toBe(runtimeBackupId(run.id));
    expect(isRuntimeBackupId(it.id)).toBe(true);
    expect(isRuntimeBackupId(run.id)).toBe(false);
    const plan = planBackup([it], { synced: {}, pendingDelete: [] });
    expect(plan.upload).toHaveLength(1);
  });

  it('sends a run again when it is renamed or marked uploaded', () => {
    const { fingerprintOf } = require('../src/hcri/backupPlan');
    const it = runtimeItem(run);
    const state = { synced: { [it.id]: fingerprintOf(it.payload) }, pendingDelete: [] };
    expect(planBackup([it], state).upload).toHaveLength(0);
    expect(planBackup([runtimeItem({ ...run, label: 'New name' })], state).upload).toHaveLength(1);
    expect(planBackup([runtimeItem({ ...run, uploaded: true })], state).upload).toHaveLength(1);
  });

  it('only restores well-formed runs', () => {
    expect(isRestorableRuntime(run)).toBe(true);
    expect(isRestorableRuntime({ ...run, values: [1, 'x'] })).toBe(false);
    expect(isRestorableRuntime({ ...run, intervalSeconds: 0 })).toBe(false);
    expect(isRestorableRuntime({ ...run, label: undefined })).toBe(false);
    expect(isRestorableRuntime(null)).toBe(false);
  });

  it('batches by count and by size so long runs never share a huge request', () => {
    const big = (n: number) => ({ id: 'rt_' + n, savedAt: n, payload: { values: new Array(1000).fill(12345.6) } }); // ~9 KB each
    const items = [1, 2, 3, 4, 5].map(big);
    expect(batchItems(items, 10, 1_000_000)).toHaveLength(1);
    expect(batchItems(items, 2, 1_000_000).map((b: any[]) => b.length)).toEqual([2, 2, 1]);
    expect(batchItems(items, 10, 20_000).map((b: any[]) => b.length)).toEqual([2, 2, 1]);
    expect(batchItems(items, 10, 100).map((b: any[]) => b.length)).toEqual([1, 1, 1, 1, 1]); // each over the limit alone
    expect(batchItems([], 10, 100)).toEqual([]);
  });
});
