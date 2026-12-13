export interface ActionTarget {

  readonly scope: string;

  readonly objectId: string;
}

export interface ActionPointer {
  readonly clientX: number;
  readonly clientY: number;
}

export interface ActionRound extends ActionTarget {
  readonly round: number;
}

interface ActiveEntry {
  readonly round: ActionRound;
  readonly startedAt: number;
  readonly pointer?: ActionPointer;
}

interface DisplacementGuard {
  readonly objectId: string;
  readonly pointer: ActionPointer;
  readonly until: number;
}

const DISPLACEMENT_GUARD_MS = 250;
const POINTER_SLOP_PX = 6;

export class ActionGuard {
  private readonly active = new Map<string, Map<string, ActiveEntry>>();
  private readonly shiftGuards = new Map<string, DisplacementGuard>();
  private nextRound = 0;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly guardMs: number = DISPLACEMENT_GUARD_MS,
  ) {}

  begin(target: ActionTarget, pointer?: ActionPointer): ActionRound | null {
    const now = this.now();
    const scopeMap = this.active.get(target.scope);
    if (scopeMap?.has(target.objectId)) return null;

    if (pointer) {
      const shift = this.shiftGuards.get(target.scope);
      if (shift) {
        if (now >= shift.until) {
          this.shiftGuards.delete(target.scope);
        } else if (
          shift.objectId !== target.objectId &&
          this.samePointer(shift.pointer, pointer)
        ) {
          return null;
        }
      }
      if (scopeMap) {
        for (const entry of scopeMap.values()) {
          if (
            entry.round.objectId !== target.objectId &&
            entry.pointer &&
            now < entry.startedAt + this.guardMs &&
            this.samePointer(entry.pointer, pointer)
          ) {
            return null;
          }
        }
      }
    }

    const round = Object.freeze({ ...target, round: ++this.nextRound });
    const nextScopeMap = scopeMap ?? new Map<string, ActiveEntry>();
    if (!scopeMap) this.active.set(target.scope, nextScopeMap);
    nextScopeMap.set(target.objectId, { round, startedAt: now, pointer });
    return round;
  }

  isCurrent(round: ActionRound): boolean {
    return this.active.get(round.scope)?.get(round.objectId)?.round === round;
  }

  finish(round: ActionRound): void {
    const scopeMap = this.active.get(round.scope);
    const entry = scopeMap?.get(round.objectId);
    if (entry?.round !== round) return;
    scopeMap!.delete(round.objectId);
    if (scopeMap!.size === 0) this.active.delete(round.scope);

    if (entry.pointer) {
      const now = this.now();
      this.shiftGuards.set(round.scope, {
        objectId: round.objectId,
        pointer: entry.pointer,
        until: now + this.guardMs,
      });
    }
  }

  invalidate(scope: string): void {
    this.active.delete(scope);
    this.shiftGuards.delete(scope);
  }

  private samePointer(left: ActionPointer, right: ActionPointer): boolean {
    return Math.hypot(left.clientX - right.clientX, left.clientY - right.clientY) <= POINTER_SLOP_PX;
  }
}

export const actionGuard = new ActionGuard();
