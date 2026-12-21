// Minimal types for the parts of the Workers runtime module used by
// contact-email-limiter.ts. The module itself is provided by the Workers
// runtime (workerd); this project doesn't install @cloudflare/workers-types.
declare module "cloudflare:workers" {
  interface SqlCursor<T> {
    one(): T;
    toArray(): T[];
  }
  interface SqlStorage {
    exec<T = Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ): SqlCursor<T>;
  }
  interface DurableObjectStorage {
    sql: SqlStorage;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAll(): Promise<void>;
  }
  interface DurableObjectState {
    storage: DurableObjectStorage;
  }
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
