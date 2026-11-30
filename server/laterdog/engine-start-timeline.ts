const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export class EngineStartTimeline {
  #launchedAt: number | null = null;
  #marks = new Map<string, number>();
  #toolServers = 0;
  #lastToolServer = 0;
  #hooks: number[] = [];
  #reported = false;
  readonly #now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  launched(): void {
    this.#launchedAt ??= this.#now();
  }

  mark(name: string): void {
    if (this.#launchedAt === null || this.#marks.has(name)) return;
    this.#marks.set(name, this.#now() - this.#launchedAt);
  }

  toolServerOpened(): void {
    if (this.#launchedAt === null) return;
    this.#toolServers += 1;
    this.#lastToolServer = this.#now() - this.#launchedAt;
    this.mark("first tool server");
  }

  hookAnswered(ms: number): void {
    if (this.#launchedAt === null) return;
    this.mark("first hook");
    this.#hooks.push(ms);
  }

  firstWords(): string | null {
    if (this.#launchedAt === null || this.#reported) return null;
    this.#reported = true;
    this.mark("first words");
    const parts: string[] = [];
    const at = (name: string) => this.#marks.get(name);
    const opened = at("first tool server");
    if (opened !== undefined) parts.push(`${this.#toolServers} tool servers opened ${seconds(opened)} to ${seconds(this.#lastToolServer)}`);
    const hook = at("first hook");
    if (hook !== undefined) parts.push(`first hook ${seconds(hook)}, ${this.#hooks.length} answered in ${seconds(Math.max(...this.#hooks))} at most`);
    for (const name of ["first output", "ready", "model answered"]) {
      const value = at(name);
      if (value !== undefined) parts.push(`${name} ${seconds(value)}`);
    }
    return `first words ${seconds(at("first words")!)} after launch (${parts.join(", ")})`;
  }
}
