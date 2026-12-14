export interface DiscoveryRequest {
  node_id: string;
  providers?: ('claude' | 'codex' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok' | 'hermes')[];
  additional_directories?: string[];
  search?: 'standard' | 'expanded';
  refresh?: boolean;
}

export interface DiscoveryJob<Report> {
  scan_id: string;
  node_id: string;
  state: 'running' | 'completed' | 'cancelled' | 'failed';
  report: Report | null;
  error: { code: string; message: string } | null;
  updated_at: string;
  cached: boolean;
}

export interface DiscoveryApi<Report> {
  start(params: DiscoveryRequest): Promise<DiscoveryJob<Report>>;
  get(scanId: string, signal: AbortSignal): Promise<DiscoveryJob<Report>>;
  cancel(scanId: string): Promise<unknown>;
}

/** Each form owns its scan. Late starts are cancelled even after the form has closed. */
export function createDiscoveryController<Report>(
  api: DiscoveryApi<Report>,
  events: {
    job(job: DiscoveryJob<Report>): void;
    error(error: unknown): void;
  },
  pollMs = 750,
) {
  type Run = {
    active: boolean;
    scanId?: string;
    nodeId: string;
    running: boolean;
    timer?: ReturnType<typeof setTimeout>;
    request: AbortController;
  };
  let current: Run | undefined;
  let disposed = false;
  const cancelRemote = (scanId: string) => {
    void api.cancel(scanId).catch(() => {});
  };
  const stop = () => {
    const run = current;
    current = undefined;
    if (!run) return;
    run.active = false;
    clearTimeout(run.timer);
    run.request.abort();
    if (run.scanId && run.running) cancelRemote(run.scanId);
  };
  const valid = (run: Run) => !disposed && run.active && current === run;
  const failed = (run: Run, error: unknown) => {
    if (!valid(run)) return;
    stop();
    events.error(error);
  };
  const accept = (run: Run, job: DiscoveryJob<Report>) => {
    if (!valid(run)) {
      if (job.state === 'running') cancelRemote(job.scan_id);
      return;
    }
    if (job.node_id !== run.nodeId || (run.scanId && run.scanId !== job.scan_id)) {
      if (job.state === 'running') cancelRemote(job.scan_id);
      failed(run, new Error('Agent discovery returned a different device or scan.'));
      return;
    }
    run.scanId = job.scan_id;
    run.running = job.state === 'running';
    events.job(job);
    if (!run.running) return;
    run.timer = setTimeout(() => {
      if (!valid(run)) return;
      void api.get(job.scan_id, run.request.signal).then(
        (next) => accept(run, next),
        (error) => failed(run, error),
      );
    }, pollMs);
  };
  return {
    start(params: DiscoveryRequest) {
      if (disposed) return;
      stop();
      const run: Run = {
        active: true,
        nodeId: params.node_id,
        running: true,
        request: new AbortController(),
      };
      current = run;
      // Do not abort start: we need its scan ID to release a late acknowledgement.
      void api.start(params).then(
        (job) => accept(run, job),
        (error) => failed(run, error),
      );
    },
    cancel: stop,
    dispose() {
      disposed = true;
      stop();
    },
  };
}
