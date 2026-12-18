// src/ble/MeterConnection.ts
//
// Owns the actual BLE connection to one HPCS-330P meter: scanning, connecting,
// discovery (including the one-time UUID-logging step -- see protocol.ts for
// why that's needed), subscribing to notifications, reassembling fragmented
// responses, and sending commands. Nothing in here knows about the
// measurement-completion algorithm (that's takeMeasurement.ts) or about
// hCRI.io (that's in ../hcri/).
//
// Requires: react-native-ble-plx (already installed in this project).

import { bridgeAttachedFromAdv } from './meterLabel';
import { BleManager, Device, Characteristic, Subscription, ScanMode } from 'react-native-ble-plx';
import { Buffer } from 'buffer';
import { PermissionsAndroid, Platform } from 'react-native';
import {
  METER_NAME_PREFIXES,
  METER_SERVICE_UUID_PLACEHOLDER,
  CMD_READ_BATTERY,
  parseBatteryReply,
  METER_CHARACTERISTIC_UUID_PLACEHOLDER,
  RESULT_HEADER_LENGTH,
  FLICKER_WAVE_REPLY_BYTES,
} from './protocol';
import type { BatteryStatus } from './protocol';
import {
  TB_SERVICE_UUID, TB_CMD_UUID, TB_RESULT_UUID, TB_STATUS_UUID, TB_CMD_SCAN_B64, TB_CMD_RESEND_B64, TB_CMD_CANCEL_B64, TB_CMD_LIVE_B64, TB_CANCELLED_ERROR, TB_CMD_FLIP_ON_B64, TB_CMD_FLIP_OFF_B64, TB_STATE_ERROR, TB_STATE_SCANNING, TB_STATE_FAILED,
  parseTbStatus, colorMunkiFailMessage, TB_KIND_COLORMUNKI, type TbMeterStatus,
  isTorchBearerName, TbReassembler, tbToMeterResult, tbSummarySignature, parseTbSummary,
} from './torchBearer';
import { getTbFlip, onTbFlip } from './tbDisplay';
import { getBridgeSim, onBridgeSim, setBridgeLinked, setBridgeSim, BRIDGE_RESET_CMD_B64, bridgeSimCommandB64, bridgeButtonCommandB64, bridgeRunStateCommandB64, onBridgePressRequest, parseBridgeButton, emitBridgeButton, bridgeButtonText, BridgeSimKind } from './bridgeSim';
import { IS_DEV_BUILD } from '../hcri/buildTarget';
import {
  TB_OTA_UUID, TB_INFO_UUID, parseBridgeInfo, buildOtaBegin, buildOtaData, OTA_END, OTA_ABORT, parseOtaEvent, otaErrorText,
  otaPayloadSize, releaseAssetNames, releaseTag, releaseDownloadUrl, parseSums, parseImageInfo, sameCommit, sha256, toHexString,
  boardLabel, type OtaEvent, type BridgeInfo,
} from './bridgeFirmware';
import { parseTkSample, toggleTkRun, type TkSample } from './tklamp';
import type { MeterResult } from './parseResult';
import {
  saveLastDeviceId,
  loadLastDeviceId,
  saveLastServiceUuid,
  loadLastServiceUuid,
} from '../storage/secureStorage';

// Likely the REAL reason the previous fix (resetStaleConnection, persisting
// a device ID / service UUID and calling cancelDeviceConnection from a NEW
// manager) still didn't help on its own, per the 2026-09-28 report of still
// needing a power cycle after every reload: `new BleManager()` doesn't just
// reset this class's own JS-side state -- react-native-ble-plx creates a
// genuinely separate native "client" for every BleManager() call, each with
// its OWN connection tracking. A connection opened by an OLD client (the
// one that existed before a reload, then got abandoned when that JS context
// was torn down without ever calling disconnect()/destroy() on it) is
// invisible to and uncancelable by a NEW client -- even one running in the
// very same app process a moment later. resetStaleConnection() was asking
// the new manager to cancel a connection the new manager has no way to
// reach, which is consistent with it having no effect.
//
// The actual fix has to stop a second native client from ever being
// created in the first place: keep exactly ONE BleManager for the whole
// app's lifetime by stashing it on `global` rather than `new`-ing a fresh
// one every time this class is constructed. IMPORTANT scope limit: this
// only helps across a reload that keeps the same JS engine alive underneath
// (e.g. Metro's Fast Refresh, or the dev-menu "Reload") -- `global` itself
// gets recreated by a genuinely fresh app process (a full rebuild/reinstall,
// or the app being killed and relaunched), so this can't do anything about
// that case; whether it actually helps depends on which kind of "push new
// code" is happening. See the caption on this file for what to check next
// if it doesn't.
declare global {
  // eslint-disable-next-line no-var
  var __hcriBleManagerSingleton: BleManager | undefined;
}

function getSharedBleManager(): BleManager {
  if (!globalThis.__hcriBleManagerSingleton) {
    globalThis.__hcriBleManagerSingleton = new BleManager();
  }
  return globalThis.__hcriBleManagerSingleton;
}

/**
 * Confirmed 2026-10-04: the reported "meter not found on cold start, works
 * fine after tapping Connect again" bug. getSharedBleManager() lazily
 * constructs a brand-new BleManager() the first time connect() runs -- which,
 * on a fresh app launch, is immediately on mount (see HomeScreen.tsx's
 * mount-effect connect() call). A just-constructed BleManager's native-side
 * adapter state takes a short, genuinely async moment to settle to
 * 'PoweredOn' -- scanForKnownMeters() used to call startDeviceScan()
 * straight away with no check at all, racing that settling. Losing the
 * race doesn't throw or hang; it just means the scan quietly starts before
 * the native BLE stack is actually listening, so it finds nothing. A manual
 * retry a few seconds later always wins the race (the manager's long since
 * settled by then), which is exactly the "always works on a second try"
 * symptom reported. Waits for a real 'PoweredOn' before scanning/connecting
 * -- resolves immediately if it's already there (the common case, after the
 * very first scan of a session), so this costs nothing once the race window
 * has passed. Rejects promptly (not after the full timeout) if the state is
 * already known to be 'PoweredOff', with a clear user-facing message rather
 * than the generic "Meter not found".
 */
async function waitForPoweredOn(manager: BleManager, timeoutMs = 5000): Promise<void> {
  const current = await manager.state();
  if (current === 'PoweredOn') return;
  if (current === 'PoweredOff') {
    throw new Error('Bluetooth is turned off -- turn it on and try again.');
  }
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      subscription.remove();
      reject(new Error(`Bluetooth didn't become ready in time (state: ${current}) -- make sure it's turned on.`));
    }, timeoutMs);
    const subscription = manager.onStateChange((state) => {
      if (state === 'PoweredOn') {
        clearTimeout(timeout);
        subscription.remove();
        resolve();
      } else if (state === 'PoweredOff') {
        clearTimeout(timeout);
        subscription.remove();
        reject(new Error('Bluetooth is turned off -- turn it on and try again.'));
      }
    }, false);
  });
}

/**
 * The adapter's Bluetooth state, for the "Bluetooth is off" prompt. A
 * just-created manager reports 'Unknown'/'Resetting' for a moment while the
 * native side settles (same race waitForPoweredOn() below handles), so this
 * waits briefly for a real answer rather than treating that as "off" or
 * "on". Never throws -- anything unexpected (e.g. permission not granted
 * yet) comes back as 'Unknown', which callers treat as "carry on normally".
 */
async function readBluetoothState(manager: BleManager, settleMs = 1500): Promise<string> {
  try {
    const current = await manager.state();
    if (current !== 'Unknown' && current !== 'Resetting') return current;
    return await new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        sub.remove();
        resolve(current);
      }, settleMs);
      const sub = manager.onStateChange((state) => {
        if (state === 'Unknown' || state === 'Resetting') return;
        clearTimeout(timer);
        sub.remove();
        resolve(state);
      }, false);
    });
  } catch {
    return 'Unknown';
  }
}

/** True if the advertised name matches any known meter model prefix (see protocol.ts's METER_NAME_PREFIXES for why this is a list, not one hardcoded string). */
function matchesKnownMeter(name: string | null | undefined): boolean {
  if (!name) return false;
  return METER_NAME_PREFIXES.some((prefix) => name.startsWith(prefix)) || isTorchBearerName(name);
}

/** True if a scanned device advertises the Torch Bearer bridge's service UUID (Android can leave device.name empty for BLE-only devices, so the name alone isn't always enough). */
function advertisesTorchBearer(device: Device | null | undefined): boolean {
  return !!device?.serviceUUIDs?.some((u) => u.toLowerCase() === TB_SERVICE_UUID);
}

/** Space-separated hex, e.g. "8c 05 a0 0f 00 00 01" -- for wire-level traffic logging only, doesn't affect any parsing/control-flow decision. */
/** Message plus the BLE stack's own error codes (Android status etc.), which say WHY a link dropped or an op failed. */
function describeBleError(e: any): string {
  if (!e) return '';
  const parts = [e.message ?? String(e)];
  const codes = ['errorCode', 'attErrorCode', 'androidErrorCode', 'iosErrorCode', 'reason']
    .filter((k) => e[k] !== undefined && e[k] !== null)
    .map((k) => `${k}=${e[k]}`);
  return codes.length ? `${parts[0]} (${codes.join(', ')})` : parts[0];
}

function toHex(bytes: number[] | Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

/**
 * Declaring BLUETOOTH_SCAN/BLUETOOTH_CONNECT in AndroidManifest.xml only
 * lets the app ask for these -- Android 12+ (API 31+) treats them as
 * dangerous runtime permissions that must also be requested at runtime, or
 * every BLE call fails with "device is not authorized to use BluetoothLE"
 * regardless of what's in the manifest. Older Android versions (< 12) use
 * ACCESS_FINE_LOCATION as the gate for BLE scanning instead, so request that
 * as a fallback.
 */
async function requestBlePermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;

  if (Platform.Version >= 31) {
    const granted = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
    ]);
    return (
      granted[PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN] === PermissionsAndroid.RESULTS.GRANTED &&
      granted[PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] === PermissionsAndroid.RESULTS.GRANTED
    );
  }

  const granted = await PermissionsAndroid.request(
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION
  );
  return granted === PermissionsAndroid.RESULTS.GRANTED;
}

