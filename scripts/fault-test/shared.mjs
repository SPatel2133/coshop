export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// One steady clock, in microseconds, shared by every thread in the process.
export const now = () => Number(process.hrtime.bigint() / 1000n);
// A repeatable stream of choices. (mulberry32)
export const choices = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
};
export const lines = (bag) =>
  bag.items
    .map(({ variantId, quantity, pickedBy }) => ({ variant: variantId, quantity, picker: pickedBy.id }))
    .sort((a, b) => (a.variant < b.variant ? -1 : 1));
