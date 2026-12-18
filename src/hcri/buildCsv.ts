// src/hcri/buildCsv.ts
//
// Builds the CSV payload hCRI.io expects. Per your earlier call on the ESP32
// project, this is deliberately minimal -- just the model name and the raw
// wavelength/value spectrum. Everything else (CCT, Ra, x/y, etc.) is a
// standard colorimetric calculation hCRI.io derives from the spectrum itself,
// so there's no need to duplicate that math here or send it over the wire.

import { MeterResult } from '../ble/parseResult';
import { analyzeSpectrum } from '../utils/spectralAnalysis';

export function buildCsv(result: MeterResult): string {
  const lines: string[] = [];
  lines.push(`Model,${result.deviceName || 'HPCS-330P'}`);

  if (result.spectrum.length > 0) {
    lines.push(`StartTestWave,${result.spectrum[0].nm}`);
    lines.push(`EndTestWave,${result.spectrum[result.spectrum.length - 1].nm}`);
  }

  for (const point of result.spectrum) {
    lines.push(`${point.nm},${point.value}`);
  }

  return lines.join('\n');
}

/**
 * The CSV that gets SHARED (not uploaded): the exact upload CSV above, then a
 * short key-value summary after the spectrum -- the numbers the app shows
 * (computed from the spectrum), the meter's own lux, and for an HPCS reading
 * the meter's own CCT/Ra/Duv for comparison. The summary sits after the data
 * on purpose so the top of the file and the nm,value rows stay exactly what
 * hCRI.io's format expects; uploads still use buildCsv() unchanged.
 */
export function buildShareCsv(result: MeterResult): string {
  const a = analyzeSpectrum(result.spectrum);
  const lines = [
    buildCsv(result),
    '',
    'Summary,computed from the spectrum above',
    `CCT,${a.cct.toFixed(0)}`,
    `Duv,${a.duv.toFixed(5)}`,
    `Ra,${a.ra}`,
    `R9,${a.r9}`,
    `Lux,${result.lux != null ? result.lux.toFixed(1) : ""}`,
    `x,${a.x.toFixed(4)}`,
    `y,${a.y.toFixed(4)}`,
    `Rf,${a.rf.toFixed(1)}`,
    `Rg,${a.rg.toFixed(1)}`,
    `IntegrationTimeMs,${result.integrationTimeMs}`,
  ];
  lines.push(`PeakSignal,${result.peakSignal}`);
  if (result.source === 'torchbearer') {
    lines.push(`TorchBearerStatus,${['normal', 'over-exposed', 'under-exposed'][result.tbStatus ?? 0] ?? result.tbStatus}`);
    if (result.meterModel === 'colormunki') {
      lines.push(result.munkiResolutionNm === 3.3
        ? 'Instrument,ColorMunki (3.3 nm high resolution, interpolated to 1 nm)'
        : 'Instrument,ColorMunki (10 nm optical bands, interpolated to 1 nm)');
    }
    lines.push(`SpectralCorrection,${result.tbCorrected ? 'applied' : 'none (raw)'}`);
  } else {
    lines.push(`DarkSignal,${result.darkSignal}`);
  }
  if (result.flicker) {
    const f = result.flicker;
    lines.push(
      `FlickerFrequencyHz,${f.frequencyHz.toFixed(2)}`,
      `FlickerPercent,${f.percentFlicker.toFixed(2)}`,
      `FlickerIndex,${f.flickerIndex.toFixed(4)}`,
      `FlickerCycleMs,${f.cycleMs.toFixed(3)}`
    );
    if (f.spanMs !== undefined) lines.push(`FlickerWaveformSpanMs,${f.spanMs}`);
    if (f.sampleIdx !== undefined) lines.push(`FlickerSampleRateIndex,${f.sampleIdx}`);
    if (f.gear !== undefined) lines.push(`FlickerGearIndex,${f.gear}`);
    if (f.autoRate !== undefined) lines.push(`FlickerSampleRateMode,${f.autoRate ? 'auto' : 'fixed'}`);
    if (f.autoGear !== undefined) lines.push(`FlickerGearMode,${f.autoGear ? 'auto' : 'fixed'}`);
    if (f.capturedAt) lines.push(`FlickerCapturedAt,${new Date(f.capturedAt).toISOString()}`);
    lines.push(`FlickerWaveform,${f.waveform.join(',')}`);
  }
  if (!result.source) {
    lines.push(
      `MeterReportedCCT,${result.cct.toFixed(0)}`,
      `MeterReportedRa,${result.ra.toFixed(1)}`,
      `MeterReportedDuv,${result.duv.toFixed(5)}`
    );
  }
  return lines.join('\n');
}