/**
 * `verbose` marks a log line that's only worth keeping when the person has
 * turned on Verbose Logging in Settings (default off) -- the raw per-write/
 * per-notification BLE hex dumps here, and takeMeasurement.ts's raw-result-
 * body dump, which are the two categories almost nobody troubleshooting a
 * failed connect/measurement actually needs. Omitted (or false) means
 * "always show" -- every connect/measure milestone, retry, and error stays
 * visible in the standard log. See HomeScreen.tsx's appendLog for where
 * this flag is actually applied.
 */
export type LogFn = (msg: string, verbose?: boolean) => void;

// The connection that is open to a bridge right now, if any. A bridge takes one phone at a time and stops advertising while it
// has one, so a firmware update (which makes its own connection) first asks this one to let go.
let activeBridge: MeterConnection | null = null;
/** Closes the app's own connection to a bridge, if there is one. True if one was closed. */
export async function disconnectActiveBridge(): Promise<boolean> {
  const c = activeBridge;
  if (!c) return false;
  activeBridge = null;
  setBridgeLinked(false);
  await c.disconnect();
  return true;
}

/** Developer builds: restarts the bridge (command 08) and lets go of it. True if there was a bridge to restart. */
export async function resetActiveBridge(): Promise<boolean> {
  const c = activeBridge;
  if (!c) return false;
  await c.sendBridgeReset();
  activeBridge = null;
  setBridgeLinked(false);
  setBridgeSim(null, false);
  await c.disconnect().catch(() => {});
  return true;
}

/** A single reassembled notification, already stripped of the 4-byte echo+length header when it's a length-prefixed (8C 13) response. Short replies (8C 03 / 8C 05 / 8C 00) are passed through whole, unstripped -- there's no header to strip. */
export interface MeterMessage {
  /** The first byte after 0x8C -- i.e. which command this is a reply to. */
  subCommand: number;
  /** Raw bytes of this message body (header-stripped for 8C 13 replies). */
  body: Uint8Array;
}

export class MeterConnection {
  private manager: BleManager;
  private device: Device | null = null;
  private characteristic: Characteristic | null = null;
  private notifySubscription: Subscription | null = null;
  private siblingCandidates: Characteristic[] = [];
  private siblingSubscriptions: Subscription[] = [];
  private log: LogFn;
  private onDisconnectedCallback: () => void;
  private disconnectSubscription: Subscription | null = null;

  // Reassembly state for the length-prefixed 8C 13 response.
  private collecting = false;
  private declaredBodyLength = 0;
  private buffer: number[] = [];
  // Reassembly for the fixed-size flicker waveform reply (8C 3A + 800 bytes), which has no length header.
  private collectingWave = false;
  private waveBuffer: number[] = [];

  // Diagnostics only (verbose log): when the last notification of any kind arrived, and whether to shorten
  // the hex of big notifications (set during Flicker, where every cycle is ~800 bytes of waveform).
  private lastNotifyAt = 0;
  /** Running total of notification bytes received (diagnostics: lets a probe see how much a command made the meter send). */
  notifyBytes = 0;
  private compactNotifyLog = false;

  private messageListeners: ((msg: MeterMessage) => void)[] = [];

  /**
   * Once found (via discovery, or once you've hardcoded the real values in
   * protocol.ts), these hold the UUIDs actually in use for this session.
   * Exposed so the app can display "found service UUID: ..." during the
   * one-time discovery step.
   */
  // Torch Bearer (ESP32 bridge) mode -- see torchBearer.ts. Set only when the
  // connected device's name says so; every HPCS code path ignores these.
  private cancelActiveScan: (() => void) | null = null;
  // Cancel support: the id of a connect in flight, and a flag so the retry loop doesn't try again after a cancel.
  private connectingId: string | null = null;
  private abortRequested = false;
  private tbMode = false;
  private tbSubs: Subscription[] = [];
  private tbFlipUnsub: (() => void) | null = null;
  private tbSimUnsub: (() => void) | null = null;
  private tbReassembler = new TbReassembler();
  private tbWaiter: { resolve: (r: MeterResult) => void; reject: (e: Error) => void } | null = null;
  // A scan started from the bridge's own button (not by this app): started() when it begins, result() with the finished reading.
  // Signature of the newest scan the app already has (or that the bridge held when we connected), so a re-sent one is not taken twice.
  private tbLastSig: string | null = null;
  /** After a cancel: until this time (or until the bridge is ready again) a result that nobody asked for is dropped,
   * not taken as a reading started with the bridge's button. */
  private tbIgnoreUntil = 0;
  // Torch Bearer Live: every result goes to this handler; `tbLiveEnd` is told when the bridge stops by itself (error / unplugged).
  private tbLive: { onResult: (r: MeterResult) => void; onEnd: (err?: Error) => void } | null = null;
  // After a Live stop, results still in flight are dropped until the bridge reports ready again.
  private tbLiveDrain = false;
  private tbStatusChar: Characteristic | null = null;
  private tbButtonHandlers: { started?: () => void; result?: (r: MeterResult) => void; idle?: () => void; liveStarted?: () => void } = {};
  // Set when the bridge says its own button started Live (result packet 08): the app joins in, and no "scan started" is shown for it.
  private tbLiveFromBridgeUntil = 0;
  // The bridge's status characteristic, decoded (kind of meter behind it, ColorMunki dial position and calibration).
  private tbMeterStatus: TbMeterStatus | null = null;
  private tbStatusListeners = new Set<(s: TbMeterStatus | null) => void>();
  private tkListeners = new Set<(s: TkSample) => void>();
  private tbCalWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;

  /** Lets the app accept a reading that was started by pressing the button on the Torch Bearer itself. */
  public setTorchBearerButtonHandlers(h: { started?: () => void; result?: (r: MeterResult) => void; idle?: () => void; liveStarted?: () => void }): void {
    this.tbButtonHandlers = h;
  }

  public serviceUuid: string = METER_SERVICE_UUID_PLACEHOLDER;
  public characteristicUuid: string = METER_CHARACTERISTIC_UUID_PLACEHOLDER;

  constructor(log: LogFn = () => {}, onDisconnected: () => void = () => {}) {
    // See the big comment above getSharedBleManager() for why this is a
    // shared singleton now, not `new BleManager()` -- creating a fresh
    // native client here every time was the actual reason a reload while
    // connected required a power cycle, not something resetStaleConnection()
    // could ever have fixed by itself.
    this.manager = getSharedBleManager();
    this.log = log;
    this.onDisconnectedCallback = onDisconnected;
  }

