// MAIN-world counter of the page's pending short timers, for the quiet wait (agent.js quietStart/quietState).
// Firefox runs page timers in a background tab at most once a second, and agent tabs open in the background:
// a page that changes 400 ms after a click changes ~1 s later, after the DOM looked quiet. So the quiet wait also
// waits for short timers (<= 1 s) the page set after the action started.
// Limits: only setTimeout with a function; a timer set inside another timer is not counted (polling loops would
// otherwise keep the page busy); the page can see the wrapper; the server caps the wait (max).
(() => {
  if (Object.hasOwn(window, '__bbmTimers')) return;
  const set = window.setTimeout;
  const clear = window.clearTimeout;
  const pending = new Map(); // id -> generation
  let gen = 0;
  let inTimer = 0;
  window.setTimeout = function (fn, ms, ...args) {
    if (typeof fn !== 'function') return set.call(this, fn, ms, ...args);
    const counted = !inTimer && (Number(ms) || 0) <= 1000;
    const id = set.call(
      this,
      function () {
        pending.delete(id);
        inTimer++;
        try {
          return fn.apply(this, args);
        } finally {
          inTimer--;
        }
      },
      ms,
    );
    if (counted) pending.set(id, gen);
    return id;
  };
  window.clearTimeout = function (id) {
    pending.delete(id);
    return clear.call(this, id);
  };
  Object.defineProperty(window, '__bbmTimers', {
    value: Object.freeze({
      mark() {
        gen++;
      },
      pending() {
        let n = 0;
        for (const g of pending.values()) if (g === gen) n++;
        return n;
      },
    }),
  });
})();
