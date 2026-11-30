// src/screens/HistoryScreen.tsx
//
// History used to be a panel inside HomeScreen's own tab bar; it's now its
// own top-level bottom-nav tab (see App.tsx) -- a real destination you can
// jump to directly, not something buried behind Main/Data/Logs. That means
// it owns its own copy of the saved-reading list rather than reaching into
// HomeScreen's state: it loads fresh from storage on mount AND every time
// this tab regains focus (so a reading just taken on Home shows up here
// without needing a manual pull-to-refresh), the same "refresh on focus"
// pattern HomeScreen already uses for cachedUsername/statIds.
//
// Share handlers here go through withBackgroundDisconnectSuppressed (see
// ../ble/backgroundDisconnectGuard.ts) for the same reason HomeScreen's own
// shares do: a share sheet briefly backgrounds the app, and without this
// HomeScreen's AppState listener would read that as "the person switched
// away" and disconnect the meter out from under them -- even though the
// meter connection itself lives entirely in HomeScreen/MainTab, not here.

import { useLayoutMode } from '../layout';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Text, View, ScrollView, StyleSheet, Alert, Linking, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Clipboard from '@react-native-clipboard/clipboard';
import { useTheme } from '../contexts/ThemeContext';
import { useLog } from '../contexts/LogContext';
import { withBackgroundDisconnectSuppressed } from '../ble/backgroundDisconnectGuard';
import HistoryTab from './tabs/HistoryTab';
import {
  loadHistory,
  renameReading,
  deleteReading,
  deleteManyReadings,
  setReadingReportLink,
  setReadingFlicker,
  updateReadingLed,
  SavedReading,
} from '../storage/readingHistory';
import { loadFlickers, updateFlicker, deleteFlickers, flickersForReading, attachedReading, SavedFlicker } from '../storage/flickerHistory';
import FlickerHistoryTab from './tabs/FlickerHistoryTab';
import RuntimeHistoryTab from './tabs/RuntimeHistoryTab';
import LightsHistoryTab from './tabs/LightsHistoryTab';
import AddToLightModal from '../components/AddToLightModal';
import { loadRuntimes, updateRuntime, deleteRuntime, onRuntimeHistoryChanged, SavedRuntime } from '../storage/runtimeHistory';
import { uploadRuntimeToHcri } from '../hcri/uploadRuntimeToHcri';
import FlickerPickerModal from '../components/FlickerPickerModal';
import { uploadFlickerToHcri } from '../hcri/uploadFlickerToHcri';
import { loadHcriCredentials } from '../storage/secureStorage';
import { buildCsv } from '../hcri/buildCsv';
import { uploadReadingToHcri } from '../hcri/uploadFlickerToHcri';
import { getReportLink } from '../hcri/getReportLink';
import { shareSingleReadingCsv, shareAllReadingsCsv } from '../utils/shareCsv';
import { IS_DEV_BUILD } from '../hcri/buildTarget';
import { tm30InputFromReading, Tm30Input } from '../utils/tm30Report';
import ShareCardModal from '../components/ShareCardModal';
import { analyzeSpectrum } from '../utils/spectralAnalysis';
import CategorizeModal from '../components/CategorizeModal';
import { applyCategories, CategoryValues, loadLastCategorize, saveLastCategorize, valuesOfReading } from '../hcri/categorize';
import { EMPTY_LED_LISTS, getCachedLedLists, LedLists, refreshLedLists } from '../hcri/ledLists';
import { fetchLedSuggestion, LedDetails } from '../hcri/ledApi';
import useLedSuggestionsEnabled from '../hooks/useLedSuggestionsEnabled';
import { syncLedForReading } from '../hcri/ledSync';
import { ledPatch, ledsOfReading, hasLed } from '../hcri/leds';

/**
 * `embedded`: shown inside Home's History pane on tablets and unfolded foldables (see HomeScreen) rather than as a
 * tab of its own. It drops the screen chrome (safe-area insets, title) and reloads whenever `refreshKey` changes,
 * which Home bumps when a reading is taken or uploaded.
 */