  /** Registers a listener for every reassembled message. Returns an unsubscribe function -- call it once you're done (e.g. after a single measurement resolves) so listeners don't pile up across repeated measurements. */
  onMessage(listener: (msg: MeterMessage) => void): () => void {
    this.messageListeners.push(listener);
    return () => {
      this.messageListeners = this.messageListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Scans for `windowMs` and resolves with every device whose name matches
   * a known meter model prefix, deduped by id (RSSI updated to whatever was
   * last heard), sorted strongest-signal first. Always waits out the full
   * window rather than resolving on the first match -- the caller needs an
   * accurate count (one meter -> connect straight to it; more than one ->
   * let the person pick, see HomeScreen.tsx's connect()/the device-picker
   * overlay) and the only way to know "is there a second one out there" is
   * to keep listening for the whole window rather than stopping at the
   * first advertisement seen.
   *
   * Replaces the old scanAndConnect(), which connected to whichever
   * matching device it heard first -- fine when there's only ever one
   * meter around, but it had no way to notice (or offer a choice) when
   * there were several.
   */
  async scanForKnownMeters(
    windowMs = 3000,
    opts?: { preferDeviceId?: string | null; minListenMs?: number; quiet?: boolean }
  ): Promise<Device[]> {
    const quiet = !!opts?.quiet;
    const authorized = await requestBlePermissions();
    if (!authorized) {
      throw new Error(
        'Bluetooth permission was denied. Enable "Nearby devices" (and Location, on older Android) for this app in Settings.'
      );
    }

    // See waitForPoweredOn's own comment -- this is the actual fix for
    // "meter not found on cold start, works after tapping Connect again".
    await waitForPoweredOn(this.manager);

    if (!quiet) this.log(`Scanning for known meter models (${METER_NAME_PREFIXES.join(', ')})...`);
    // Only one scan at a time: end any scan still running (e.g. the background
    // poll) so its timer can't stop THIS scan later.
    this.stopScan();

    // Fast path: if the caller knows which meter it's after (the one used
    // last time) and that exact meter shows up, don't sit out the rest of
    // the window -- stop once a short minimum listen time (so any OTHER
    // meters advertising nearby are very likely already heard, keeping the
    // multi-meter picker behavior intact) has passed. Anything else (no
    // remembered meter, or it isn't heard) listens for the full window,
    // exactly as before.
    const preferId = opts?.preferDeviceId ?? null;
    const minListenMs = opts?.minListenMs ?? 1500;
    const startedAt = Date.now();

    const found = new Map<string, Device>();
    await new Promise<void>((resolve) => {
      let done = false;
      let earlyTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (earlyTimer) clearTimeout(earlyTimer);
        clearTimeout(windowTimer);
        if (this.cancelActiveScan === finish) this.cancelActiveScan = null;
        this.manager.stopDeviceScan();
        resolve();
      };
      this.cancelActiveScan = finish;
      // LowLatency = listen continuously. Android's default scan modes only
      // listen for part of each cycle, which is how a meter (especially one
      // advertising every 100+ ms) could be missed inside a short window.
      this.manager.startDeviceScan(null, { allowDuplicates: false, scanMode: ScanMode.LowLatency }, (error, device) => {
        if (error) {
          this.log(`Scan error: ${error.message}`);
          return;
        }
        // Verbose-log every device the scan hears (name, localName, id, RSSI, any
        // advertised service UUIDs, and whether it matched) -- so when a meter
        // "isn't found" the Logs tab shows what WAS in the air and why each
        // device was or wasn't taken.
        if (device && !quiet) {
          const isMatch = matchesKnownMeter(device.name) || matchesKnownMeter(device.localName) || advertisesTorchBearer(device);
          this.log(
            `scan: ${isMatch ? 'MATCH ' : 'skip  '}name=${JSON.stringify(device.name)} local=${JSON.stringify(device.localName)} id=${device.id} rssi=${device.rssi}` +
              `${device.serviceUUIDs?.length ? ` svc=${device.serviceUUIDs.join(',')}` : ''}`,
            true
          );
        }
        if (matchesKnownMeter(device?.name) || matchesKnownMeter(device?.localName) || advertisesTorchBearer(device)) {
          found.set(device!.id, device!);
          if (preferId && device!.id === preferId && !earlyTimer) {
            const wait = Math.max(0, minListenMs - (Date.now() - startedAt));
            earlyTimer = setTimeout(finish, wait);
          }
        }
      });
      const windowTimer = setTimeout(finish, windowMs);
    });

    // Bridges report what is plugged into them; hang it on the Device so callers can hide empty ones.
    for (const d of found.values()) (d as any).attached = bridgeAttachedFromAdv(d.manufacturerData);
    const devices = Array.from(found.values()).sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
    if (quiet) return devices;
    this.log(`scan: finished after ${Date.now() - startedAt} ms, ${found.size} matching device(s)`, true);
    this.log(
      devices.length === 0
        ? 'No known meter models found.'
        : `Found ${devices.length} meter-like device(s): ${devices
            .map((d) => `${d.name} (${d.id})`)
            .join(', ')}`
    );
    return devices;
  }

  /** Call at the start of every connect flow: forgets any earlier cancel. */
  beginConnect(): void {
    this.abortRequested = false;
  }

  /** Cancels a connect in progress: ends the scan, drops a half-open link, and stops the retry. Safe to call at any time. */
  abortConnect(): void {
    this.abortRequested = true;
    this.log('Connect cancelled.');
    this.stopScan();
    try { this.manager.stopDeviceScan(); } catch { /* none running */ }
    const id = this.connectingId;
    if (id) this.manager.cancelDeviceConnection(id).catch(() => {});
    this.disconnect().catch(() => {});
  }

  /** Ends a scan started by scanForKnownMeters() early (it then resolves with whatever it had heard so far). No-op when none is running. */
  stopScan(): void {
    this.cancelActiveScan?.();
  }

  /**
   * Connects directly to a device you already have the ID for -- e.g. the
   * single match scanForKnownMeters() found, or whichever one the person
   * picked from the device-picker overlay when it found more than one.
   * Skips the scan-and-match-by-name step entirely, so this also works for
   * a meter whose name doesn't happen to match METER_NAME_PREFIXES.
   */
  async connectToDevice(deviceId: string): Promise<Device> {
    const authorized = await requestBlePermissions();
    if (!authorized) {
      throw new Error(
        'Bluetooth permission was denied. Enable "Nearby devices" (and Location, on older Android) for this app in Settings.'
      );
    }

    // Cheap/instant once a scan has already happened this session (the
    // common case) -- see waitForPoweredOn's own comment for why this is
    // still worth calling here too, not just in scanForKnownMeters().
    await waitForPoweredOn(this.manager);

    // A scan may still be running (e.g. scanForKnownMeters() just resolved
    // with more than one candidate, and the person is now picking from the
    // overlay) -- stop it before connecting, since some Android BLE stacks
    // get flaky about connecting while a scan is still active.
    this.stopScan();
    this.manager.stopDeviceScan();

    // Android's first GATT connect attempt sometimes fails outright (status
    // 133 and friends) even though the device is right there -- one clean
    // retry after dropping whatever half-open link that left behind fixes
    // most of those.
    let lastErr: any = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        this.log(attempt === 1 ? `Connecting to ${deviceId}...` : `Connecting to ${deviceId} (retry)...`);
        this.connectingId = deviceId;
        const device = await this.manager.connectToDevice(deviceId, { timeout: 10000 });
        return await this.finishConnecting(device);
      } catch (e: any) {
        lastErr = e;
        if (this.abortRequested) break;   // cancelled by the person: no retry
        this.log(`Connect attempt ${attempt} failed: ${e?.message ?? e}`);
        try {
          await this.manager.cancelDeviceConnection(deviceId);
        } catch {
          // nothing to cancel
        }
        if (String(e?.message ?? '').startsWith('The bridge is on')) break;   // not a flaky connect: nothing is plugged in, a retry won't change that
        if (attempt < 2) await new Promise<void>((r) => setTimeout(() => r(), 700));
      } finally {
        this.connectingId = null;
      }
    }
    throw lastErr;
  }

  /** Shared post-connect setup: service/characteristic discovery, MTU request, subscribing, and wiring the disconnect listener. Called from connectToDevice() -- the only way to connect now, whether it's the single match scanForKnownMeters() found or a pick from the device-picker overlay. */
  private async finishConnecting(found: Device): Promise<Device> {
    this.log('Discovering services...');
    let connected = await found.discoverAllServicesAndCharacteristics();

    // Android's default MTU (23 bytes) causes excessive fragmentation --
    // request a larger one to match what the vendor app uses. Harmless
    // no-op on iOS, which negotiates MTU automatically.
    try {
      connected = await connected.requestMTU(247);
      this.log(`MTU ${connected.mtu}`, true);
    } catch (e) {
      this.log(`requestMTU failed (continuing anyway): ${describeBleError(e)}`);
    }

    let isTb = isTorchBearerName(connected.name) || isTorchBearerName(connected.localName);
    if (!isTb) {
      try {
        isTb = (await connected.services()).some((sv) => sv.uuid.toLowerCase() === TB_SERVICE_UUID);
      } catch {
        // fall through -- treated as a regular meter
      }
    }
    if (isTb) {
      return this.finishConnectingTorchBearer(connected);
    }
    this.tbMode = false;

    this.device = connected;
    // Fire-and-forget: persisted so a FUTURE MeterConnection instance (e.g.
    // after an app/JS reload) can find and clear this exact connection via
    // resetStaleConnection() below, even though it has no memory of this
    // one ever having existed. Not fatal if it fails (Keychain unavailable,
    // etc.) -- it only degrades resetStaleConnection() back to a no-op.
    saveLastDeviceId(connected.id).catch((e) => this.log(`Failed to persist last device id: ${e}`));
    await this.discoverAndPickCharacteristic(connected);
    // Same reasoning as saveLastDeviceId above, but for the SERVICE (rather
    // than one specific device) -- see resetStaleConnection() below for why
    // this is what lets it clear ANY currently-connected meter-like device
    // on next launch, not just this exact one.
    saveLastServiceUuid(this.serviceUuid).catch((e) => this.log(`Failed to persist last service uuid: ${e}`));
    await this.subscribe();

    // Notice when the meter actually drops the link (powered off, walked
    // out of range, etc.) so the app can reflect that instead of showing
    // "Connected" forever after the fact. Replaces any listener from a
    // previous connection attempt on this same MeterConnection instance.
    this.disconnectSubscription?.remove();
    this.disconnectSubscription = connected.onDisconnected((error) => {
      this.log(`Meter disconnected${error ? `: ${describeBleError(error)}` : ''} (last notification ${this.msSinceLastNotify()} ago)`);
      this.device = null;
      this.characteristic = null;
      this.notifySubscription = null;
      this.siblingSubscriptions.forEach((s) => s.remove());
      this.siblingSubscriptions = [];
      this.onDisconnectedCallback();
    });

    return connected;
  }

  /** True when the connected device is a Torch Bearer bridge rather than an HPCS meter. */
  /** The latest bridge status (null when not on a Torch Bearer bridge). kind 1 = a ColorMunki is behind it. */
  getTbMeterStatus(): TbMeterStatus | null {
    return this.tbMeterStatus;
  }

  /** Calls back whenever the bridge status changes (ColorMunki dial moved, calibration done...). Returns an unsubscribe function. */
  onTbMeterStatus(cb: (s: TbMeterStatus | null) => void): () => void {
    this.tbStatusListeners.add(cb);
    return () => {
      this.tbStatusListeners.delete(cb);
    };
  }

  private setTbMeterStatus(s: TbMeterStatus | null): void {
    const stamped = s ? { ...s, receivedAt: Date.now() } : null;
    this.tbMeterStatus = stamped;
    this.tbStatusListeners.forEach((cb) => cb(stamped));
  }

  /** TKLamp tester behind the bridge: called for every live reading (result packet 06, about 4-5 a second). */
  onTkSample(cb: (s: TkSample) => void): () => void {
    this.tkListeners.add(cb);
    return () => {
      this.tkListeners.delete(cb);
    };
  }

  isTorchBearer(): boolean {
    return this.tbMode && this.isConnected();
  }

  /** Torch Bearer connection setup: find the bridge's characteristics, subscribe to results + status, and wire the disconnect listener. */
  private async finishConnectingTorchBearer(connected: Device): Promise<Device> {
    this.log('hCRI Bridge detected -- setting up its service...');
    const chars = await connected.characteristicsForService(TB_SERVICE_UUID);
    const find = (uuid: string) => chars.find((c) => c.uuid.toLowerCase() === uuid);
    const cmd = find(TB_CMD_UUID);
    const res = find(TB_RESULT_UUID);
    const sta = find(TB_STATUS_UUID);
    if (!cmd || !res || !sta) {
      await connected.cancelConnection().catch(() => {});
      throw new Error('This Torch Bearer is missing its expected Bluetooth service -- is the bridge firmware up to date?');
    }
    // A bridge with no spectrometer plugged into it still answers Bluetooth. Its status reads state 3 until the
    // spectrometer connects, so refuse the connection instead of showing "Connected" for a meter that isn't there.
    // (Older bridge firmware always reads 0 here, so it connects as before.)
    try {
      const first = await sta.read();
      if (first?.value) {
        const st = new Uint8Array(Buffer.from(first.value, 'base64'));
        this.log(`Bridge status on connect: state ${st[0]}`, true);
        this.setTbMeterStatus(parseTbStatus(st));
        if (st[0] === TB_STATE_ERROR) {
          if (IS_DEV_BUILD) {
            // Developer builds keep the connection: Settings -> Simulate bridge instrument can make the bridge act as one.
            this.log('Bridge has no instrument plugged in -- staying connected (developer build; use Settings > Simulate bridge instrument)');
          } else {
            await connected.cancelConnection().catch(() => {});
            throw new Error('The bridge is on, but no instrument is plugged into it. Plug the Torch Bearer, ColorMunki or TKLamp tester in, then connect again.');
          }
        }
      }
    } catch (e: any) {
      if (e instanceof Error && e.message.startsWith('The bridge is on')) throw e;
      this.log(`Could not read the bridge status (continuing): ${describeBleError(e)}`);
    }
    // Remember what the bridge already holds, so only a reading taken after this point counts as new.
    this.tbLastSig = null;
    try {
      const held = await res.read();
      if (held?.value) {
        const sm = parseTbSummary(new Uint8Array(Buffer.from(held.value, 'base64')));
        if (sm) this.tbLastSig = tbSummarySignature(sm);
      }
    } catch (e: any) {
      this.log(`Could not read the bridge's last reading (continuing): ${describeBleError(e)}`, true);
    }
    this.tbMode = true;
    this.tbStatusChar = sta;
    this.tbIgnoreUntil = 0;
    this.device = connected;
    this.characteristic = cmd; // so isConnected() works unchanged
    this.serviceUuid = TB_SERVICE_UUID;
    this.characteristicUuid = TB_CMD_UUID;
    saveLastDeviceId(connected.id).catch((e) => this.log(`Failed to persist last device id: ${e}`));

    // Screen orientation: send the Settings choice now (if there is one) and again whenever it changes.
    this.tbFlipUnsub?.();
    this.tbFlipUnsub = onTbFlip((f) => {
      this.sendTorchBearerFlip(f).catch(() => {});
    });
    activeBridge = this;
    setBridgeLinked(true);
    const wantFlip = getTbFlip();
    if (wantFlip !== null) this.sendTorchBearerFlip(wantFlip).catch(() => {});

    // Developer builds: simulated instrument (command 07). Sent now if one was chosen, and again whenever the choice changes.
    this.tbSimUnsub?.();
    this.tbSimUnsub = null;
    if (IS_DEV_BUILD) {
      const unSim = onBridgeSim((k) => {
        this.sendBridgeSim(k).catch(() => {});
      });
      const unPress = onBridgePressRequest((w) => {
        this.writeBridgeCommand(bridgeButtonCommandB64(w), `press the ${w} button`).catch(() => {});
      });
      this.tbSimUnsub = () => { unSim(); unPress(); };
      const wantSim = getBridgeSim();
      if (wantSim !== null) this.sendBridgeSim(wantSim).catch(() => {});
    }

    this.tbSubs.forEach((x) => x.remove());
    this.tbReassembler.reset();
    // ColorMunki raw data (bridge packet 05): one log line each, for the bridge's tools/munki_diag.py.
    this.tbReassembler.onDiag = (id, bytes) =>
      this.log(`ColorMunki diag ${id} (${bytes.length} bytes): ${Buffer.from(bytes).toString('base64')}`);
    this.tbSubs = [
      res.monitor((error, char) => {
        if (error) {
          this.log(`Bridge result notification error: ${error.message}`);
          return;
        }
        if (!char?.value) return;
        const arr = new Uint8Array(Buffer.from(char.value, 'base64'));
        if (arr[0] === 0x07) {   // the bridge's own button was pressed or let go (simulation only): not part of a spectrum
          const be = parseBridgeButton(arr);
          if (be) {
            this.log(`Bridge: ${bridgeButtonText(be, getBridgeSim())}`);
            emitBridgeButton(be);
            // TKLamp simulation: the top button is the run's Start / Stop (same as the Start run button in the bottom bar).
            if (getBridgeSim() === 3 && be.button === 'top' && !be.pressed) toggleTkRun();
          }
          return;
        }
        if (arr[0] === 0x08) {   // 08 01: Live was started with the bridge's own button; the app goes into Live as well
          if (arr[1] === 1) {
            this.log('Bridge: Live started with the bridge button');
            this.tbLiveFromBridgeUntil = Date.now() + 4000;
            this.tbButtonHandlers.liveStarted?.();
          }
          return;
        }
        if (arr[0] === 0x06) {   // TKLamp live reading: not part of a spectrum, and too frequent to log
          const ts = parseTkSample(arr);
          if (ts) this.tkListeners.forEach((cb) => cb(ts));
          return;
        }
        this.log(`<- Bridge result (${arr.length}B): ${toHex(arr.subarray(0, 12))}${arr.length > 12 ? ' ...' : ''}`, true);
        try {
          const scan = this.tbReassembler.push(arr);
          if (scan && this.tbLive) {
            this.tbLastSig = tbSummarySignature(scan.summary);
            this.tbLive.onResult(tbToMeterResult(scan, connected.name ?? connected.localName ?? 'Torch Bearer', this.tbMeterStatus?.kind ?? 0, this.tbMeterStatus?.fwCorrected ?? false, this.tbMeterStatus?.highRes ?? false));
          } else if (scan && this.tbLiveDrain) {
            this.log('Bridge: dropped a Live result that was still on its way', true);
          } else if (scan && !this.tbWaiter && this.tbIgnoreUntil > Date.now()) {
            this.tbIgnoreUntil = 0;
            this.tbLastSig = tbSummarySignature(scan.summary);
            this.log('Bridge: dropped the result of a cancelled reading');
          } else if (scan && this.tbWaiter) {
            const w = this.tbWaiter;
            this.tbWaiter = null;
            this.tbLastSig = tbSummarySignature(scan.summary);
            this.log(`Bridge scan complete: ${scan.spectrum.length} points, exposure ${scan.summary.exposureMs.toFixed(1)} ms, status ${scan.summary.status}`);
            w.resolve(tbToMeterResult(scan, connected.name ?? connected.localName ?? 'Torch Bearer', this.tbMeterStatus?.kind ?? 0, this.tbMeterStatus?.fwCorrected ?? false, this.tbMeterStatus?.highRes ?? false));
          } else if (scan && tbSummarySignature(scan.summary) === this.tbLastSig) {
            this.log('Bridge re-sent a reading the app already has -- ignoring it');
          } else if (scan && this.tbButtonHandlers.result) {
            // Nobody here asked for it: the button on the bridge started this scan, and the app takes the reading as its own.
            this.tbLastSig = tbSummarySignature(scan.summary);
            this.log(`Bridge button scan complete: ${scan.spectrum.length} points, exposure ${scan.summary.exposureMs.toFixed(1)} ms`);
            this.tbButtonHandlers.result(tbToMeterResult(scan, connected.name ?? connected.localName ?? 'Torch Bearer', this.tbMeterStatus?.kind ?? 0, this.tbMeterStatus?.fwCorrected ?? false, this.tbMeterStatus?.highRes ?? false));
          }
        } catch (e: any) {
          this.tbReassembler.reset();
          if (this.tbWaiter) {
            const w = this.tbWaiter;
            this.tbWaiter = null;
            w.reject(e instanceof Error ? e : new Error(String(e)));
          }
        }
      }),
      sta.monitor((error, char) => {
        if (error || !char?.value) return;
        const arr = new Uint8Array(Buffer.from(char.value, 'base64'));
        const st = parseTbStatus(arr);
        this.log(`<- Bridge status: state ${st.state} try ${st.reason}${st.kind === TB_KIND_COLORMUNKI ? ` (ColorMunki dial ${st.dialKnown ? st.dial : '?'}, ${st.calibrated ? `calibrated${st.highGainReady ? ', high gain ready' : ''}${st.highRes ? ', high resolution' : ''}` : 'not calibrated'})` : ''}`, true);
        this.setTbMeterStatus(st);
        const ignoring = this.tbIgnoreUntil > Date.now();
        // Live: the bridge goes back to ready (stopped, or its button was pressed) or reports an error: Live is over.
        // State 2 / 1 alternate while it is running and are not an ending.
        if (arr[0] === 0 || arr[0] === TB_STATE_ERROR || arr[0] === TB_STATE_FAILED || arr[0] === 4) {
          this.tbLiveDrain = false;
          const live = this.tbLive;
          if (live) {
            this.tbLive = null;
            live.onEnd(arr[0] === TB_STATE_ERROR || arr[0] === TB_STATE_FAILED ? new Error(arr[0] === TB_STATE_ERROR ? 'The Torch Bearer stopped responding -- check that the spectrometer is plugged into the bridge.' : colorMunkiFailMessage(st.reason)) : undefined);
          }
        }
        // Ready, failed or no instrument: a cancelled reading is over, so stop ignoring results.
        if (arr[0] === 0 || arr[0] === TB_STATE_FAILED || arr[0] === TB_STATE_ERROR) this.tbIgnoreUntil = 0;
        if (arr[0] === TB_STATE_SCANNING && !this.tbWaiter && !this.tbCalWaiter && !ignoring && !this.tbLive && !this.tbLiveDrain && this.tbLiveFromBridgeUntil < Date.now()) this.tbButtonHandlers.started?.();
        if (arr[0] === TB_STATE_ERROR && this.tbWaiter) {
          const w = this.tbWaiter;
          this.tbWaiter = null;
          w.reject(new Error('The Torch Bearer could not scan -- check that the spectrometer is plugged into it.'));
        }
        if (arr[0] === TB_STATE_FAILED) {
          const msg = colorMunkiFailMessage(st.reason);
          if (this.tbWaiter) {
            const w = this.tbWaiter;
            this.tbWaiter = null;
            w.reject(new Error(msg));
          }
          if (this.tbCalWaiter) {
            const w = this.tbCalWaiter;
            this.tbCalWaiter = null;
            w.reject(new Error(msg));
          }
        }
        // Back to ready: a ColorMunki calibration finished (and, for one started with the bridge's button, nothing else is coming).
        if (arr[0] === 0 || arr[0] === TB_STATE_FAILED) {
          if (this.tbCalWaiter && arr[0] === 0 && st.calibrated) {
            const w = this.tbCalWaiter;
            this.tbCalWaiter = null;
            w.resolve();
          }
          if (!this.tbWaiter) this.tbButtonHandlers.idle?.();
        }
      }),
    ];

    this.disconnectSubscription?.remove();
    this.disconnectSubscription = connected.onDisconnected((error) => {
      this.log(`Bridge disconnected${error ? `: ${describeBleError(error)}` : ''}`);
      this.device = null;
      this.characteristic = null;
      this.tbStatusChar = null;
      this.tbSubs.forEach((x) => x.remove());
      this.tbSubs = [];
      this.tbFlipUnsub?.();
      this.tbFlipUnsub = null;
      this.tbSimUnsub?.();
      this.tbSimUnsub = null;
      if (activeBridge === this) { activeBridge = null; setBridgeLinked(false); }
      if (this.tbWaiter) {
        const w = this.tbWaiter;
        this.tbWaiter = null;
        w.reject(new Error('Torch Bearer disconnected during the scan.'));
      }
      if (this.tbCalWaiter) {
        const w = this.tbCalWaiter;
        this.tbCalWaiter = null;
        w.reject(new Error('Torch Bearer disconnected during the calibration.'));
      }
      if (this.tbLive) {
        const live = this.tbLive;
        this.tbLive = null;
        live.onEnd(new Error('The bridge disconnected.'));
      }
      this.tbLiveDrain = false;
      this.setTbMeterStatus(null);
      this.tbMode = false;
      this.onDisconnectedCallback();
    });
    return connected;
  }

  /**
   * Takes one reading on a connected Torch Bearer: writes the scan command,
   * then waits for the bridge to finish (it auto-exposes, which can take a
   * few seconds -- up to ~2 s per attempt in dim light) and stream the
   * spectrum back. Rejects on a bridge error, a disconnect, or the timeout.
   */
  /**
   * Cancels the bridge reading or ColorMunki calibration in progress (also one started with the bridge's button):
   * the waiting call rejects at once with TB_CANCELLED_ERROR, the bridge is told to stop (command 05), and any result
   * it still sends for that reading is dropped.
   */
  async cancelTorchBearerReading(): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic) return;
    this.tbIgnoreUntil = Date.now() + 60000;
    const err = new Error('Reading cancelled');
    err.name = TB_CANCELLED_ERROR;
    const w = this.tbWaiter;
    const cw = this.tbCalWaiter;
    this.tbWaiter = null;
    this.tbCalWaiter = null;
    w?.reject(err);
    cw?.reject(err);
    this.log('Bridge: cancelling the reading');
    try {
      await this.characteristic.writeWithResponse(TB_CMD_CANCEL_B64);
    } catch (e: any) {
      this.log(`Could not send the cancel to the bridge: ${describeBleError(e)}`);
    }
  }

  /**
   * Reads the bridge status again (e.g. when the app comes back to the foreground, where a notification about the
   * ColorMunki dial may have been missed) and passes it on exactly like a notification.
   */
  async refreshTorchBearerStatus(): Promise<void> {
    if (!this.isTorchBearer() || !this.tbStatusChar) return;
    try {
      const c = await this.tbStatusChar.read();
      if (!c?.value) return;
      const st = parseTbStatus(new Uint8Array(Buffer.from(c.value, 'base64')));
      this.log(`Bridge status (refreshed): state ${st.state}${st.kind === TB_KIND_COLORMUNKI ? `, ColorMunki dial ${st.dialKnown ? st.dial : '?'}` : ''}`, true);
      this.setTbMeterStatus(st);
    } catch (e: any) {
      this.log(`Could not refresh the bridge status: ${describeBleError(e)}`, true);
    }
  }

  /**
   * Torch Bearer only: starts Live. The bridge keeps scanning and sends every locked result, each handed to onResult, until
   * stopTorchBearerLive(). onEnd fires once if the bridge ends it by itself (error, unplugged, its own button).
   * Rejects at once if the command cannot be written; a bridge whose firmware does not know Live stays silent, so callers
   * should time out on "no result".
   */
  /** Joins a Live the bridge started itself (its own button): no command is sent; results and the end come as usual. */
  attachTorchBearerLive(onResult: (r: MeterResult) => void, onEnd: (err?: Error) => void): void {
    if (!this.isTorchBearer() || this.tbWaiter || this.tbLive) return;
    this.tbReassembler.reset();
    this.tbLiveDrain = false;
    this.tbLive = { onResult, onEnd };
    this.log('Bridge: joined Live');
  }

  async startTorchBearerLive(onResult: (r: MeterResult) => void, onEnd: (err?: Error) => void): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic) throw new Error('Not connected to a Torch Bearer');
    if (this.tbWaiter || this.tbLive) throw new Error('A Torch Bearer scan is already running');
    this.tbReassembler.reset();
    this.tbLiveDrain = false;
    this.tbLive = { onResult, onEnd };
    this.log('Bridge: starting Live (06)');
    try {
      await this.characteristic.writeWithResponse(TB_CMD_LIVE_B64);
    } catch (e) {
      this.tbLive = null;
      throw e;
    }
  }

  /**
   * Stops Torch Bearer Live. Results still in flight are dropped (`dropInFlight`; pass false when Live never produced
   * anything, e.g. the bridge firmware does not know it, so a scan taken straight afterwards is not swallowed). Safe to call twice.
   */
  async stopTorchBearerLive(dropInFlight = true): Promise<void> {
    if (!this.tbLive) return;
    this.tbLive = null;
    if (dropInFlight) {
      this.tbLiveDrain = true;
      // The bridge says "ready" when it has stopped; if that never arrives, stop dropping results after a while.
      setTimeout(() => { this.tbLiveDrain = false; }, 8000);
    }
    if (!this.characteristic) return;
    this.log('Bridge: stopping Live (05)');
    try {
      await this.characteristic.writeWithResponse(TB_CMD_CANCEL_B64);
    } catch (e: any) {
      this.log(`Could not send the stop to the bridge: ${describeBleError(e)}`);
    }
  }

  async takeTorchBearerReading(timeoutMs = 60000): Promise<MeterResult> {
    if (!this.isTorchBearer() || !this.characteristic) throw new Error('Not connected to a Torch Bearer');
    if (this.tbWaiter) throw new Error('A Torch Bearer scan is already running');
    this.tbReassembler.reset();
    const result = new Promise<MeterResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.tbWaiter) {
          this.tbWaiter = null;
          reject(new Error('Timed out waiting for the Torch Bearer to finish scanning.'));
        }
      }, timeoutMs);
      this.tbWaiter = {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
    });
    this.log('Bridge: sending scan command');
    try {
      await this.characteristic.writeWithResponse(TB_CMD_SCAN_B64);
    } catch (e) {
      this.tbWaiter = null;
      throw e;
    }
    return result;
  }

  /**
   * ColorMunki only: the same scan command, sent while the dial is on the calibration position, makes the bridge take its
   * dark reference instead of a reading. Resolves when the bridge reports it is calibrated.
   */
  async calibrateTorchBearer(timeoutMs = 45000): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic) throw new Error('Not connected to a ColorMunki');
    if (this.tbCalWaiter || this.tbWaiter) throw new Error('The meter is already busy');
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.tbCalWaiter) {
          this.tbCalWaiter = null;
          reject(new Error('Timed out waiting for the ColorMunki to calibrate.'));
        }
      }, timeoutMs);
      this.tbCalWaiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
    });
    this.log('ColorMunki: sending the calibrate command');
    try {
      await this.characteristic.writeWithResponse(TB_CMD_SCAN_B64);
    } catch (e) {
      this.tbCalWaiter = null;
      throw e;
    }
    return done;
  }

  /**
   * Asks the bridge to send its last reading again. The app calls this when it comes back to the foreground, to pick up
   * a reading taken with the bridge's button while the phone was not listening; a reading the app already has is ignored.
   */
  /** Tells a connected Torch Bearer which way up to draw its screen (it keeps the choice itself). Older firmware ignores the command. */
  private async sendTorchBearerFlip(flipped: boolean): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic) return;
    try {
      this.log(`Bridge: display ${flipped ? 'turned 180 degrees' : 'standard way up'}`, true);
      await this.characteristic.writeWithResponse(flipped ? TB_CMD_FLIP_ON_B64 : TB_CMD_FLIP_OFF_B64);
    } catch (e: any) {
      this.log(`Could not set the bridge display orientation: ${describeBleError(e)}`);
    }
  }

  /** Developer builds: restarts the bridge. It drops the link as it goes, so a failed write is expected. */
  async sendBridgeReset(): Promise<void> {
    if (!this.characteristic) return;
    this.log('Bridge: restart');
    try {
      await this.characteristic.writeWithResponse(BRIDGE_RESET_CMD_B64);
    } catch {
      // the bridge restarted before it could answer
    }
  }

  /** Developer builds: a simulation command (button press from the phone, TKLamp run state). Older firmware ignores it. */
  private async writeBridgeCommand(b64: string, what: string): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic) return;
    try {
      await this.characteristic.writeWithResponse(b64);
    } catch (e: any) {
      this.log(`Could not ${what} on the bridge: ${describeBleError(e)}`);
    }
  }

  /** Developer builds, simulated TKLamp: tells the bridge whether a run is going, so its screen reads RECORDING RUN during one. */
  sendBridgeRunState(running: boolean): Promise<void> {
    return this.writeBridgeCommand(bridgeRunStateCommandB64(running), 'send the run state');
  }

  /** Developer builds: asks the bridge to act as an instrument that is not plugged in (0 = stop). Older firmware ignores the command. */
  private async sendBridgeSim(kind: BridgeSimKind): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic) return;
    try {
      this.log(`Bridge: simulate ${kind === 0 ? 'off' : kind === 1 ? 'Torch Bearer' : kind === 2 ? 'ColorMunki' : 'TKLamp tester'}`);
      await this.characteristic.writeWithResponse(bridgeSimCommandB64(kind));
    } catch (e: any) {
      this.log(`Could not set the bridge simulation: ${describeBleError(e)}`);
    }
  }

  async requestTorchBearerLastReading(): Promise<void> {
    if (!this.isTorchBearer() || !this.characteristic || this.tbWaiter) return;
    this.log('Bridge: asking for the last reading (catching up)', true);
    await this.characteristic.writeWithResponse(TB_CMD_RESEND_B64);
  }

  /**
   * One-time discovery/logging step. Logs every service + characteristic
   * UUID the device exposes, along with its properties (write/notify/etc),
   * then picks the one that looks like the data channel: writable AND
   * notifying. This is how you find the real UUIDs to hardcode in
   * protocol.ts -- read the logs after your first successful connection
   * (turn on Verbose Logging in Settings first; the per-characteristic
   * list below is logged as verbose).
   *
   * If METER_SERVICE_UUID_PLACEHOLDER / METER_CHARACTERISTIC_UUID_PLACEHOLDER
   * have already been replaced with real values in protocol.ts, this still
   * runs (cheap) but prefers the hardcoded UUID if it's actually present,
   * falling back to auto-detection only if it isn't found -- e.g. if a
   * firmware update ever changes it.
   */
  private async discoverAndPickCharacteristic(device: Device): Promise<void> {
    const services = await device.services();
    let candidate: Characteristic | null = null;
    let hardcodedMatch: Characteristic | null = null;
    // Every OTHER write+notify characteristic found alongside the chosen
    // one -- see the comment in subscribe() below for why these get
    // monitored too (purely for diagnostic logging, not fed into
    // handleNotification/the reassembly state machine at all).
    this.siblingCandidates = [];

    for (const service of services) {
      const chars = await service.characteristics();
      for (const c of chars) {
        const props = [
          c.isWritableWithResponse || c.isWritableWithoutResponse ? 'write' : null,
          c.isNotifiable ? 'notify' : null,
          c.isReadable ? 'read' : null,
        ]
          .filter(Boolean)
          .join('+');
        this.log(`  service ${service.uuid} / char ${c.uuid} [${props}]`, true);

        if (
          service.uuid.toLowerCase() === this.serviceUuid.toLowerCase() &&
          c.uuid.toLowerCase() === this.characteristicUuid.toLowerCase()
        ) {
          hardcodedMatch = c;
        }

        const writable = c.isWritableWithResponse || c.isWritableWithoutResponse;
        if (writable && c.isNotifiable) {
          if (!candidate) {
            candidate = c;
          } else {
            this.siblingCandidates.push(c);
          }
        }
      }
    }

    const chosen = hardcodedMatch ?? candidate;
    if (!chosen) {
      throw new Error(
        'Could not find a write+notify characteristic on this device. Check the logged service/characteristic list above.'
      );
    }
    if (!hardcodedMatch) {
      this.log(
        `NOTE: hardcoded UUID not found on this device -- auto-detected ${chosen.serviceUUID} / ${chosen.uuid} instead. ` +
          `If this is expected (first run, or a different firmware), copy these into protocol.ts.`
      );
    }
    // hardcodedMatch, if set, was never added to siblingCandidates in the
    // loop above (it's found by UUID match, not by the candidate-picking
    // logic) -- nothing to do there, but worth noting `candidate` itself
    // could end up equal to `chosen` (the common case) or be a genuinely
    // different characteristic than hardcodedMatch; either way it was
    // already excluded from siblingCandidates by the `if (!candidate)`
    // check, so siblingCandidates never double-lists whatever `chosen`
    // ends up being.
    this.siblingCandidates = this.siblingCandidates.filter(
      (c) => c.uuid.toLowerCase() !== chosen.uuid.toLowerCase()
    );

    this.characteristic = chosen;
    this.serviceUuid = chosen.serviceUUID;
    this.characteristicUuid = chosen.uuid;
  }

  private async subscribe(): Promise<void> {
    if (!this.device || !this.characteristic) throw new Error('Not connected');

    this.notifySubscription = this.characteristic.monitor((error, char) => {
      if (error) {
        this.log(`Notification error: ${describeBleError(error)}`);
        return;
      }
      if (!char?.value) return;
      const bytes = Buffer.from(char.value, 'base64');
      const arr = new Uint8Array(bytes);
      // Pure traffic logging -- every raw notification, exactly as it
      // arrived off the radio, before handleNotification below does
      // anything with it (reassembly, or deciding it's a short reply).
      // Deliberately just a log() call: it reads arr but doesn't touch any
      // state this class or takeMeasurement.ts's completion-detection
      // logic uses, so there's nothing here that can change behavior --
      // only what shows up in the Logs tab. This is the one thing the
      // higher-level "Confirmed test end" / "Integration time stable"
      // logs can never show: whether the meter is replying AT ALL, and
      // with what actual bytes, independent of whatever this app's own
      // parsing thinks those bytes mean.
      const now = Date.now();
      const gap = this.lastNotifyAt ? now - this.lastNotifyAt : -1;
      this.lastNotifyAt = now;
      this.notifyBytes += arr.length;
      const shown = this.compactNotifyLog && arr.length > 32 ? `${toHex(arr.slice(0, 16))} ...` : toHex(arr);
      this.log(`<- notify [${this.characteristicUuid.slice(4, 8)}] (${arr.length}B, +${gap}ms): ${shown}`, true);
      this.handleNotification(arr);
    });

    // Diagnostic only: this device advertised MORE than one write+notify
    // characteristic under the same service (e.g. ffe1/ffe2/ffe3 all at
    // once) -- everything above only ever writes to and listens on
    // whichever ONE got picked as `this.characteristic`. If this firmware
    // actually splits traffic across those siblings (state/config replies
    // on a different one than spectrum data, say), a reply this app is
    // waiting for could be arriving the whole time on a characteristic
    // nothing is listening to. Subscribing here too -- logging only,
    // never calling handleNotification -- is a safe way to find out: it
    // can only ever ADD log lines, never change what the real data path
    // does with anything.
    this.siblingSubscriptions.forEach((s) => s.remove());
    this.siblingSubscriptions = this.siblingCandidates.map((c) =>
      c.monitor((error, char) => {
        if (error) return; // expected/noisy on some stacks for an unused characteristic -- not worth logging
        if (!char?.value) return;
        const bytes = Buffer.from(char.value, 'base64');
        const arr = new Uint8Array(bytes);
        this.log(`<- notify [${c.uuid.slice(4, 8)}] (SIBLING, not used by app) (${arr.length}B): ${toHex(arr)}`, true);
      })
    );
  }

  /**
   * Reassembles fragmented notifications. Short replies (8C 03, 8C 05, 8C 00)
   * arrive whole in a single notification -- no framing. The 8C 13 result
   * response is length-prefixed (4-byte header: echo of 8C 13 + big-endian
   * uint16 body length) and fragments across many notifications; buffer
   * until the declared length is reached, then strip the header and emit
   * the body.
   */
  private handleNotification(chunk: Uint8Array): void {
    if (this.collectingWave) {
      this.waveBuffer.push(...Array.from(chunk));
      this.maybeEmitWave();
      return;
    }
    if (!this.collecting && chunk.length >= 2 && chunk[0] === 0x8c && chunk[1] === 0x3a) {
      this.waveBuffer = Array.from(chunk);
      this.collectingWave = true;
      this.maybeEmitWave();
      return;
    }
    if (!this.collecting) {
      // Is this the start of a new 8C 13 (length-prefixed) response?
      if (chunk.length >= 4 && chunk[0] === 0x8c && chunk[1] === 0x13) {
        this.declaredBodyLength = (chunk[2] << 8) | chunk[3];
        this.buffer = Array.from(chunk);
        this.collecting = true;
        this.maybeEmitCollected();
        return;
      }

      // Otherwise it's a short, unframed reply -- emit immediately.
      if (chunk.length >= 2 && chunk[0] === 0x8c) {
        this.messageListeners.forEach((l) => l({ subCommand: chunk[1], body: chunk }));
      }
      return;
    }

    // Mid-reassembly: append and check.
    this.buffer.push(...Array.from(chunk));
    this.maybeEmitCollected();
  }

  private maybeEmitWave(): void {
    if (this.waveBuffer.length < FLICKER_WAVE_REPLY_BYTES) return;
    const body = Uint8Array.from(this.waveBuffer.slice(2, FLICKER_WAVE_REPLY_BYTES));
    this.collectingWave = false;
    this.waveBuffer = [];
    this.messageListeners.forEach((l) => l({ subCommand: 0x3a, body }));
  }

  private maybeEmitCollected(): void {
    const totalExpected = RESULT_HEADER_LENGTH + this.declaredBodyLength;
    if (this.buffer.length < totalExpected) return;

    const full = Uint8Array.from(this.buffer.slice(0, totalExpected));
    const body = full.slice(RESULT_HEADER_LENGTH); // strip the 4-byte echo+length header
    this.messageListeners.forEach((l) => l({ subCommand: full[1], body }));

    this.collecting = false;
    this.buffer = [];
    this.declaredBodyLength = 0;
  }

  /** Resets reassembly state. Call this at the start of every measurement, defensively -- a stray in-flight response from previous churn should never bleed into the next measurement's parsing. */
  resetReassemblyState(): void {
    this.collectingWave = false;
    this.waveBuffer = [];
    this.collecting = false;
    this.buffer = [];
    this.declaredBodyLength = 0;
  }

  async sendCommand(bytes: number[]): Promise<void> {
    if (!this.characteristic) throw new Error('Not connected');
    if (this.tbMode) throw new Error('That feature is not available on the Torch Bearer.');
    const base64 = Buffer.from(bytes).toString('base64');
    // Same reasoning as the notify-side log in subscribe() above: pure
    // logging, no effect on control flow. Pairing "-> write" with "<-
    // notify" in the Logs tab makes it possible to see, command by
    // command, exactly which writes get an answer and which don't --
    // e.g. if 8C 0E 01 (start test) never gets so much as one notify back
    // at all, that's a very different problem (and points somewhere very
    // different) than getting 8C 05 replies that just never stabilize.
    this.log(`-> write (${bytes.length}B): ${toHex(bytes)}`, true);
    const t0 = Date.now();
    try {
      await this.characteristic.writeWithoutResponse(base64);
    } catch (e: any) {
      // Not verbose: a failed write is exactly the "app side stuck" evidence a freeze report needs.
      this.log(`Write FAILED after ${Date.now() - t0}ms (${toHex(bytes)}): ${describeBleError(e)}`);
      throw e;
    }
    const took = Date.now() - t0;
    if (took > 100) this.log(`   (write ${toHex(bytes)} took ${took}ms to hand to the Bluetooth stack)`, true);
  }

  /** Diagnostics: how long since ANY notification arrived, e.g. "12.3s" ("never" if none yet). */
  msSinceLastNotify(): string {
    return this.lastNotifyAt ? `${((Date.now() - this.lastNotifyAt) / 1000).toFixed(1)}s` : 'never';
  }

  /** Diagnostics: shorten the hex of big notifications in the verbose log (Flicker waveforms). */
  setCompactNotifyLog(on: boolean): void {
    this.compactNotifyLog = on;
  }

  /**
   * Diagnostics, called after a request goes unanswered: asks the Bluetooth stack whether it still thinks the
   * link is up and what the signal is. Bounded to 2s and never throws. Answers "meter silent but link up" vs "stack stuck".
   */
  async diagnoseLink(): Promise<string> {
    const dev = this.device;
    if (!dev) return 'no device';
    const withTimeout = <T,>(p: Promise<T>): Promise<T | 'timeout'> =>
      Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 2000))]);
    try {
      const up = await withTimeout(dev.isConnected());
      let rssi: string = 'n/a';
      if (up === true) {
        const r = await withTimeout(dev.readRSSI());
        rssi = r === 'timeout' ? 'timeout' : String((r as Device).rssi);
      }
      return `stack says connected=${up}, rssi=${rssi}, last notification ${this.msSinceLastNotify()} ago`;
    } catch (e: any) {
      return `link check failed: ${describeBleError(e)}`;
    }
  }

  /**
   * Asks the meter for its battery level (8C C3 -- see protocol.ts) and
   * resolves with the parsed reply, or null if there's no (valid) answer
   * within timeoutMs. Never throws, and never touches measurement state --
   * it only adds a short-lived message listener of its own, so a failed or
   * ignored battery read can't affect connecting or measuring. Callers
   * should avoid starting it while a measurement is in flight.
   */
  readBattery(timeoutMs = 1500): Promise<BatteryStatus | null> {
    if (!this.isConnected() || this.tbMode) return Promise.resolve(null); // the Torch Bearer bridge has no battery report
    return new Promise((resolve) => {
      let settled = false;
      let off: () => void = () => {};
      const timer = setTimeout(() => finish(null), timeoutMs);
      const finish = (value: BatteryStatus | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        off();
        resolve(value);
      };
      off = this.onMessage((msg) => {
        if (msg.subCommand !== CMD_READ_BATTERY[1]) return;
        const parsed = parseBatteryReply(msg.body);
        this.log(
          `Battery reply (${toHex(msg.body)}): ${parsed ? `${parsed.percent}%${parsed.charging ? ', charging' : ''}` : 'unrecognized'}`,
          true
        );
        finish(parsed);
      });
      this.sendCommand(CMD_READ_BATTERY).catch(() => finish(null));
    });
  }

  isConnected(): boolean {
    return this.device !== null && this.characteristic !== null;
  }

  /** The connected device's advertised name (e.g. "HPCS-310-0326030"), or null if not connected. Used to pick the right field-offset map for parseResult, since different models lay their result body out differently. */
  getDeviceName(): string | null {
    return this.device?.name ?? (this.tbMode ? 'Torch Bearer' : null);
  }

  /** The connected device's BLE identifier, or null if not connected. Used by takeMeasurement()'s reconnect-per-reading experiment to reconnect to the SAME physical meter via connectToDevice() rather than re-running the name-prefix scan. */
  getDeviceId(): string | null {
    return this.device?.id ?? null;
  }

  /** 'PoweredOff' when the phone's Bluetooth is switched off; see readBluetoothState() above. */
  getBluetoothState(): Promise<string> {
    return readBluetoothState(this.manager);
  }

  /**
   * Clears out BLE connections to meter-like devices left over from a
   * PREVIOUS JS/native session -- e.g. after Metro pushes new code and the
   * app reloads (or a fresh build is installed) while a meter was still
   * connected. On a reload, this class's constructor runs again and creates
   * a brand new native BleManager -- but the OLD one (and any still-open
   * GATT link(s) it held) is simply abandoned: the reload tears down the
   * whole JS context without ever calling disconnect()/destroy() on it. A
   * meter left connected like that thinks it's still talking to a central
   * that's no longer actually there, and (confirmed in testing) won't
   * accept a fresh connection from a new BleManager until it's
   * power-cycled.
   *
   * Two passes, broadest first:
   *
   * 1. manager.connectedDevices([serviceUuid]) -- asks the OS for EVERY
   *    device it currently considers connected under the meter's BLE
   *    service (persisted via saveLastServiceUuid at connect time; every
   *    known Hopoocolor model shares the same service/characteristic, see
   *    protocol.ts). This is what catches "similar devices" in general --
   *    a different meter than the specific one you happened to connect to
   *    last, or one whose device ID never made it into storage -- not just
   *    the one exact device saveLastDeviceId happened to remember.
   *    Filtered through matchesKnownMeter() as a defensive double-check on
   *    name, in case that service UUID ever turns out to be a generic one
   *    shared with something else entirely.
   * 2. manager.cancelDeviceConnection(lastId) on the specific last-connected
   *    device ID -- a narrower fallback for when no service UUID has been
   *    learned/persisted yet at all (e.g. the very first run after this
   *    fix ships, before any successful connect has happened even once).
   *
   * Both ultimately rely on cancelConnection()/cancelDeviceConnection(),
   * which tell the native BLE stack (Android BluetoothGatt / iOS
   * CoreBluetooth) to drop a GATT connection regardless of which
   * BleManager instance originally opened it -- so this can clean up
   * connections this object never itself established. Safe to call even
   * when there's nothing stale to clean up; failures here are the
   * expected, harmless common case and are swallowed rather than surfaced
   * as real errors. Call this BEFORE scanForKnownMeters()/connectToDevice(),
   * not after.
   */
  async resetStaleConnection(): Promise<void> {
    const serviceUuid = await loadLastServiceUuid().catch(() => null);
    if (serviceUuid) {
      try {
        const alreadyConnected = await this.manager.connectedDevices([serviceUuid]);
        const meterLike = alreadyConnected.filter((d) => matchesKnownMeter(d.name));
        if (meterLike.length > 0) {
          this.log(
            `Found ${meterLike.length} meter-like device(s) still connected from a previous session -- clearing: ${meterLike
              .map((d) => `${d.name} (${d.id})`)
              .join(', ')}`
          );
          await Promise.all(
            meterLike.map((d) => d.cancelConnection().catch((e: any) => this.log(`Failed to clear ${d.id}: ${e.message}`)))
          );
        }
      } catch (e: any) {
        this.log(`connectedDevices lookup failed (continuing anyway): ${e.message}`);
      }
    }

    // Narrower fallback: the exact last-connected device ID, for when no
    // service UUID has been learned yet, or the pass above missed it for
    // some other reason. Cheap and harmless to also run unconditionally.
    const lastId = await loadLastDeviceId().catch(() => null);
    if (!lastId) return;
    try {
      await this.manager.cancelDeviceConnection(lastId);
      this.log(`Cleared stale connection to ${lastId}.`);
    } catch (e: any) {
      // Expected in the common case (nothing was actually stale) -- not
      // worth alarming about, just noting it for anyone reading the Logs
      // tab while troubleshooting this specific issue.
      this.log(`(nothing to clear for ${lastId}, or already clear: ${e.message})`);
    }
  }

  async disconnect(): Promise<void> {
    this.notifySubscription?.remove();
    this.notifySubscription = null;
    this.siblingSubscriptions.forEach((s) => s.remove());
    this.siblingSubscriptions = [];
    this.tbSubs.forEach((x) => x.remove());
    this.tbSubs = [];
    this.tbFlipUnsub?.();
    this.tbFlipUnsub = null;
    this.tbSimUnsub?.();
    this.tbSimUnsub = null;
    if (activeBridge === this) { activeBridge = null; setBridgeLinked(false); }
    this.tbMode = false;
    if (this.device) {
      await this.device.cancelConnection().catch(() => {});
    }
    this.device = null;
    this.characteristic = null;
  }

  /**
   * Deliberately does NOT call this.manager.destroy() any more. this.manager
   * is now the one shared, app-lifetime BleManager (see
   * getSharedBleManager()) -- destroying it here would tear down the single
   * native client every OTHER MeterConnection instance (including ones
   * created after a future reload) also depends on, for the entire rest of
   * the app's process lifetime, not just this instance's own connection.
   * Kept as a no-op rather than removed outright since it's still part of
   * this class's public shape; disconnect() is the right call for "I'm done
   * with this specific connection," which is what every real caller
   * actually wants.
   */
  destroy(): void {
    this.log('destroy() called -- no-op: the underlying BleManager is a shared singleton now, use disconnect() instead.');
  }
}

