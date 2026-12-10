"use client";

// App-wide events store. Module-level (not React context) on purpose: pages
// subscribe via useSyncExternalStore, so a data update only re-renders the
// components that read the snapshot — never the whole provider subtree.
//
// One NDK subscription feeds both /list and /map (they always ran the identical
// query). The dedup map and sorted snapshot survive navigation, so a remounting
// page renders synchronously from memory — no skeleton, no relay round-trip.
// The snapshot is scoped to the saved relay list. Within that list, the store
// re-queries relays when the data is stale or the user explicitly refreshes.

import { useEffect, useSyncExternalStore } from "react";
import {
  type NDKEvent,
  NDKSubscription,
  NDKSubscriptionCacheUsage,
  normalizeRelayUrl,
} from "@nostr-dev-kit/ndk";
import type NDK from "@nostr-dev-kit/ndk";
import dayjs from "dayjs";
import { getEventMetadata } from "@/utils/nostr/eventUtils";
import { queueEventForIndexing } from "@/lib/taste/indexer";
import { getEffectiveRelays, SETTINGS_CHANGED_EVENT } from "@/lib/prefs/settingsStore";

export function getEventStart(event: NDKEvent): dayjs.Dayjs | null {
  const metadata = getEventMetadata(event);
  if (!metadata.start) return null;

  if (event.kind === 31922) {
    const d = dayjs(metadata.start);
    return d.isValid() ? d : null;
  }

  const ts = parseInt(metadata.start);
  if (isNaN(ts)) return null;
  return dayjs.unix(ts);
}

export interface EventsSnapshot {
  /** Upcoming events, deduped and sorted by start time. */
  events: NDKEvent[];
  /** True only until the first fetch produces anything — drives skeletons. */
  loading: boolean;
  /** True while any fetch is in flight — drives the refresh-button spinner. */
  fetching: boolean;
  /** When the last fetch reached EOSE on the relays; null = never completed. */
  lastFetchedAt: number | null;
}

/** Re-query relays only when the last completed fetch is older than this. */
const STALE_MS = 60 * 60 * 1000; // 1 hour
/** Batches per-event bursts (cache replay, relay trickle) into one re-sort. */
const FLUSH_DELAY_MS = 50;
/** Unblock the UI if the cache is empty and every relay stays silent. */
const SILENT_TIMEOUT_MS = 8000;

// Dedup by addressable identity (`kind:pubkey:d`), newest version wins. The
// start timestamp is computed once on insert so a flush sorts plain numbers
// instead of constructing dayjs objects inside the comparator — the old
// per-event re-sort was O(n² log n) dayjs constructions and froze the page.
const byKey = new Map<string, { event: NDKEvent; start: number }>();
const listeners = new Set<() => void>();

const INITIAL_SNAPSHOT: EventsSnapshot = {
  events: [],
  loading: true,
  fetching: false,
  lastFetchedAt: null,
};
let snapshot = INITIAL_SNAPSHOT;

let activeSub: NDKSubscription | null = null;
let relayKey: string | null = null;
let fetchId = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let silentTimer: ReturnType<typeof setTimeout> | null = null;

function setSnapshot(patch: Partial<EventsSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((l) => l());
}

function rebuildEvents(): NDKEvent[] {
  const todayStart = dayjs().startOf("day").valueOf();
  return Array.from(byKey.values())
    .filter((e) => e.start >= todayStart)
    .sort((a, b) => a.start - b.start)
    .map((e) => e.event);
}

function scheduleFlush() {
  if (flushTimer != null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    setSnapshot({ events: rebuildEvents(), loading: false });
  }, FLUSH_DELAY_MS);
}

function handleIncoming(incoming: NDKEvent) {
  const start = getEventStart(incoming)?.valueOf();
  if (start == null) return; // unschedulable — neither view can show it

  const key = incoming.deduplicationKey();
  const existing = byKey.get(key);
  if (existing) {
    if (existing.event.id === incoming.id) return; // exact duplicate
    if ((incoming.created_at ?? 0) < (existing.event.created_at ?? 0)) return;
  }
  byKey.set(key, { event: incoming, start });
  // Feed the taste corpus (like-dislike.md). Sits after the dedup checks so
  // exact duplicates and stale versions never reach the indexer; the worker
  // additionally skips events it has already counted across sessions.
  queueEventForIndexing(incoming);
  scheduleFlush();
}

