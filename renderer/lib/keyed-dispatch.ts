/**
 * One IPC listener per channel, fanned out by key (terminalId, channelId)
 * through a Map, instead of every terminal pane or VNC viewer registering its
 * own listener and filtering every chunk by id (N listeners × every chunk).
 *
 * The underlying subscription is made on the first registration and dropped
 * when the last handler goes. Events whose key has no handler go to the
 * "unrouted" listeners (a VNC viewer waiting for vnc:open to tell it its id).
 */
export interface KeyedDispatcher<E> {
  /** Routes events with this key to `handler`; returns the unregister function. */
  register(key: string, handler: (event: E) => void): () => void;
  /** Receives events no registered key claimed. */
  onUnrouted(handler: (event: E) => void): () => void;
}

export function createKeyedDispatcher<E>(
  subscribe: (listener: (event: E) => void) => () => void,
  keyOf: (event: E) => string,
): KeyedDispatcher<E> {
  const handlers = new Map<string, (event: E) => void>();
  const unrouted = new Set<(event: E) => void>();
  let unsubscribe: (() => void) | null = null;

  const deliver = (event: E) => {
    const handler = handlers.get(keyOf(event));
    if (handler) {
      handler(event);
      return;
    }
    for (const h of unrouted) h(event);
  };

  const ensure = () => {
    if (!unsubscribe) unsubscribe = subscribe(deliver);
  };
  const release = () => {
    if (handlers.size === 0 && unrouted.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };

  return {
    register(key, handler) {
      handlers.set(key, handler);
      ensure();
      return () => {
        if (handlers.get(key) === handler) handlers.delete(key);
        release();
      };
    },
    onUnrouted(handler) {
      unrouted.add(handler);
      ensure();
      return () => {
        unrouted.delete(handler);
        release();
      };
    },
  };
}
