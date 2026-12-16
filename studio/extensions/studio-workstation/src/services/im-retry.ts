/** Keep clients from retrying in lockstep after a shared outage. */
export function imBackoff(minimum = 1_000, maximum = 60_000) {
  let delay = minimum;
  return {
    reset() { delay = minimum; },
    next() {
      const wait = delay * (0.8 + Math.random() * 0.2);
      delay = Math.min(maximum, delay * 2);
      return wait;
    },
  };
}