export default function HistoryScreen({ navigation, embedded, refreshKey, onRenamed }: any) {
  const layoutMode = useLayoutMode();
  const { colors } = useTheme();
  const { appendLog } = useLog();

  const [history, setHistory] = useState<SavedReading[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  // Which saved reading (if any) is currently being uploaded -- see
  // HomeScreen's old comment on the equivalent state, now moved here:
  // separate from a bulk run's own in-progress flag so a single row's
  // spinner and "disable Select mode's controls for the whole run" can be
  // tracked independently.
  const [historyUploadingId, setHistoryUploadingId] = useState<string | null>(null);
  const [historyBulkUploading, setHistoryBulkUploading] = useState(false);
  // Which saved reading's Copy Link button (below) is mid-request right
  // now -- same single-id-at-a-time pattern as historyUploadingId, so only
  // that one row's icon shows a spinner while the rest of the list stays
  // tappable.
  const [copyingLinkId, setCopyingLinkId] = useState<string | null>(null);

  // Saved standalone flicker samples (the "Flicker" list), and the picker for attaching one to a reading.
  const [lightPick, setLightPick] = useState<SavedReading[] | null>(null);   // readings being put on a light
  const [openLightId, setOpenLightId] = useState<string | null>(null);
  const [section, setSection] = useState<'readings' | 'flicker' | 'runtime' | 'lights'>('readings');
  // Recorded TKLamp runs (the "Runtime" list).
  const [runs, setRuns] = useState<SavedRuntime[]>([]);
  const [runUploadingId, setRunUploadingId] = useState<string | null>(null);
  useEffect(() => {
    const load = () => loadRuntimes().then(setRuns).catch(() => {});
    load();
    return onRuntimeHistoryChanged(load);
  }, []);
  const [flickers, setFlickers] = useState<SavedFlicker[]>([]);
  const [flickerUploadingId, setFlickerUploadingId] = useState<string | null>(null);
  const [flickerPickFor, setFlickerPickFor] = useState<SavedReading | null>(null);

  const refreshHistory = useCallback(() => {
    loadFlickers().then(setFlickers).catch(() => {});
    loadHistory()
      .then(setHistory)
      .catch((e: any) => appendLog(`Failed to load reading history: ${e.message}`))
      .finally(() => setHistoryLoading(false));
  }, [appendLog]);

  // LED details: cached dropdown lists, plus a lazy suggestion lookup for readings that were never asked about
  // (needs the API token and internet; quietly does nothing otherwise).
  const [ledLists, setLedLists] = useState<LedLists>(EMPTY_LED_LISTS);
  // The Categorize dialog: which readings it is for (one from a row, or the checked ones from Select mode), and what was
  // applied last time (a starting point for the fields).
  const [catFor, setCatFor] = useState<{ ids: string[]; done?: (applied: boolean) => void } | null>(null);
  const [lastCat, setLastCat] = useState<CategoryValues | undefined>(undefined);
  const [cardInput, setCardInput] = useState<Tm30Input | null>(null);
  useEffect(() => {
    let live = true;
    getCachedLedLists().then((l) => live && setLedLists(l));
    refreshLedLists().then((l) => live && setLedLists(l));
    return () => { live = false; };
  }, []);

  const ledSuggestionsEnabled = useLedSuggestionsEnabled(navigation);
  // With suggestions switched off, hide any suggestion already stored on a reading (it is kept, so switching back on restores it).
  const shownHistory = useMemo(
    () => (ledSuggestionsEnabled ? history : history.map((r) => (r.ledSuggestion ? { ...r, ledSuggestion: undefined } : r))),
    [history, ledSuggestionsEnabled]
  );

  const patchLed = useCallback((id: string, patch: Parameters<typeof updateReadingLed>[1]) => {
    setHistory((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    return updateReadingLed(id, patch);
  }, []);
  const openCategorize = useCallback((r: SavedReading) => {
    loadLastCategorize().then(setLastCat).catch(() => {});
    setCatFor({ ids: [r.id] });
  }, []);
  const categorizeMany = useCallback((ids: string[]) => new Promise<boolean>((resolve) => {
    loadLastCategorize().then(setLastCat).catch(() => {});
    setCatFor({ ids, done: resolve });
  }), []);
  const closeCategorize = useCallback((applied: boolean) => {
    setCatFor((cur) => { cur?.done?.(applied); return null; });
  }, []);
  const applyCategorize = useCallback(async (values: CategoryValues, replace: boolean) => {
    const ids = catFor?.ids ?? [];
    closeCategorize(true);
    try {
      await saveLastCategorize(values);
      const res = await applyCategories(ids, values, replace);
      await refreshHistory();
      const parts: string[] = [];
      if (res.skipped) parts.push(`${res.skipped} already had values and were left as they are.`);
      if (res.pendingSend) parts.push(`${res.pendingSend} will be sent to hCRI.io once they are uploaded, or when you are online.`);
      if (!res.changed) Alert.alert('Nothing changed', parts.join('\n') || 'No reading needed the values you chose.');
      else if (parts.length) Alert.alert(`Categorized ${res.changed} reading${res.changed === 1 ? '' : 's'}`, parts.join('\n'));
    } catch (e: any) {
      Alert.alert('Not categorized', String(e?.message ?? e));
    }
  }, [catFor, closeCategorize, refreshHistory]);
  const confirmLed = useCallback(async (id: string, d: LedDetails[]) => {
    await patchLed(id, { ...ledPatch(d), ledSynced: false, ledDismissed: !d.some(hasLed), ledCleared: !d.some(hasLed) }).catch(() => {
      Alert.alert('LED details not saved', "They couldn't be saved on this device. Try again.");
    });
    const ok = await syncLedForReading(id);
    if (ok) setHistory((prev) => prev.map((r) => (r.id === id ? { ...r, ledSynced: true } : r)));
  }, [patchLed]);

  useEffect(() => {
    if (historyLoading || !ledSuggestionsEnabled) return;
    const todo = history.filter((r) => !r.led && !r.ledSuggestion && !r.ledDismissed && !r.result.sampleLabel).slice(0, 8);
    if (!todo.length) return;
    let live = true;
    (async () => {
      const creds = await loadHcriCredentials();
      if (!creds?.token) return;
      for (const r of todo) {
        if (!live) return;
        const s = await fetchLedSuggestion(r.result.spectrum, creds.token, r.label);
        // Network failure and "no match" look the same here; only remember an answer when we got one.
        if (s) await patchLed(r.id, { ledSuggestion: s }).catch(() => {});
      }
    })();
    return () => { live = false; };
  }, [historyLoading, history.length, patchLed, ledSuggestionsEnabled]);

  useEffect(() => {
    refreshHistory();
    const unsubscribe = navigation.addListener('focus', refreshHistory);
    return unsubscribe;
    // refreshKey: Home changes it when a reading is saved or uploaded, so the embedded list stays current.
  }, [navigation, refreshHistory, refreshKey]);

  const renameFlicker = useCallback(async (id: string, label: string) => {
    await updateFlicker(id, { label });
    setFlickers((prev) => prev.map((f) => (f.id === id ? { ...f, label } : f)));
  }, []);

  const renameRun = useCallback(async (id: string, label: string) => {
    await updateRuntime(id, { label, uploaded: false });   // a new name is a new curve on hCRI.io, so it counts as not uploaded yet
  }, []);
  const deleteRun = useCallback((id: string) => {
    Alert.alert('Delete this run?', "It is removed from this phone. A copy already on hCRI.io stays there (delete it from Explore > Runtime).", [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => { deleteRuntime(id).catch(() => {}); } },
    ]);
  }, []);
  const uploadSavedRun = useCallback(async (r: SavedRuntime) => {
    const creds = await loadHcriCredentials();
    if (!creds?.token) { Alert.alert('Sign in first', 'Add your hCRI.io account in Settings to upload.'); return; }
    setRunUploadingId(r.id);
    const err = await uploadRuntimeToHcri({ label: r.label, group: 'TKLamp', unit: 'lm', intervalSeconds: r.intervalSeconds, values: r.values, ...(r.notes ? { notes: r.notes } : {}) }, creds.token);
    setRunUploadingId(null);
    if (err) { Alert.alert('Upload failed', err); return; }
    await updateRuntime(r.id, { uploaded: true });
  }, []);

  const deleteFlicker = useCallback((id: string) => {
    Alert.alert('Delete this flicker?', 'It is removed from History (and from your cloud backup).', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => { await deleteFlickers([id]); setFlickers((prev) => prev.filter((f) => f.id !== id)); } },
    ]);
  }, []);

  const uploadSavedFlicker = useCallback(async (f: SavedFlicker) => {
    const creds = await loadHcriCredentials();
    if (!creds?.token) { Alert.alert('Not signed in', 'Add your hCRI.io username and API token in Settings first.'); return; }
    setFlickerUploadingId(f.id);
    const ok = await uploadFlickerToHcri(f.flicker, { label: f.label, model: f.model }, creds.token, appendLog);
    setFlickerUploadingId(null);
    if (ok) {
      await updateFlicker(f.id, { uploaded: true });
      setFlickers((prev) => prev.map((x) => (x.id === f.id ? { ...x, uploaded: true } : x)));
    } else {
      Alert.alert('Upload failed', 'Check Logs for details.');
    }
  }, [appendLog]);

  /** Attaches a saved flicker to a reading (copied into it, so it goes up with the reading). A reading that already has a report gets it sent to that report now. */
  const attachFlicker = useCallback(async (reading: SavedReading, f: SavedFlicker) => {
    setFlickerPickFor(null);
    try {
      await setReadingFlicker(reading.id, f.flicker);
      await updateFlicker(f.id, { readingId: reading.id });
    } catch (e: any) {
      Alert.alert('Could not attach', String(e?.message ?? e));
      return;
    }
    setHistory((prev) => prev.map((r) => (r.id === reading.id ? { ...r, result: { ...r.result, flicker: f.flicker } } : r)));
    setFlickers((prev) => prev.map((x) => (x.id === f.id ? { ...x, readingId: reading.id } : x)));
    if (reading.reportId != null) {
      const creds = await loadHcriCredentials();
      const ok = creds?.token ? await uploadFlickerToHcri(f.flicker, { reportId: reading.reportId, label: reading.label, model: f.model }, creds.token, appendLog) : false;
      if (!ok) Alert.alert('Attached to the reading', "The flicker could not be added to the uploaded report just now, so the report doesn't have it yet. Check Logs for details.");
    }
  }, [appendLog]);

  // Readings that can take a saved flicker: no flicker yet, and at least one saved flicker not attached to a reading.
  const addFlickerIds = useMemo(() => {
    const free = flickers.filter((f) => !attachedReading(f, history));
    if (!free.length) return new Set<string>();
    return new Set(history.filter((r) => !r.result.flicker && !r.result.sampleLabel).map((r) => r.id));
  }, [flickers, history]);

  /** Renames a History entry by itself -- no upload involved (e.g. committed on blur in HistoryTab). */
  const renameFromHistory = useCallback(async (id: string, label: string) => {
    await renameReading(id, label);
    setHistory((prev) => prev.map((r) => (r.id === id ? { ...r, label } : r)));
    onRenamed?.(id, label);
  }, [onRenamed]);

  const deleteFromHistory = useCallback(async (id: string) => {
    await deleteReading(id);
    setHistory((prev) => prev.filter((r) => r.id !== id));
  }, []);

  /** Bulk/"delete all" version of deleteFromHistory, for HistoryTab's Select mode -- one storage write for the whole batch (see deleteManyReadings) instead of one deleteReading call per id. */
  const deleteManyFromHistory = useCallback(async (ids: string[]) => {
    await deleteManyReadings(ids);
    const idSet = new Set(ids);
    setHistory((prev) => prev.filter((r) => !idSet.has(r.id)));
  }, []);

  /**
   * Saves a just-succeeded upload's report {id, isPublic} onto the matching
   * History row (see readingHistory.ts's setReadingReportLink) and mirrors
   * that into local state so HistoryTab reflects it immediately rather than
   * waiting for this screen's next focus-triggered refreshHistory(). Shared
   * by both uploadFromHistory and uploadManyFromHistory below -- either
   * one succeeding should leave the row's link current, same requirement
   * as a successful upload from Main/Data (see HomeScreen.tsx's upload()).
   */
  const saveReportLink = useCallback(async (id: string, reportId: number | string | string, isPublic: boolean) => {
    try {
      await setReadingReportLink(id, reportId, isPublic);
      syncLedForReading(id);
      setHistory((prev) => prev.map((r) => (r.id === id ? { ...r, reportId, reportIsPublic: isPublic } : r)));
    } catch (e: any) {
      appendLog(`Failed to save report link to history: ${e.message}`);
    }
  }, [appendLog]);

  /**
   * Uploads a past reading under whatever label is passed in (which may be
   * freshly edited, not yet committed to storage). The label is persisted
   * first -- "if you rename them to upload, it should save them with that
   * name as well" -- so it sticks around in History even if the upload
   * itself then fails, rather than the rename only ever having existed
   * transiently as part of one upload request.
   */
  const uploadFromHistory = useCallback(
    async (id: string, label: string) => {
      const entry = history.find((r) => r.id === id);
      if (!entry) return;

      const creds = await loadHcriCredentials();
      if (!creds) {
        Alert.alert('No hCRI.io account set up', 'Add your username and API token first.', [
          { text: 'Go to Settings', onPress: () => navigation.navigate(layoutMode === 'compact' ? 'Settings' : 'SettingsOverlay') },
          { text: 'Cancel', style: 'cancel' },
        ]);
        return;
      }

      if (label !== entry.label) {
        await renameFromHistory(id, label);
      }

      setHistoryUploadingId(id);
      try {
        const csv = buildCsv(entry.result);
        const res = await uploadReadingToHcri(entry.result, csv, label, creds.token, appendLog, entry.reportId);
        appendLog(res.message);
        if (res.success && res.reportId != null && typeof res.isPublic === 'boolean') {
          await saveReportLink(id, res.reportId, res.isPublic);
        }
        Alert.alert(
          res.success ? (res.replaced ? 'Updated' : 'Uploaded') : 'Upload failed',
          res.success ? (res.replaced ? `Updated "${label}" on hCRI.io.` : `Uploaded "${label}".`) : `Could not upload "${label}". Check Logs for details.`
        );
      } finally {
        setHistoryUploadingId(null);
      }
    },
    [history, navigation, appendLog, renameFromHistory, saveReportLink]
  );

  /**
   * Uploads several History entries in one go (Select mode), each under
   * its own already-saved label -- unlike uploadFromHistory, this never
   * renames anything itself, so if a bulk selection still has generic
   * "Reading <date/time>" labels on it, that's what goes up. Fix the name
   * first (same inline field, before switching into Select mode) if
   * that's not what you want.
   *
   * Sequential on purpose, not Promise.all -- keeps historyUploadingId
   * meaningful as "which one is going up right now" (so HistoryTab can
   * show a single moving spinner instead of N at once), and avoids firing
   * a burst of simultaneous requests at hCRI.io for what could be a large
   * selection. Credentials are checked once up front rather than once per
   * item, so a missing account fails fast instead of after already
   * uploading a few.
   */
  const uploadManyFromHistory = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;

      const creds = await loadHcriCredentials();
      if (!creds) {
        Alert.alert('No hCRI.io account set up', 'Add your username and API token first.', [
          { text: 'Go to Settings', onPress: () => navigation.navigate(layoutMode === 'compact' ? 'Settings' : 'SettingsOverlay') },
          { text: 'Cancel', style: 'cancel' },
        ]);
        return;
      }

      setHistoryBulkUploading(true);
      let okCount = 0;
      let failCount = 0;
      try {
        for (const id of ids) {
          const entry = history.find((r) => r.id === id);
          if (!entry) continue;
          setHistoryUploadingId(id);
          try {
            const csv = buildCsv(entry.result);
            const res = await uploadReadingToHcri(entry.result, csv, entry.label, creds.token, appendLog, entry.reportId);
            appendLog(res.message);
            if (res.success) {
              okCount += 1;
              if (res.reportId != null && typeof res.isPublic === 'boolean') {
                await saveReportLink(id, res.reportId, res.isPublic);
              }
            } else {
              failCount += 1;
            }
          } catch (e: any) {
            failCount += 1;
            appendLog(`Upload failed for "${entry.label}": ${e.message}`);
          }
        }
      } finally {
        setHistoryUploadingId(null);
        setHistoryBulkUploading(false);
      }

      Alert.alert(
        failCount === 0 ? 'Uploaded' : okCount === 0 ? 'Upload failed' : 'Upload finished',
        failCount === 0
          ? `Uploaded ${okCount} reading${okCount === 1 ? '' : 's'}.`
          : `${okCount} succeeded, ${failCount} failed. Check Logs for details.`
      );
    },
    [history, navigation, appendLog, saveReportLink]
  );

  /**
   * Resolves a History row's stored {reportId, reportIsPublic} (see
   * readingHistory.ts) into a copyable hcri.io link and puts it on the
   * clipboard -- same getReportLink.ts call HomeScreen's own copy-link
   * button makes for the "current" reading, just reusable for ANY past
   * reading that's ever been uploaded, however long ago.
   */
  // Shared by Copy / Report / TM-30: resolves the stored report's link (a
  // private report's first resolve mints its share link -- see
  // getReportLink.ts) and hands it to `then`. One in-flight flag for all
  // three, so only one request runs at a time.
  const withReportLink = useCallback(
    async (reading: SavedReading, then: (link: string) => void | Promise<void>) => {
      if (reading.reportId == null || typeof reading.reportIsPublic !== 'boolean') return;
      const creds = await loadHcriCredentials();
      if (!creds) {
        Alert.alert('No hCRI.io account set up', 'Add your username and API token first.', [
          { text: 'Go to Settings', onPress: () => navigation.navigate(layoutMode === 'compact' ? 'Settings' : 'SettingsOverlay') },
          { text: 'Cancel', style: 'cancel' },
        ]);
        return;
      }
      setCopyingLinkId(reading.id);
      try {
        const res = await getReportLink(reading.reportId, reading.reportIsPublic, creds.token, appendLog);
        if (res.success && res.link) {
          await then(res.link);
        } else {
          Alert.alert('Could not get link', res.message || 'Something went wrong. Please try again.');
        }
      } finally {
        setCopyingLinkId(null);
      }
    },
    [navigation, appendLog]
  );

  const copyReportLinkFromHistory = useCallback(
    (reading: SavedReading) =>
      withReportLink(reading, (link) => {
        Clipboard.setString(link);
        appendLog(`Copied report link: ${link}`);
      }),
    [withReportLink, appendLog]
  );

  // Opens the report in the browser; `tm30` appends ?tm30=1 (the report page
  // opens its TM-30 report straight away on that flag). The link already has
  // a query string (?report=ID or ?share=TOKEN), so it's always `&`.
  const openReportFromHistory = useCallback(
    (reading: SavedReading, tm30: boolean) =>
      withReportLink(reading, async (link) => {
        const url = tm30 ? `${link}${link.includes('?') ? '&' : '?'}tm30=1` : link;
        appendLog(`Opening report: ${url}`);
        try {
          await Linking.openURL(url);
        } catch {
          Alert.alert('Could not open the report', 'No browser was available to open the link.');
        }
      }),
    [withReportLink, appendLog]
  );

  const shareOneFromHistory = useCallback((reading: SavedReading) => {
    withBackgroundDisconnectSuppressed(() => shareSingleReadingCsv(reading.result, reading.label));
  }, []);

  const shareManyFromHistory = useCallback(
    (ids: string[]) => {
      const picked = history.filter((r) => ids.includes(r.id));
      if (picked.length === 0) return;
      if (picked.length === 1) {
        withBackgroundDisconnectSuppressed(() => shareSingleReadingCsv(picked[0].result, picked[0].label));
      } else {
        withBackgroundDisconnectSuppressed(() => shareAllReadingsCsv(picked));
      }
    },
    [history]
  );

  const shareAllFromHistory = useCallback(() => {
    withBackgroundDisconnectSuppressed(() => shareAllReadingsCsv(history));
  }, [history]);

  const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: embedded ? { padding: 12, paddingBottom: 24 } : { padding: 16, paddingBottom: 56 },
    pane: { flex: 1, backgroundColor: colors.background },
    title: { fontSize: 20, fontWeight: '700', color: colors.text, marginBottom: 14 },
    switchRow: { flexDirection: 'row', backgroundColor: colors.card, borderRadius: 10, borderWidth: 1, borderColor: colors.cardBorder, padding: 3, marginBottom: 14 },
    switchBtn: { flex: 1, alignItems: 'center', paddingVertical: 7, borderRadius: 8 },
    switchBtnActive: { backgroundColor: colors.accent },
    switchText: { color: colors.muted, fontWeight: '600', fontSize: 14 },
    switchTextActive: { color: '#fff' },
  });

  const Frame: React.ComponentType<any> = embedded ? View : SafeAreaView;
  const frameProps = embedded ? { style: styles.pane } : { style: styles.container, edges: IS_DEV_BUILD ? ['left', 'right'] : ['top', 'left', 'right'] };
  return (
    // 'top' dropped from edges in a dev build -- see the matching comment
    // in HomeScreen.tsx for why: DevBuildBanner already reserves the
    // status-bar/notch inset for itself right above this screen, and
    // requesting it again here double-stacks it into a dead gap.
    <Frame {...frameProps}>
      {/* keyboardShouldPersistTaps="handled": this ScrollView is a parent (in
          React terms) of the rename popup in HistoryTab, and its default
          ("never") eats the first tap while the keyboard is up -- it just
          dismissed the keyboard and never passed the tap to the popup's Save
          button, so Save took two taps. "handled" lets a tap on a button go
          straight through. */}
      <ScrollView automaticallyAdjustKeyboardInsets contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>History</Text>
        <View style={styles.switchRow}>
          {(['readings', 'flicker', 'runtime', 'lights'] as const).map((k) => {
            const active = section === k;
            return (
              <TouchableOpacity key={k} style={[styles.switchBtn, active && styles.switchBtnActive]} onPress={() => setSection(k)} accessibilityRole="button" accessibilityState={{ selected: active }}>
                <Text style={[styles.switchText, active && styles.switchTextActive]}>{k === 'readings' ? 'Readings' : k === 'lights' ? 'Lights' : k === 'flicker' ? `Flicker${flickers.length ? ` (${flickers.length})` : ''}` : `Runtime${runs.length ? ` (${runs.length})` : ''}`}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        {section === 'lights' ? (
          <LightsHistoryTab focusId={openLightId} onFocused={() => setOpenLightId(null)} history={history} lists={ledLists} onOpenReading={(reading) => navigation.navigate('ReadingDetail', { reading })} />
        ) : section === 'runtime' ? (
          <RuntimeHistoryTab runs={runs} loading={historyLoading} uploadingId={runUploadingId} onRename={renameRun} onDelete={deleteRun} onUpload={uploadSavedRun} />
        ) : section === 'flicker' ? (
          <FlickerHistoryTab flickers={flickers} readings={history} loading={historyLoading} uploadingId={flickerUploadingId} onRename={renameFlicker} onDelete={deleteFlicker} onUpload={uploadSavedFlicker} />
        ) : (
        <HistoryTab
          addFlickerIds={addFlickerIds}
          onAddFlicker={setFlickerPickFor}
          history={shownHistory}
          loading={historyLoading}
          onRename={renameFromHistory}
          onUploadWithLabel={uploadFromHistory}
          onUploadMany={uploadManyFromHistory}
          onDelete={deleteFromHistory}
          onDeleteMany={deleteManyFromHistory}
          onShareOne={shareOneFromHistory}
          onShareAll={shareAllFromHistory}
          onShareMany={shareManyFromHistory}
          onOpen={(reading) => navigation.navigate('ReadingDetail', { reading })}
          onCompareMany={(readings) => navigation.navigate('Compare', { readings })}
          onAddToLight={(readings) => setLightPick(readings)}
          uploadingId={historyUploadingId}
          bulkUploading={historyBulkUploading}
          onCopyLink={copyReportLinkFromHistory}
          onOpenReport={openReportFromHistory}
          onLedConfirm={(id, d) => confirmLed(id, [d])}
          onLedPick={openCategorize}
          onCategorizeMany={categorizeMany}
          onLedDismiss={(id) => { patchLed(id, { ledDismissed: true }).catch(() => {}); }}
          onOpenTm30={(reading) => {
            try {
              const analysis = reading.analysis ?? analyzeSpectrum(reading.result.spectrum);
              navigation.navigate('Tm30Report', { input: tm30InputFromReading(reading.result, analysis, reading.label, reading.savedAt, reading.led, ledsOfReading(reading)) });
            } catch (e: any) {
              Alert.alert('Could not open the TM-30 report', String(e?.message ?? e));
            }
          }}
          onOpenCard={(reading) => {
            try {
              const analysis = reading.analysis ?? analyzeSpectrum(reading.result.spectrum);
              setCardInput(tm30InputFromReading(reading.result, analysis, reading.label, reading.savedAt, reading.led, ledsOfReading(reading)));
            } catch (e: any) {
              Alert.alert('Could not make the share card', String(e?.message ?? e));
            }
          }}
          copyingLinkId={copyingLinkId}
        />
        )}
      </ScrollView>
      {cardInput && <ShareCardModal visible input={cardInput} onClose={() => setCardInput(null)} />}
      <FlickerPickerModal
        visible={!!flickerPickFor}
        readingLabel={flickerPickFor?.label ?? ''}
        flickers={flickerPickFor ? flickersForReading(flickerPickFor, flickers, history) : []}
        onPick={(f) => flickerPickFor && attachFlicker(flickerPickFor, f)}
        onCancel={() => setFlickerPickFor(null)}
      />
      <AddToLightModal
        visible={!!lightPick}
        readings={(lightPick ?? []).map((r) => ({ id: r.id, label: r.label, reportId: r.reportId }))}
        onClose={() => setLightPick(null)}
        onAdded={(light, n) => {
          setLightPick(null);
          Alert.alert('Added to light', `${n} reading${n === 1 ? '' : 's'} added to “${light.name}”. Open Lights and sync to upload them to hCRI.io.`, [
            { text: 'Later', style: 'cancel' },
            { text: 'Open light', onPress: () => { setOpenLightId(light.id); setSection('lights'); } },
          ]);
        }}
      />
      <CategorizeModal
        visible={!!catFor}
        title={catFor && catFor.ids.length > 1 ? `Categorize ${catFor.ids.length} readings` : 'Categorize'}
        lists={ledLists}
        bulk={!!catFor && catFor.ids.length > 1}
        initial={catFor && catFor.ids.length === 1 ? (() => { const r = history.find((x) => x.id === catFor.ids[0]); return r ? valuesOfReading(r) : undefined; })() : undefined}
        remembered={lastCat}
        onApply={applyCategorize}
        onCancel={() => closeCategorize(false)}
      />
    </Frame>
  );
}
