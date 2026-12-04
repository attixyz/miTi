// src/lib/ndkClient.ts
import NDK from "@nostr-dev-kit/ndk";
import { DEFAULT_RELAYS } from "@/lib/relays";

/**
 * Server-side NDK instances are created **per request** and disposed when their
 * relay work is done.
 *
 * The old module-global singleton assumed a long-lived process (Node, Vercel).
 * On Cloudflare Workers an I/O object — here, a relay WebSocket — may only be
 * used by the request that created it, so reusing a shared instance made every
 * request after the first fail (calendar apps polling the ICS feed got 404s).
 *
 * Usage:
 *   const ndk = createNdk();
 *   try { ...fetch... } finally { disposeNdk(ndk); }
 */

/** Create a short-lived NDK for the current request and start connecting. */
export function createNdk(): NDK {
  const ndk = new NDK({ explicitRelayUrls: [...DEFAULT_RELAYS] });
  ndk.connect().catch(() => {
    // A relay that never connects is handled by fetchEventById's timeout.
  });
  return ndk;
}

/** Close every relay socket so this instance leaves no cross-request I/O behind. */
export function disposeNdk(ndk: NDK): void {
  for (const relay of ndk.pool.relays.values()) {
    try {
      relay.disconnect();
    } catch {
      // Best-effort teardown; never let cleanup mask the response.
    }
  }
}
