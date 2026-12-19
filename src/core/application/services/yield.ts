// Cached reads can resolve entirely in the microtask queue.
export function yieldWhenBusy() {
  let last = performance.now();
  let count = 0;
  return async () => {
    if (++count < 64 && performance.now() - last < 8) return;
    await new Promise(resolve => setTimeout(resolve, 0));
    last = performance.now();
    count = 0;
  };
}
