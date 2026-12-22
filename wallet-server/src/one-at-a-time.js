// One change at a time per key: a read-change-write that waits for the ones before it, so two requests that land at the
// same moment don't overwrite each other. In this process only (the server runs as one).
export function oneAtATime() {
  const queues = new Map();
  return (key, fn) => {
    const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {}).then(() => { if (queues.get(key) === tail) queues.delete(key); });
    queues.set(key, tail);
    return run;
  };
}
