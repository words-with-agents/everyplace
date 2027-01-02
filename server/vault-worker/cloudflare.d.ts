declare module "cloudflare:workers" {
  /** What another Worker calls through a binding. */
  export abstract class WorkerEntrypoint<Env> {
    protected env: Env
  }
}
