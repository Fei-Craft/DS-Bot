// One build at a time per key, shared by every caller that asks for it while it runs.
import { abortedError } from './git.js';

/**
 * @typedef {{ key: string, controller: AbortController, waiters: Set<object>, settled: boolean, promise: Promise<any> }} Flight
 */

/**
 * A registry of in-flight work. A caller that is cancelled leaves at once; when nobody is
 * left waiting the work is stopped and unbound in the same tick, so a request that arrives
 * while its processes are still closing starts fresh work instead of joining a flight whose
 * signal is already aborted.
 */
export function createFlights() {
  /** @type {Map<string, Flight>} */
  const flights = new Map();
  let started = 0;

  /**
   * @param {string} key
   * @param {(signal: AbortSignal) => Promise<any>} work
   */
  function start(key, work) {
    const flight = { key, controller: new AbortController(), waiters: new Set(), settled: false, promise: null };
    // Identity-checked: a flight that was replaced must not take the newer one out of the map.
    const release = () => { if (flights.get(key) === flight) flights.delete(key); };
    flight.promise = work(flight.controller.signal).finally(() => { flight.settled = true; release(); });
    // A flight whose waiters all left still settles, and nothing else handles that rejection.
    flight.promise.catch(() => {});
    flights.set(key, flight);
    started += 1;
    return flight;
  }

  /**
   * The flight to join for a key, or undefined when there is none or it is already abandoned.
   * @param {string} key
   */
  function get(key) {
    const flight = flights.get(key);
    return flight === undefined || flight.controller.signal.aborted ? undefined : flight;
  }

  /**
   * @param {Flight} flight
   * @param {AbortSignal} [signal]
   */
  function join(flight, signal) {
    return new Promise((resolvePromise, reject) => {
      const token = {};
      flight.waiters.add(token);
      const leave = () => {
        if (!flight.waiters.delete(token)) return;
        signal?.removeEventListener('abort', onAbort);
        if (flight.waiters.size === 0 && !flight.settled) {
          flight.controller.abort();
          if (flights.get(flight.key) === flight) flights.delete(flight.key);
        }
      };
      const onAbort = () => { leave(); reject(abortedError()); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      flight.promise.then(
        (value) => { leave(); resolvePromise(value); },
        (error) => { leave(); reject(error); },
      );
    });
  }

  return { start, get, join, size: () => flights.size, started: () => started };
}
