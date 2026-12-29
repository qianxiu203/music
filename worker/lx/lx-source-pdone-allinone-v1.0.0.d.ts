/**
 * Type surface for the derived pdone allinone source (worker-v1).
 *
 * The runtime file is mechanically derived from the vendored pdone allinone
 * v1.0.0 script (upstream commit d078706ccc26956d9141044c6e5195ba8e833958,
 * upstream SHA-256 6a967cc7cdccf99c3b9f398a9926ac8fe0a484664c2cbca45918a550a3aa56cc
 * for the 55581-byte stripped body). Only the install factory is new: every
 * install gets its own module cache, scheduler, health state, pending map, and
 * URL cache, so no state leaks across requests.
 *
 * Consumers should treat this as the narrow contract this Worker needs:
 * installPdoneSource receives a request-scoped LX shim API object and returns
 * the registered handler plus the scheduler (for diagnostics) and the source
 * descriptor payload that the shim forwards as the `inited` event.
 */

/** Result of installing the pdone allinone source onto a shim API. */
export interface InstalledPdoneSource {
  /** `lx.on(EVENT_NAMES.request)` listener for `action === 'musicUrl'`. */
  handler: (event: {
    action: string;
    source: string;
    info: { musicInfo?: Record<string, unknown>; type?: string } & Record<string, unknown>;
  }) => Promise<string | { url: string }>;
  /** Exposed for diagnostics / tests; owns health, pending, and cache state. */
  scheduler: Record<string, unknown>;
  /** `sources` payload for the shim `inited` event. */
  declaredSources: Record<string, { name?: string }>;
}

/** Options accepted by the derived factory (request-scoped install). */
export interface InstallPdoneSourceConfig {
  /** Absolute epoch-ms deadline inherited from the route (0/undefined = none). */
  deadlineAt?: number;
  /** Overrides for the source's internal scheduler defaults. */
  schedulerConfig?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/**
 * Install the pdone allinone source onto the given request-scoped LX shim API.
 * Registers the `request` handler and sends `inited`; each call is fully
 * isolated (module cache, scheduler, health, pending, URL cache).
 */
export function installPdoneSource(
  lx: unknown,
  config?: InstallPdoneSourceConfig,
): InstalledPdoneSource;