function clearSilentTimer() {
  if (silentTimer != null) {
    clearTimeout(silentTimer);
    silentTimer = null;
  }
}

function startFetch(ndk: NDK, relayUrls: string[]) {
  const id = ++fetchId;
  activeSub?.stop();
  activeSub = null;
  clearSilentTimer();

  const allowedRelays = new Set(relayUrls);
  const now = Math.floor(Date.now() / 1000);
  const filter = { kinds: [31922, 31923], since: now - 30 * 24 * 3600, limit: 1000 };
  const acceptEvent = (event: NDKEvent, relayUrl?: string) => {
    if (id !== fetchId || !relayUrl || !allowedRelays.has(normalizeRelayUrl(relayUrl))) return;
    handleIncoming(event);
  };

  let sub: NDKSubscription;
  try {
    sub = ndk.subscribe(filter, {
      closeOnEose: true,
      cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY,
      relayUrls,
      exclusiveRelay: true,
      skipOptimisticPublishEvent: true,
    });
  } catch (e) {
    console.error("Failed to subscribe to events", e);
    setSnapshot({ loading: false, fetching: false });
    return;
  }

  activeSub = sub;
  setSnapshot({ fetching: true });

  sub.on("event", (event, relay) => acceptEvent(event, relay?.url));

  // Read Dexie separately so a rejected cached copy cannot suppress the same
  // event when a selected relay sends it. Dexie attaches its recorded relay
  // to each cached event, including events it delivers through the listener.
  if (byKey.size === 0 && ndk.cacheAdapter) {
    const cacheSub = new NDKSubscription(ndk, filter);
    cacheSub.on("event", (event, relay) => acceptEvent(event, relay?.url));
    void Promise.resolve()
      .then(() => ndk.cacheAdapter?.query(cacheSub))
      .then((events) => events?.forEach((event) => acceptEvent(event, event.relay?.url)))
      .catch((error) => console.warn("Failed to load cached events", error));
  }

  sub.on("eose", () => {
    if (activeSub !== sub) return; // superseded by a newer fetch
    activeSub = null;
    clearSilentTimer();
    // Only a completed fetch counts as fresh.
    setSnapshot({ loading: false, fetching: false, lastFetchedAt: Date.now() });
  });

  // Safety net: relays never answered. Unblock the UI but leave the
  // subscription open so stragglers still merge in; `lastFetchedAt` stays
  // unset, so the next page mount retries.
  silentTimer = setTimeout(() => {
    silentTimer = null;
    if (activeSub === sub) setSnapshot({ loading: false, fetching: false });
  }, SILENT_TIMEOUT_MS);
}

/** Refresh when the relay list changes or the current snapshot expires. */
function ensureFreshEvents(ndk: NDK, force = false) {
  const relayUrls = [...new Set(getEffectiveRelays().map(normalizeRelayUrl))].sort();
  const nextRelayKey = JSON.stringify(relayUrls);
  if (relayKey !== nextRelayKey) {
    relayKey = nextRelayKey;
    byKey.clear();
    if (flushTimer != null) clearTimeout(flushTimer);
    flushTimer = null;
    setSnapshot(INITIAL_SNAPSHOT);
  }
  if (snapshot.fetching) return;
  if (!force && snapshot.lastFetchedAt != null && Date.now() - snapshot.lastFetchedAt < STALE_MS) {
    return;
  }
  startFetch(ndk, relayUrls);
}

/** Forced re-query (the refresh buttons), regardless of staleness. */
export function refreshEvents(ndk: NDK) {
  ensureFreshEvents(ndk, true);
}

function subscribeStore(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getSnapshot = () => snapshot;
// Stable server/hydration snapshot: matches the initial client state, so SSR
// renders the same skeleton the client hydrates with.
const getServerSnapshot = () => INITIAL_SNAPSHOT;

export function useEventsStore(ndk?: NDK | null): EventsSnapshot {
  useEffect(() => {
    if (!ndk) return;
    const update = () => ensureFreshEvents(ndk);
    update();
    window.addEventListener(SETTINGS_CHANGED_EVENT, update);
    return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, update);
  }, [ndk]);

  return useSyncExternalStore(subscribeStore, getSnapshot, getServerSnapshot);
}