// ------------------------------------------------------------------ bridge firmware update ----
// Updates the ESP32 bridge's firmware over Bluetooth (the bridge side is "Firmware update" in hcri-esp32-bridge/src/main.cpp).
// It makes its own connection, so it works even when no instrument is plugged into the bridge. Steps: find the bridge, connect,
// read what it runs, download the matching release file and its checksum, send it in windowed chunks (the bridge acknowledges every
// ~4 KB and asks for a resend from an offset if a chunk was lost), let it restart, then connect again and check the new commit.

export type BridgeUpdateOutcome = 'updated' | 'uptodate' | 'cannot' | 'failed' | 'cancelled';
export interface BridgeUpdateResult {
  outcome: BridgeUpdateOutcome;
  message: string;
}
export interface BridgeUpdateOptions {
  /** Follow the development firmware (dev-latest) instead of the released one (prod-latest). */
  dev: boolean;
  log: LogFn;
  onStatus: (text: string, pct?: number) => void;
  /** Set `requested` to true to stop; the bridge keeps its old firmware. */
  cancel: { requested: boolean };
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function findBridge(manager: BleManager, windowMs: number, cancel: { requested: boolean }): Promise<Device | null> {
  let found: Device | null = null;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      manager.stopDeviceScan();
      resolve();
    };
    manager.startDeviceScan(null, { allowDuplicates: false, scanMode: ScanMode.LowLatency }, (error, device) => {
      if (error) { finish(); return; }
      if (device && (advertisesTorchBearer(device) || isTorchBearerName(device.name) || isTorchBearerName(device.localName))) {
        if (!found || (device.rssi ?? -999) > (found.rssi ?? -999)) found = device;
        setTimeout(finish, 700);   // a moment more, in case a stronger one is nearby
      }
    });
    const timer = setTimeout(finish, windowMs);
    const poll = setInterval(() => { if (cancel.requested) finish(); }, 200);
  });
  return found;
}

