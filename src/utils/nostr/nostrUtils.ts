// src/utils/nostr/nostrUtils.ts
import type NDK from "@nostr-dev-kit/ndk";
import { NDKEvent, NDKRelaySet, type NDKFilter } from "@nostr-dev-kit/ndk";
import { nip19 } from "nostr-tools";

export interface FetchEventOptions {
  /**
   * Resolve `null` after this many ms. NDK's own `fetchEvent` cap is a
   * hardcoded 10s; pass a tighter budget on blocking paths (SSR metadata,
   * the polled ICS feed) so a slow relay can't stall the response.
   */
  timeoutMs?: number;
  /**
   * For `naddr` identifiers carrying relay hints, query those relays first and
   * fall back to the default pool if they don't have the event. NDK only honours
   * bech32 relay hints when given the string form, so we build the relay set
   * explicitly here. Off by default to preserve client behaviour.
   */
  useRelayHints?: boolean;
}

/** Race a promise against a timeout that resolves `null`. */
function withTimeout<T>(p: Promise<T>, ms?: number): Promise<T | null> {
  if (!ms) return p;
  return Promise.race([
    p,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/**
 * Fetches a Nostr event using various identifier types
 *
 * @param ndk - The initialized NDK instance
 * @param identifier - Can be an event ID, naddr, or other identifier
 * @param opts - Optional timeout / relay-hint behaviour (see FetchEventOptions)
 * @returns Promise that resolves to the event or null if not found
 */
export const fetchEventById = async (
  ndk: NDK,
  identifier: string,
  opts: FetchEventOptions = {}
): Promise<NDKEvent | null> => {
  if (!ndk) {
    throw new Error("NDK instance not provided");
  }

  try {
    let filter: NDKFilter;
    let hintRelays: string[] = [];

    // Handle different identifier types
    if (identifier.startsWith("naddr")) {
      // If it's an naddr, decode it to get the components
      try {
        const decoded = nip19.decode(identifier);
        if (decoded.type === "naddr") {
          const data = decoded.data;
          filter = {
            kinds: [data.kind],
            authors: [data.pubkey],
            "#d": [data.identifier],
          };
          hintRelays = data.relays ?? [];
        } else {
          throw new Error("Invalid naddr format");
        }
      } catch (error) {
        console.error("Error decoding naddr:", error);
        return null;
      }
    } else if (identifier.startsWith("note")) {
      // If it's a note ID
      try {
        const decoded = nip19.decode(identifier);
        if (decoded.type === "note") {
          filter = { ids: [decoded.data] };
        } else {
          throw new Error("Invalid note format");
        }
      } catch (error) {
        console.error("Error decoding note:", error);
        return null;
      }
    } else {
      // Assume it's a raw event ID
      filter = { ids: [identifier] };
    }

    const run = (relaySet?: NDKRelaySet) =>
      withTimeout(ndk.fetchEvent(filter, undefined, relaySet), opts.timeoutMs);

    // Relay-hint path: try the hinted relays first, fall back to the pool so a
    // dead hint can't blank out the result (NDK queries ONLY the hint set).
    if (opts.useRelayHints && hintRelays.length > 0) {
      const relaySet = NDKRelaySet.fromRelayUrls(hintRelays, ndk);
      const hinted = await run(relaySet);
      if (hinted) return hinted;
    }

    return await run();
  } catch (error) {
    console.error("Error fetching event:", error);
    return null;
  }
};

/**
 * Fetches and categorizes calendar events from a main calendar event
 *
 * @param ndk - Initialized NDK instance
 * @param calendarEvent - The main calendar event (kind 31924)
 * @param opts - Optional per-event fetch timeout (see FetchEventOptions)
 * @returns Object containing sorted upcoming and past events
 */
export const fetchCalendarEvents = async (
  ndk: NDK,
  calendarEvent: NDKEvent,
  opts: FetchEventOptions = {}
): Promise<{ upcoming: NDKEvent[]; past: NDKEvent[] }> => {
  const now = Math.floor(Date.now() / 1000);
  const upcoming: NDKEvent[] = [];
  const past: NDKEvent[] = [];
  const deletedEventRefs: string[] = [];

  if (!calendarEvent || calendarEvent.kind !== 31924) {
    return { upcoming, past };
  }

  const eventRefs = calendarEvent.tags.filter((tag) => tag[0] === "a");
  const fetchPromises = eventRefs.map(async (tag) => {
    const parts = tag[1].split(":");
    if (parts.length < 3) return null;

    const [kindStr, pubkey, dTag] = parts;
    const kind = parseInt(kindStr);

    if (kind !== 31922 && kind !== 31923) return null;

    try {
      const event = await withTimeout(
        ndk.fetchEvent({
          kinds: [kind as number],
          authors: [pubkey],
          "#d": [dTag],
        }),
        opts.timeoutMs
      );

      if (!event) return null;

      // Check for deletion events (NIP-09). Bounded too — an unbounded relay
      // round-trip here could stall the whole response (the ICS feed).
      const isDeleted = await withTimeout(
        checkForDeletionEvents(ndk, event, pubkey, kind, dTag),
        opts.timeoutMs
      );

      if (isDeleted) {
        deletedEventRefs.push(tag[1]);
        return null; // Skip deleted events
      }

      const startTime = parseInt(
        event.tags.find((t) => t[0] === "start")?.[1] || "0"
      );

      return { event, startTime };
    } catch (error) {
      console.error("Error fetching calendar event:", error);
      return null;
    }
  });

  const results = await Promise.all(fetchPromises);

  results.forEach((result) => {
    if (!result) return;

    if (result.startTime > now) {
      upcoming.push(result.event);
    } else {
      past.push(result.event);
    }
  });

  // If we found deleted events, update the calendar to remove their references
  if (deletedEventRefs.length > 0) {
    removeDeletedEventsFromCalendar(ndk, calendarEvent, deletedEventRefs);
  }

  // Sort functions
  const sortAsc = (a: NDKEvent, b: NDKEvent) =>
    (getStartTime(a) || 0) - (getStartTime(b) || 0);

  const sortDesc = (a: NDKEvent, b: NDKEvent) =>
    (getStartTime(b) || 0) - (getStartTime(a) || 0);

  return {
    upcoming: upcoming.sort(sortAsc),
    past: past.sort(sortDesc),
  };
};

/**
 * Removes deleted event references from a calendar and publishes the updated calendar
 *
 * @param ndk - NDK instance
 * @param calendarEvent - The calendar event to update
 * @param deletedEventRefs - Array of deleted event coordinate strings to remove
 */
async function removeDeletedEventsFromCalendar(
  ndk: NDK,
  calendarEvent: NDKEvent,
  deletedEventRefs: string[]
): Promise<void> {
  try {
    // Never mutate from a context without a signer (the server NDK used by the
    // metadata/ICS routes has none), and never republish a calendar the current
    // user doesn't own — signing it would fork it under the viewer's key.
    if (!ndk.signer) return;
    const user = await ndk.signer.user();
    if (!user?.pubkey || user.pubkey !== calendarEvent.pubkey) return;

    console.log(
      `Removing ${deletedEventRefs.length} deleted events from calendar`
    );

    // Create updated calendar event
    const updatedCalendar = new NDKEvent(ndk);
    updatedCalendar.kind = 31924;
    updatedCalendar.content = calendarEvent.content || "";

    // Filter out the deleted event references
    updatedCalendar.tags = calendarEvent.tags.filter((tag) => {
      if (tag[0] === "a") {
        return !deletedEventRefs.includes(tag[1]);
      }
      return true; // Keep all non-'a' tags
    });

    // Sign and publish the updated calendar
    await updatedCalendar.sign();
    await updatedCalendar.publish();

    console.log(
      `Successfully updated calendar ${calendarEvent.id}, removed ${deletedEventRefs.length} deleted event references`
    );
  } catch (error) {
    console.error("Error updating calendar to remove deleted events:", error);
  }
}

/**
 * Checks if an event has been deleted according to NIP-09
 *
 * @param ndk - NDK instance
 * @param event - The event to check
 * @param pubkey - The event author's public key
 * @param kind - The event kind
 * @param dTag - The d-tag identifier for replaceable events
 * @returns Promise<boolean> - True if the event has been deleted
 */
async function checkForDeletionEvents(
  ndk: NDK,
  event: NDKEvent,
  pubkey: string,
  kind: number,
  dTag: string
): Promise<boolean> {
  try {
    // Query for deletion events (kind 5) from the same author
    const deletionEvents = await ndk.fetchEvents({
      kinds: [5],
      authors: [pubkey],
      // Optional: Add time constraint to improve performance
      since: event.created_at ? event.created_at - 86400 : undefined, // 24 hours before event
    });

    // Check if any deletion event references this calendar event
    for (const deletionEvent of deletionEvents) {
      // Check for 'a' tags that match our event
      const aTags = deletionEvent.tags.filter((tag) => tag[0] === "a");

      for (const aTag of aTags) {
        if (aTag[1] === `${kind}:${pubkey}:${dTag}`) {
          // Verify the deletion event was created after the original event
          if (
            deletionEvent.created_at &&
            event.created_at &&
            deletionEvent.created_at >= event.created_at
          ) {
            console.log(
              `Event ${event.id} has been deleted by ${deletionEvent.pubkey}`
            );
            return true; // Event has been deleted
          }
        }
      }
    }

    return false; // No deletion found
  } catch (error) {
    console.error("Error checking for deletion events:", error);
    return false; // On error, assume not deleted
  }
}

// Helper function to extract start time from event tags
const getStartTime = (event: NDKEvent): number | undefined => {
  const startTag = event.tags.find((t) => t[0] === "start");
  return startTag ? parseInt(startTag[1]) : undefined;
};

/**
 * Encodes an event into a NIP-19 nevent format
 */
export const encodeEventToNevent = (event: NDKEvent): string => {
  try {
    // Get relays from the event if available
    // TODO: add explicit relays

    return nip19.neventEncode({
      id: event.id,
      author: event.pubkey,
      kind: event.kind,
    });
  } catch (error) {
    console.error("Error encoding event to nevent:", error);
    return "";
  }
};

/**
 * Encodes an addressable event into a NIP-19 naddr that embeds relay hints, so
 * a server fetching it (e.g. the polled ICS feed) knows where to look. Hints
 * come from where NDK actually saw the event, unioned with the given fallback
 * defaults, capped to keep the resulting URL reasonable.
 *
 * Use this ONLY where the longer naddr is worth it (the webcal/ICS link) — the
 * plain `encodeEventToNaddr` stays hint-free for human-facing/internal URLs.
 */
export const encodeNaddrWithRelays = (
  event: NDKEvent,
  fallbackRelays: string[] = []
): string => {
  try {
    const dTag = event.tags.find((t) => t[0] === "d")?.[1] || "";
    const seen = event.onRelays?.map((r) => r.url) ?? [];
    const relays = Array.from(new Set([...seen, ...fallbackRelays])).slice(0, 4);

    return nip19.naddrEncode({
      identifier: dTag,
      pubkey: event.pubkey,
      kind: event.kind,
      relays,
    });
  } catch (error) {
    console.error("Error encoding naddr with relays:", error);
    return "";
  }
};

/**
 * Encodes an addressable event into a NIP-19 naddr format
 */
export const encodeEventToNaddr = (event: NDKEvent): string => {
  try {
    // Extract d tag for the identifier
    const dTag = event.tags.find((t) => t[0] === "d")?.[1] || "";

    // TODO: add explicit relays
    return nip19.naddrEncode({
      identifier: dTag,
      pubkey: event.pubkey,
      kind: event.kind,
    });
  } catch (error) {
    console.error("Error encoding event to naddr:", error);
    return "";
  }
};

/**
 * Gets the appropriate NIP-19 encoding for an event based on its kind
 */
export const getEventNip19Encoding = (event: NDKEvent): string => {
  // Replaceable/Parameterized replaceable events should use naddr
  if (
    [30023, 31922, 31923, 31924].includes(event.kind) ||
    (event.kind >= 30000 && event.kind < 40000)
  ) {
    return encodeEventToNaddr(event);
  }

  // Regular events use nevent
  return encodeEventToNevent(event);
};
