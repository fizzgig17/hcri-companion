import { buildFlickerExport, dutyEstimate } from '../src/hcri/flickerExport';

const wave = (n = 400) => Array.from({ length: n }, (_, i) => (i % 40 < 10 ? 1000 : 200));

describe('buildFlickerExport', () => {
  const base = { frequencyHz: 577.1, percentFlicker: 62.5, flickerIndex: 0.21, cycleMs: 1.733, spanMs: 1000, sampleIdx: 6, gear: 1, autoRate: false, autoGear: false, capturedAt: Date.UTC(2026, 11, 18, 12, 0, 0), waveform: wave() };
  const out = buildFlickerExport(base, { now: Date.UTC(2026, 11, 18, 13, 0, 0), model: 'HPCS-330P' });
  const lines = out.split('\n');

  it('has every sample, one row each, with time', () => {
    const rows = lines.filter((l) => !l.startsWith('#') && !l.startsWith('sample'));
    expect(rows).toHaveLength(400);
    expect(rows[1]).toBe('1,2.500000,1000');
  });
  it('states rate, gear, modes, interval and reliability', () => {
    expect(out).toContain('# sample_rate_nominal_hz,10000');
    expect(out).toContain('# sample_rate_mode,fixed');
    expect(out).toContain('# range_gear,x10');
    expect(out).toContain('# record_samples_at_nominal_rate,10000');
    expect(out).toContain('# point_interval_ms,2.500000');
    expect(out).toContain('# effective_point_rate_hz,400.000');
    expect(out).toContain('# time_base_reliable,yes');
    expect(out).toContain('# captured_at,2026-12-18T12:00:00.000Z');
  });
  it('flags an Auto sample rate as an unreliable time base', () => {
    const a = buildFlickerExport({ ...base, autoRate: true });
    expect(a).toContain('# time_base_reliable,no');
    expect(a).toContain('# sample_rate_mode,auto');
  });
  it('still exports counts when the rate is unknown', () => {
    const u = buildFlickerExport({ frequencyHz: 100, percentFlicker: 10, flickerIndex: 0.1, cycleMs: 10, waveform: [1, 2, 3] });
    expect(u).toContain('# sample_rate_mode,unknown');
    expect(u).toContain('0,,1');
  });
  it('duty estimate', () => { expect(dutyEstimate(wave())).toBeCloseTo(25, 5); });
});