/**
 * A human-readable local date/time/timezone stamp, e.g. "2026-09-28 2:01pm
 * EST" -- used by defaultLabel() below, pulled out on its own since it's
 * the fiddly part (12-hour clock, lowercase am/pm, a timezone abbreviation
 * that plain Date methods don't give you at all).
 */
function friendlyStamp(now: Date): string {
  const y = now.getFullYear();
  const mo = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const datePart = `${y}-${mo}-${d}`;

  let hours = now.getHours();
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const ampm = hours >= 12 ? 'pm' : 'am';
  hours = hours % 12 || 12;
  const timePart = `${hours}:${minutes}${ampm}`;

  // Intl's timeZoneName needs full ICU data to resolve an abbreviation like
  // "EST" -- not guaranteed present in every Hermes build. Falls back to a
  // plain UTC offset (e.g. "UTC-4") rather than silently dropping the
  // timezone entirely if that data isn't available. Uppercased either way
  // -- "EST"/"UTC-4", not "est"/"utc-4" -- matching how a timezone
  // abbreviation is conventionally written everywhere else (the website
  // included), even though the rest of this stamp (am/pm) stays lowercase.
  let tz = '';
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })
      .formatToParts(now)
      .find((p) => p.type === 'timeZoneName');
    if (part) tz = part.value.toUpperCase();
  } catch {
    // fall through to the offset-based fallback below
  }
  if (!tz) {
    const offsetMin = -now.getTimezoneOffset(); // minutes EAST of UTC
    const sign = offsetMin >= 0 ? '+' : '-';
    tz = `UTC${sign}${Math.abs(offsetMin) / 60}`;
  }

  return `${datePart} ${timePart} ${tz}`;
}

/** Default label when the user hasn't typed/renamed one: username + timestamp + device, e.g. "fizzgig 2026-09-28 2:01pm EST HPCS-330P". Any piece that isn't available (no hCRI.io account set up yet, or called before a device name is known) is just left out rather than leaving a blank placeholder behind. */
export function defaultLabel(username: string | null, deviceName?: string | null): string {
  const parts = [username, friendlyStamp(new Date()), deviceName].filter(
    (p): p is string => !!p && p.trim().length > 0
  );
  return parts.join(' ');
}

/**
 * Combines multiple saved readings into one plain-text export (see
 * shareCsv.ts, HistoryTab.tsx's "Share All as CSV"). Different readings can
 * have different wavelength ranges/point counts (a different model, or the
 * same model with the sensor's auto-exposure landing on a different
 * captured range), so this deliberately isn't one single rectangular table
 * -- that would mean either padding every reading out to the widest range
 * seen (misleading -- looks like real zero-signal data at wavelengths a
 * given reading never actually captured) or silently dropping mismatched
 * columns. Instead each reading gets its own clearly-labeled block, in the
 * exact same Model/StartTestWave/EndTestWave/nm,value shape buildCsv()
 * already produces for a single reading -- just with a "Reading"/"SavedAt"
 * header line in front of each one and a blank line between them, so it's
 * still trivial to tell where one reading ends and the next begins.
 */
export function buildCombinedCsv(readings: { label: string; savedAt: number; result: MeterResult }[]): string {
  return readings
    .map((r) => [`Reading,${r.label}`, `SavedAt,${new Date(r.savedAt).toISOString()}`, buildShareCsv(r.result)].join('\n'))
    .join('\n\n');
}
