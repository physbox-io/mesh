/**
 * A hook for keeping the results of cloth's slow pure functions (a garment's
 * shell, its model, a form's geoms, a mesh's distance grid) between runs.
 * Nothing sets it in the app: there every call computes, after one null
 * check. The tests set a disk cache here under Node (tests/clothDiskCache.ts),
 * so a garment modelled in one run, or one test file, is read back in the
 * next. Kept free of any Node import, so the browser bundle carries none.
 */

/**
 * Computes `compute()` or gives back what it gave before for the same `name`
 * and `args`. `revive` turns a stored copy (plain data, as structured clone
 * makes it) back into what `compute` returns, for a result that is a class.
 */
export type ClothMemo = <T>(name: string, args: readonly unknown[], compute: () => T, revive?: (stored: unknown) => T) => T;

let memo: ClothMemo | null = null;

/** Sets (or, with null, clears) the memo every memoised cloth function goes through. */
export function setClothMemo(m: ClothMemo | null): void {
  memo = m;
}

/** `compute()`, through the memo if one is set. `name` must say which function, as the memo keys by it. */
export function clothMemoised<T>(name: string, args: readonly unknown[], compute: () => T, revive?: (stored: unknown) => T): T {
  return memo ? memo(name, args, compute, revive) : compute();
}
