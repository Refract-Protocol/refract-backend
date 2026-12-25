import { ActivePolicyIndex } from "./active-policy-index";

const NOW = 1_000_000;

/** Counts reads of `expiresAt`, i.e. how many policies a lookup examines. */
function countingPolicy(id: string, expiresAt: number, counter: { reads: number }) {
  return {
    id,
    get expiresAt() {
      counter.reads += 1;
      return expiresAt;
    },
  };
}

describe("ActivePolicyIndex", () => {
  it("splits policies at the expiry boundary and keeps insertion order", () => {
    const index = new ActivePolicyIndex<{ id: string; expiresAt: number }>();
    index.add({ id: "late", expiresAt: NOW + 50 });
    index.add({ id: "expired", expiresAt: NOW - 1 });
    index.add({ id: "soon", expiresAt: NOW + 1 });
    index.add({ id: "boundary", expiresAt: NOW });

    expect(index.expiringAfter(NOW).map((p) => p.id)).toEqual(["late", "soon"]);
    expect(index.expiredBy(NOW).map((p) => p.id)).toEqual(["expired", "boundary"]);
  });

  it("removes only the matching policy when several share an expiry", () => {
    const index = new ActivePolicyIndex<{ id: string; expiresAt: number }>();
    for (const id of ["a", "b", "c"]) index.add({ id, expiresAt: NOW + 10 });

    index.remove({ id: "b", expiresAt: NOW + 10 });
    index.remove({ id: "unknown", expiresAt: NOW + 10 });

    expect(index.expiringAfter(NOW).map((p) => p.id)).toEqual(["a", "c"]);
  });

  it("returns a policy again if the clock is corrected backwards", () => {
    const index = new ActivePolicyIndex<{ id: string; expiresAt: number }>();
    index.add({ id: "live", expiresAt: NOW + 10 });

    expect(index.expiringAfter(NOW + 1_000)).toEqual([]);
    expect(index.expiringAfter(NOW).map((p) => p.id)).toEqual(["live"]);
  });

  it("does not visit settled or expired policies when selecting due ones", () => {
    const counter = { reads: 0 };
    const index = new ActivePolicyIndex<{ id: string; expiresAt: number }>();
    for (let i = 0; i < 5_000; i += 1) index.add(countingPolicy(`expired-${i}`, NOW - 5_000 + i, counter));
    for (let i = 0; i < 5_000; i += 1) {
      const settled = countingPolicy(`settled-${i}`, NOW + 1 + i, counter);
      index.add(settled);
      index.remove(settled);
    }
    index.add(countingPolicy("due-1", NOW + 10, counter));
    index.add(countingPolicy("due-2", NOW + 20, counter));

    counter.reads = 0;
    expect(index.expiringAfter(NOW).map((p) => p.id)).toEqual(["due-1", "due-2"]);
    expect(counter.reads).toBeLessThan(20);
  });
});
