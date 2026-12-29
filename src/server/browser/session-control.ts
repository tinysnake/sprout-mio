import type { BrowserAutomationControlReason } from "../../contracts/browser-automation";

export class BrowserControlInterrupted extends Error {
  readonly reason: BrowserAutomationControlReason;

  constructor(
    options: {
      readonly reason?: BrowserAutomationControlReason;
      readonly message?: string;
    } = {},
  ) {
    super(options.message ?? "Browser control changed. Take a fresh snapshot before trying again.");
    this.name = "BrowserControlInterrupted";
    this.reason = options.reason ?? "interrupted";
  }
}

const settle = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    () => undefined,
  );

export class SessionControl {
  readonly agentId: string | null;
  private readonly onGenerationChange: () => void;
  private readonly around: <A>(run: () => Promise<A>, agent: boolean) => Promise<A>;
  private readonly now: () => number;
  private tail: Promise<unknown> = Promise.resolve();
  private latestHuman: {
    entry: { viewerId: string; key: string; input: unknown; run: (input: never) => Promise<void> };
    result: Promise<void>;
  } | null = null;
  private pending: Promise<void> = Promise.resolve();
  private readonly handoff = new Set<Promise<void>>();
  private owner: string | null = null;
  private epoch = 0;
  private closed = false;

  constructor(
    agentId: string | null,
    onGenerationChange: () => void = () => {},
    around: <A>(run: () => Promise<A>, agent: boolean) => Promise<A> = (run) => run(),
    now: () => number = Date.now,
  ) {
    this.agentId = agentId;
    this.onGenerationChange = onGenerationChange;
    this.around = around;
    this.now = now;
  }

  get controller() {
    return this.owner;
  }

  get isOpen() {
    return !this.closed;
  }

  get generation() {
    return this.epoch;
  }

  private enqueue<A>(run: () => Promise<A>, agent = false): Promise<A> {
    this.latestHuman = null;
    const result = this.tail.then(() => this.around(run, agent));
    this.tail = result.then(
      () => this.pending,
      () => this.pending,
    );
    return result;
  }

  track(work: Promise<unknown>) {
    this.pending = Promise.all([this.pending, settle(work)]).then(() => undefined);
  }

  trackUntilHandoff(work: Promise<unknown>) {
    const settled = settle(work).finally(() => {
      this.handoff.delete(settled);
    });
    this.handoff.add(settled);
  }

  assertOpen() {
    if (this.closed)
      throw new BrowserControlInterrupted({
        message: "This browser tab is closed. Call browser_open.",
        reason: "closed",
      });
  }

  private changeOwner(owner: string | null) {
    this.latestHuman = null;
    this.owner = owner;
    this.epoch++;
    this.onGenerationChange();
  }

  private async action<A>(allowed: () => boolean, run: () => Promise<A>, deadlineMs?: number) {
    this.assertOpen();
    if (!allowed())
      throw new BrowserControlInterrupted({
        message: "You do not control this browser tab.",
      });
    const epoch = this.epoch;
    const agent = this.owner === null;
    return this.enqueue(async () => {
      this.assertOpen();
      if (epoch !== this.epoch || !allowed()) throw new BrowserControlInterrupted();
      if (deadlineMs !== undefined && this.now() >= deadlineMs) {
        throw new BrowserControlInterrupted({
          message: "This browser request expired before it could start.",
          reason: "interrupted",
        });
      }
      return run();
    }, agent);
  }

  agentMayAct(agentId: string) {
    return this.agentId === null || this.agentId === agentId;
  }

  agent<A>(agentId: string, run: () => Promise<A>, deadlineMs?: number) {
    if (!this.agentMayAct(agentId))
      return Promise.reject(
        new BrowserControlInterrupted({
          message: "This browser tab belongs to another agent session.",
          reason: "agentMismatch",
        }),
      );
    if (this.owner !== null)
      return Promise.reject(
        new BrowserControlInterrupted({
          message: "A human controls this browser tab.",
          reason: "humanControl",
        }),
      );
    return this.action(() => this.agentMayAct(agentId) && this.owner === null, run, deadlineMs);
  }

  agentCanActNow(agentId: string) {
    return this.agentMayAct(agentId) && this.owner === null;
  }

  observe<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.around(run, true);
  }

  system<A>(run: () => Promise<A>) {
    this.assertOpen();
    return this.enqueue(async () => {
      this.assertOpen();
      return run();
    });
  }

  human<A>(viewerId: string, run: () => Promise<A>) {
    return this.action(() => this.owner === viewerId, run);
  }

  humanLatest<A>(
    viewerId: string,
    key: string,
    input: A,
    run: (input: A) => Promise<void>,
    merge: (waiting: A, next: A) => A = (_waiting, next) => next,
  ): Promise<void> {
    if (this.closed || this.owner !== viewerId) return this.human(viewerId, () => run(input));
    const latest = this.latestHuman;
    if (latest?.entry.viewerId === viewerId && latest.entry.key === key) {
      latest.entry.input = merge(latest.entry.input as A, input);
      latest.entry.run = run;
      return latest.result;
    }
    const entry = { viewerId, key, input, run };
    const result = this.human(viewerId, async () => {
      if (this.latestHuman?.entry === entry) this.latestHuman = null;
      await entry.run(entry.input);
    });
    this.latestHuman = { entry, result };
    return result;
  }

  async take(viewerId: string) {
    this.assertOpen();
    if (this.owner !== null && this.owner !== viewerId) {
      throw new BrowserControlInterrupted({
        message: "Another viewer controls this browser tab.",
      });
    }
    if (this.owner !== viewerId) this.changeOwner(viewerId);
    return this.human(viewerId, async () => {});
  }

  async release(viewerId: string, afterDrain: () => Promise<void> = async () => {}) {
    this.assertOpen();
    if (this.owner !== viewerId) {
      throw new BrowserControlInterrupted({
        message: "Only the controlling viewer can release this browser tab.",
      });
    }
    this.changeOwner(null);
    await this.enqueue(async () => {
      await Promise.all(this.handoff);
      await afterDrain();
    });
  }

  async disconnect(viewerId: string, afterDrain?: () => Promise<void>) {
    if (!this.closed && this.owner === viewerId) await this.release(viewerId, afterDrain);
  }

  async close() {
    if (!this.closed) {
      this.closed = true;
      this.changeOwner(null);
    }
    await this.tail;
  }
}