async function connectBridge(manager: BleManager, d: Device, log: LogFn): Promise<Device> {
  let c = await d.connect({ timeout: 15000 });
  c = await c.discoverAllServicesAndCharacteristics();
  if (Platform.OS === 'android') {
    try { c = await c.requestMTU(247); } catch (e: any) { log(`Bridge update: requestMTU failed (continuing): ${describeBleError(e)}`); }
  }
  return c;
}

async function readBridgeInfo(c: Device): Promise<BridgeInfo | null> {
  try {
    const ch = await c.readCharacteristicForService(TB_SERVICE_UUID, TB_INFO_UUID);
    return ch.value ? parseBridgeInfo(new Uint8Array(Buffer.from(ch.value, 'base64'))) : null;
  } catch {
    return null;   // firmware from before updates over Bluetooth has no info characteristic
  }
}

async function downloadFile(url: string, name: string, onPct: (pct: number) => void): Promise<Uint8Array> {
  // Loaded here, not at the top, so nothing that imports this file needs the native file module.
  const RNFS = require('react-native-fs');
  const path = `${RNFS.CachesDirectoryPath}/${name}`;
  const res = await RNFS.downloadFile({
    fromUrl: url,
    toFile: path,
    background: false,
    progressDivider: 5,
    progress: (p: { bytesWritten: number; contentLength: number }) => { if (p.contentLength > 0) onPct(Math.round((p.bytesWritten * 100) / p.contentLength)); },
  }).promise;
  if (res.statusCode !== 200) {
    RNFS.unlink(path).catch(() => {});
    throw new Error(`Could not download ${name} (HTTP ${res.statusCode}).`);
  }
  const b64 = await RNFS.readFile(path, 'base64');
  RNFS.unlink(path).catch(() => {});
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export async function updateBridgeFirmware(opts: BridgeUpdateOptions): Promise<BridgeUpdateResult> {
  const { log, onStatus, cancel } = opts;
  const manager = getSharedBleManager();
  const cancelled = (): BridgeUpdateResult => ({ outcome: 'cancelled', message: 'Update cancelled. The bridge keeps its current firmware.' });
  let dev: Device | null = null;
  let subscription: Subscription | null = null;
  let disconnectSub: Subscription | null = null;
  try {
    if (!(await requestBlePermissions())) {
      return { outcome: 'failed', message: 'Bluetooth permission was denied. Enable "Nearby devices" for this app in the phone settings.' };
    }
    await waitForPoweredOn(manager);

    onStatus('Looking for the bridge…');
    if (await disconnectActiveBridge()) await sleepMs(1500);   // it needs a moment before it advertises again
    const seen = await findBridge(manager, 9000, cancel);
    if (cancel.requested) return cancelled();
    if (!seen) {
      return { outcome: 'failed', message: 'Could not find the bridge. Power it on, keep the phone close, and close any other app that is connected to it.' };
    }

    onStatus('Connecting to the bridge…');
    dev = await connectBridge(manager, seen, log);
    let lost = false;
    disconnectSub = dev.onDisconnected(() => { lost = true; });
    const info = await readBridgeInfo(dev);
    if (!info || !info.canUpdate) {
      return {
        outcome: 'cannot',
        message: "This bridge's firmware can't be updated from the app yet. Flash it once from a computer (see the ESP32 bridge page on hcri.io); after that it can be updated here.",
      };
    }
    log(`Bridge update: ${boardLabel(info.board)} running ${info.commit} from slot ${info.slot}, MTU ${dev.mtu}`);

    const tag = releaseTag(opts.dev);
    const names = releaseAssetNames(info.board);
    onStatus('Downloading the firmware…', 0);
    const [image, sumsBytes] = await Promise.all([
      downloadFile(releaseDownloadUrl(tag, names.bin), names.bin, (p) => onStatus('Downloading the firmware…', p)),
      downloadFile(releaseDownloadUrl(tag, names.sums), names.sums, () => {}),
    ]);
    if (cancel.requested) return cancelled();
    const want = parseSums(Buffer.from(sumsBytes).toString('utf8'), names.bin);
    const sha = sha256(image);
    if (!want || want !== toHexString(sha)) {
      return { outcome: 'failed', message: 'The downloaded firmware did not match its checksum, so it was not sent. Try again in a moment.' };
    }
    const img = parseImageInfo(image);
    if (!img) return { outcome: 'failed', message: 'The downloaded file is not a bridge firmware image.' };
    log(`Bridge update: downloaded ${names.bin}, ${image.length} bytes, commit ${img.commit}, built ${img.date} ${img.time}`);
    if (sameCommit(info.commit, img.commit)) {
      return { outcome: 'uptodate', message: `The bridge already has the latest firmware (${info.commit}).` };
    }

    // Events from the bridge, in order.
    const queue: OtaEvent[] = [];
    let wake: (() => void) | null = null;
    subscription = dev.monitorCharacteristicForService(TB_SERVICE_UUID, TB_OTA_UUID, (error, ch) => {
      if (error || !ch?.value) return;
      const ev = parseOtaEvent(new Uint8Array(Buffer.from(ch.value, 'base64')));
      if (ev) { queue.push(ev); wake?.(); }
    });
    const waitEvent = (ms: number) => new Promise<void>((resolve) => {
      if (queue.length) { resolve(); return; }
      const t = setTimeout(() => { wake = null; resolve(); }, ms);
      wake = () => { clearTimeout(t); wake = null; resolve(); };
    });
    const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
    const D = dev;

    onStatus(`Updating ${info.commit} → ${img.commit}. Keep the phone close…`, 0);
    await D.writeCharacteristicWithResponseForService(TB_SERVICE_UUID, TB_OTA_UUID, b64(buildOtaBegin(image.length, sha, info.board)));
    for (let waited = 0; ; waited += 500) {
      await waitEvent(500);
      const ev = queue.shift();
      if (ev?.type === 'begin') break;
      if (ev?.type === 'error') return { outcome: 'failed', message: otaErrorText(ev.code) };
      if (lost) return { outcome: 'failed', message: 'The bridge disconnected before the update started.' };
      if (waited >= 15000) return { outcome: 'failed', message: 'The bridge did not answer the update request. If it was flashed before updates over Bluetooth existed, flash it once from a computer.' };
    }

    const payload = otaPayloadSize(D.mtu);
    const WINDOW = 8192;
    let sent = 0, acked = 0, stalls = 0;
    const started = Date.now();
    while (acked < image.length) {
      if (cancel.requested) {
        await D.writeCharacteristicWithResponseForService(TB_SERVICE_UUID, TB_OTA_UUID, b64(OTA_ABORT)).catch(() => {});
        return cancelled();
      }
      if (lost) return { outcome: 'failed', message: 'The connection to the bridge was lost. Nothing was changed; try again.' };
      while (queue.length) {
        const ev = queue.shift()!;
        if (ev.type === 'progress') { acked = Math.max(acked, ev.received); stalls = 0; onStatus('Sending the firmware… keep the phone close', Math.floor((acked * 100) / image.length)); }
        else if (ev.type === 'resend') { log(`Bridge update: resending from ${ev.expected}`, true); acked = ev.expected; sent = ev.expected; }
        else if (ev.type === 'error') return { outcome: 'failed', message: otaErrorText(ev.code) };
      }
      if (acked >= image.length) break;
      if (sent < image.length && sent - acked < WINDOW) {
        const chunk = image.subarray(sent, Math.min(image.length, sent + payload));
        let ok = false;
        for (let tries = 0; tries < 3 && !ok; tries++) {
          try {
            await D.writeCharacteristicWithoutResponseForService(TB_SERVICE_UUID, TB_OTA_UUID, b64(buildOtaData(sent, chunk)));
            ok = true;
          } catch (e: any) {
            if (lost) break;
            await sleepMs(30);
          }
        }
        if (!ok) return { outcome: 'failed', message: 'Sending to the bridge failed. Nothing was changed; try again with the phone closer.' };
        sent += chunk.length;
        continue;
      }
      await waitEvent(2500);
      if (!queue.length) {
        // Nothing for a while: read the bridge's last message, then start over from what it has acknowledged.
        stalls++;
        if (stalls > 3) return { outcome: 'failed', message: 'The bridge stopped responding. Nothing was changed; try again with the phone closer.' };
        try {
          const last = await D.readCharacteristicForService(TB_SERVICE_UUID, TB_OTA_UUID);
          const ev = last.value ? parseOtaEvent(new Uint8Array(Buffer.from(last.value, 'base64'))) : null;
          if (ev) queue.push(ev);
        } catch { /* try again below */ }
        sent = acked;
      }
    }
    log(`Bridge update: ${image.length} bytes sent in ${((Date.now() - started) / 1000).toFixed(1)} s`);

    onStatus('Checking the update…', 100);
    await D.writeCharacteristicWithResponseForService(TB_SERVICE_UUID, TB_OTA_UUID, b64(OTA_END));
    let doneSeen = false;
    for (let waited = 0; waited < 12000 && !doneSeen && !lost; waited += 500) {
      await waitEvent(500);
      while (queue.length) {
        const ev = queue.shift()!;
        if (ev.type === 'done') doneSeen = true;
        else if (ev.type === 'error') return { outcome: 'failed', message: otaErrorText(ev.code) };
      }
    }
    // The bridge restarts about 1.5 s after "done", so a dropped link right after the end command also means it went ahead.
    if (!doneSeen && !lost) return { outcome: 'failed', message: 'The bridge did not confirm the update. Reconnect and check its firmware version.' };

    subscription?.remove(); subscription = null;
    disconnectSub?.remove(); disconnectSub = null;
    await D.cancelConnection().catch(() => {});
    dev = null;

    onStatus('The bridge is restarting…');
    await sleepMs(6000);
    for (let attempt = 0; attempt < 2 && !cancel.requested; attempt++) {
      const again = await findBridge(manager, 10000, cancel);
      if (!again) continue;
      try {
        const c2 = await connectBridge(manager, again, log);
        dev = c2;
        const info2 = await readBridgeInfo(c2);
        if (info2) {
          log(`Bridge update: now running ${info2.commit}`);
          if (sameCommit(info2.commit, img.commit)) return { outcome: 'updated', message: `Updated to ${info2.commit}. The bridge is running the new firmware.` };
          return { outcome: 'failed', message: `The bridge restarted but still reports ${info2.commit}, not ${img.commit}. It may have gone back to the old firmware; try again.` };
        }
      } catch (e: any) {
        log(`Bridge update: could not check after restart: ${describeBleError(e)}`);
      }
    }
    return { outcome: 'updated', message: 'The update was sent and accepted. The bridge is restarting; connect to it again in a few seconds.' };
  } catch (e: any) {
    log(`Bridge update failed: ${describeBleError(e)}`);
    return { outcome: 'failed', message: `The update did not finish: ${e?.message ?? e}. The bridge keeps working with its old firmware.` };
  } finally {
    try { subscription?.remove(); } catch { /* gone */ }
    try { disconnectSub?.remove(); } catch { /* gone */ }
    if (dev) await dev.cancelConnection().catch(() => {});
  }
}
