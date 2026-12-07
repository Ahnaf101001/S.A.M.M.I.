import { EventEmitter } from 'events';
import type { ApprovalRequest } from '../shared/types';

/**
 * Tier-2 safety gate. Every mutating / destructive tool call is parked here until the user explicitly
 * approves (voice "yes / approve" or HUD button) — or it is denied / times out. There is no code path that
 * executes a Tier-2 tool without a resolved `true` from this gate.
 */
export class ApprovalGate extends EventEmitter {
  private pending = new Map<string, { req: ApprovalRequest; resolve: (ok: boolean) => void; timer: NodeJS.Timeout }>();
  constructor(private timeoutSec = 90) { super(); }

  setTimeoutSec(s: number) { this.timeoutSec = s; }

  request(tool: string, args: Record<string, unknown>, summary: string, signal?: AbortSignal): Promise<boolean> {
    const id = 'apr_' + Math.random().toString(36).slice(2, 10);
    const req: ApprovalRequest = { id, tool, args, summary, expiresAt: Date.now() + this.timeoutSec * 1000 };
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.resolve(id, false, 'timeout'), this.timeoutSec * 1000);
      this.pending.set(id, { req, resolve, timer });
      signal?.addEventListener('abort', () => this.resolve(id, false, 'cancelled'), { once: true });
      this.emit('request', req);
    });
  }

  resolve(id: string, approved: boolean, reason: 'user' | 'timeout' | 'cancelled' = 'user') {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(id);
    this.emit('resolved', { id, approved, reason, req: p.req });
    p.resolve(approved);
    return true;
  }

  /** Resolve the most recent pending request (used for voice "yes"/"no"). */
  resolveLatest(approved: boolean) {
    const last = [...this.pending.keys()].pop();
    return last ? this.resolve(last, approved) : false;
  }

  hasPending() { return this.pending.size > 0; }
  list() { return [...this.pending.values()].map((p) => p.req); }
  denyAll() { for (const id of [...this.pending.keys()]) this.resolve(id, false, 'cancelled'); }
}
