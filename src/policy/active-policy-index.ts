interface IndexedPolicy {
  id: string;
  expiresAt: number;
}

/**
 * Active policies ordered by expiry.
 *
 * The claim scan runs every minute and needs only policies that are active and
 * unexpired. Finding the expiry boundary by binary search keeps settled and
 * expired policies out of that scan however many accumulate. The boundary is
 * recomputed on every call, so a clock correction cannot hide a live policy.
 *
 * An entry's `expiresAt` must not change while it is indexed.
 */
export class ActivePolicyIndex<T extends IndexedPolicy> {
  private readonly entries: Array<{ policy: T; sequence: number }> = [];
  private nextSequence = 0;

  add(policy: T): void {
    this.entries.splice(this.firstExpiringAfter(policy.expiresAt), 0, {
      policy,
      sequence: this.nextSequence++,
    });
  }

  remove(policy: IndexedPolicy): void {
    // Entries sharing this expiry sit directly before the boundary.
    for (let i = this.firstExpiringAfter(policy.expiresAt) - 1; i >= 0; i -= 1) {
      const candidate = this.entries[i].policy;
      if (candidate.expiresAt !== policy.expiresAt) return;
      if (candidate.id === policy.id) {
        this.entries.splice(i, 1);
        return;
      }
    }
  }

  /** Unexpired policies, in the order they were added. */
  expiringAfter(now: number): T[] {
    return this.inInsertionOrder(this.entries.slice(this.firstExpiringAfter(now)));
  }

  /** Policies at or past expiry, in the order they were added. */
  expiredBy(now: number): T[] {
    return this.inInsertionOrder(this.entries.slice(0, this.firstExpiringAfter(now)));
  }

  private inInsertionOrder(entries: Array<{ policy: T; sequence: number }>): T[] {
    return entries.sort((a, b) => a.sequence - b.sequence).map((entry) => entry.policy);
  }

  private firstExpiringAfter(time: number): number {
    let low = 0;
    let high = this.entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.entries[middle].policy.expiresAt > time) high = middle;
      else low = middle + 1;
    }
    return low;
  }
}
