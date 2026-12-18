// src/hcri/flickerExport.ts
//
// The text the flicker "Share" button sends: a CSV with a commented header (everything needed to analyse the capture
// offline) followed by one row per waveform sample. Pure -- no React Native imports -- so it is unit-tested.
//
// What the meter actually gives the app (8C 3A / 8C 3C replies): 400 raw 16-bit counts, plus four numbers it calculated
// itself (frequency, % flicker, flicker index, cycle time). The app does not compute those four. The vendor's sampling-time
// table (FLICKER_SPAN_MS) equals 10,000 samples at the chosen rate, so the 400 delivered points are a reduced view of a
// 10,000-sample record. How the meter reduces it (every 25th sample, averaged, ...) is done in its firmware and is not
// reported, so the export says so instead of guessing.

import { FLICKER_GEAR_LABELS, FLICKER_RATE_HZ, FLICKER_RATE_LABELS, FLICKER_WAVE_SAMPLES } from '../ble/protocol';

export interface FlickerExportInput {
  frequencyHz: number;
  percentFlicker: number;
  flickerIndex: number;
  cycleMs: number;
  spanMs?: number;
  sampleIdx?: number;
  gear?: number;
  autoGear?: boolean;
  autoRate?: boolean;
  capturedAt?: number;
  waveform: number[];
}

export interface FlickerExportOptions {
  /** Meter model / device name, when known. */
  model?: string;
  /** Title or label the reading carries, when it has one. */
  label?: string;
  /** Time of export (ms since epoch); defaults to now. */
  now?: number;
}

const mode = (auto: boolean | undefined) => (auto === undefined ? 'unknown' : auto ? 'auto' : 'fixed');
const iso = (ms: number) => new Date(ms).toISOString();
const num = (v: number, d: number) => (Number.isFinite(v) ? v.toFixed(d) : '');
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** Share of samples above the waveform's midpoint, in percent (the app's own duty estimate; the meter reports none here). */
export function dutyEstimate(wf: number[]): number {
  if (!wf.length) return 0;
  const max = Math.max(...wf), min = Math.min(...wf);
  if (max === min) return 100;
  const mid = (max + min) / 2;
  return (wf.filter((v) => v > mid).length / wf.length) * 100;
}

export function buildFlickerExport(f: FlickerExportInput, opt: FlickerExportOptions = {}): string {
  const n = f.waveform.length;
  const idxOk = f.sampleIdx !== undefined && f.sampleIdx >= 0 && f.sampleIdx < FLICKER_RATE_HZ.length;
  const rateHz = idxOk ? FLICKER_RATE_HZ[f.sampleIdx as number] : undefined;
  const spanMs = f.spanMs && f.spanMs > 0 ? f.spanMs : undefined;
  const dtMs = spanMs && n ? spanMs / n : undefined;
  const timeBaseReliable = dtMs !== undefined && f.autoRate !== true;
  const gearLabel = f.gear !== undefined && f.gear >= 0 && f.gear < FLICKER_GEAR_LABELS.length ? FLICKER_GEAR_LABELS[f.gear] : '';
  const max = n ? Math.max(...f.waveform) : 0;
  const min = n ? Math.min(...f.waveform) : 0;

  const meta: [string, string][] = [
    ['export_format', 'hCRI Companion flicker export v2'],
    ['exported_at', iso(opt.now ?? Date.now())],
    ...(f.capturedAt ? ([['captured_at', iso(f.capturedAt)]] as [string, string][]) : []),
    ...(opt.model ? ([['meter', q(opt.model)]] as [string, string][]) : []),
    ...(opt.label ? ([['label', q(opt.label)]] as [string, string][]) : []),
    ['meter_frequency_hz', num(f.frequencyHz, 3)],
    ['meter_percent_flicker', num(f.percentFlicker, 3)],
    ['meter_flicker_index', num(f.flickerIndex, 5)],
    ['meter_cycle_ms', num(f.cycleMs, 4)],
    ['meter_stats_note', q('The four meter_* values are calculated by the meter firmware from its own full sample record; the app only relays them. Their algorithm is not documented by the vendor and is not computed or checked from the 400 points below.')],
    ['range_gear_index', f.gear === undefined ? '' : String(f.gear)],
    ['range_gear', gearLabel],
    ['range_mode', mode(f.autoGear)],
    ['sample_rate_index', idxOk ? String(f.sampleIdx) : ''],
    ['sample_rate_nominal_hz', rateHz === undefined ? '' : String(rateHz)],
    ['sample_rate_label', idxOk ? FLICKER_RATE_LABELS[f.sampleIdx as number] : ''],
    ['sample_rate_mode', mode(f.autoRate)],
    ['record_span_ms', spanMs === undefined ? '' : String(spanMs)],
    ['record_samples_at_nominal_rate', rateHz !== undefined && spanMs !== undefined ? String(Math.round((rateHz * spanMs) / 1000)) : ''],
    ['points_in_export', String(n)],
    ['point_interval_ms', dtMs === undefined ? '' : dtMs.toFixed(6)],
    ['effective_point_rate_hz', dtMs === undefined ? '' : (1000 / dtMs).toFixed(3)],
    ['time_base_reliable', timeBaseReliable ? 'yes' : 'no'],
    ['time_base_note', q(
      f.autoRate === true
        ? 'Sample rate was on Auto: the meter chose the real rate itself and does not report it, so the time column assumes the stored manual rate and may be wrong. Use a fixed rate for analysis.'
        : spanMs === undefined
          ? 'The meter did not report its sample-rate setting, so only sample numbers are given.'
          : 'Time column = sample number x point_interval_ms (record span / points).')],
    ['reduction_note', q(`The meter sends ${FLICKER_WAVE_SAMPLES} points per capture. The vendor's sampling-time table corresponds to a 10,000-sample record at the chosen rate, so these points are a reduced view of it. The reduction method (every Nth sample vs averaging) and any anti-alias filtering happen in the meter firmware and are not reported to the app.`)],
    ['value_units', q('raw 16-bit unsigned counts from the meter (uncalibrated; scale depends on range_gear). No dark/zero offset is reported by the meter.')],
    ['count_min', String(min)],
    ['count_max', String(max)],
    ['app_duty_estimate_pct', dutyEstimate(f.waveform).toFixed(1)],
    ['app_duty_note', q('Share of points above the midpoint between min and max; an estimate made by the app.')],
  ];
  const lines = meta.map(([k, v]) => `# ${k},${v}`);
  lines.push('sample,time_ms,counts');
  f.waveform.forEach((v, i) => lines.push(`${i},${dtMs === undefined ? '' : (i * dtMs).toFixed(6)},${v}`));
  return lines.join('\n');
}
