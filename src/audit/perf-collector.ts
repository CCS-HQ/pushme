import type { SessionManager } from '../session/session-manager.js';
import type { MemoryGrowthSummary, PerformanceMetricsSnapshot } from '../types.js';

function percentile(sorted: number[], p: number): number | undefined {
  if (sorted.length === 0) return undefined;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

export async function collectPerformanceSnapshot(
  session: SessionManager,
  options: { collectGc?: boolean; includeWaterfall?: boolean } = {}
): Promise<PerformanceMetricsSnapshot> {
  const capturedAt = Date.now();
  if (session.status.activeSurfaceKind !== 'web' || !session.isConnected) {
    return {
      capturedAt,
      longTaskCount: 0,
      maxLongTaskMs: 0,
      totalBlockingTimeMs: 0,
    };
  }

  interface ProbePerfShape {
    lcpMs?: number;
    cls?: number;
    inpMs?: number;
    longTaskCount: number;
    maxLongTaskMs: number;
    totalBlockingTimeMs: number;
    jsHeapUsedMb?: number;
    domNodes?: number;
  }

  const probePerf: ProbePerfShape = await session
    .evalProbePublic<ProbePerfShape>('window.__PUSHME__.getPerformanceSnapshot()', false)
    .catch((): ProbePerfShape => ({
      longTaskCount: 0,
      maxLongTaskMs: 0,
      totalBlockingTimeMs: 0,
    }));

  const transport = session.getTransport();
  const cdpMetrics = transport?.getPerformanceMetrics
    ? await transport.getPerformanceMetrics({ collectGc: options.collectGc }).catch(() => null)
    : null;

  const diag = await session.getDiagnostics({ includeLogs: false, limit: 150 }).catch(() => ({
    ipcTraces: [],
  }));
  const completedTraces = diag.ipcTraces.filter(
    (t) => typeof t.durationMs === 'number' && !Number.isNaN(t.durationMs)
  );
  const sortedDurations = completedTraces
    .map((t) => t.durationMs as number)
    .sort((a, b) => a - b);

  const ipcLatencyP50Ms = percentile(sortedDurations, 50);
  const ipcLatencyP95Ms = percentile(sortedDurations, 95);

  let ipcWaterfall: PerformanceMetricsSnapshot['ipcWaterfall'];
  if (options.includeWaterfall !== false && diag.ipcTraces.length > 0) {
    const tail = diag.ipcTraces.slice(-40);
    const minTs = Math.min(...tail.map((t) => t.timestamp));
    ipcWaterfall = tail.map((t) => ({
      cmd: t.cmd,
      transport: t.transport ?? 'tauri',
      startOffsetMs: Math.max(0, t.timestamp - minTs),
      durationMs: t.durationMs ?? 0,
      status: t.status,
    }));
  }

  return {
    capturedAt,
    ...(probePerf.lcpMs !== undefined ? { lcpMs: probePerf.lcpMs } : {}),
    ...(probePerf.cls !== undefined ? { cls: probePerf.cls } : {}),
    ...(probePerf.inpMs !== undefined ? { inpMs: probePerf.inpMs } : {}),
    longTaskCount: probePerf.longTaskCount ?? 0,
    maxLongTaskMs: probePerf.maxLongTaskMs ?? 0,
    totalBlockingTimeMs: probePerf.totalBlockingTimeMs ?? 0,
    ...(cdpMetrics?.jsHeapUsedMb !== undefined
      ? { jsHeapUsedMb: cdpMetrics.jsHeapUsedMb }
      : probePerf.jsHeapUsedMb !== undefined
      ? { jsHeapUsedMb: probePerf.jsHeapUsedMb }
      : {}),
    ...(cdpMetrics?.domNodes !== undefined
      ? { domNodes: cdpMetrics.domNodes }
      : probePerf.domNodes !== undefined
      ? { domNodes: probePerf.domNodes }
      : {}),
    ...(cdpMetrics?.jsEventListeners !== undefined
      ? { jsEventListeners: cdpMetrics.jsEventListeners }
      : {}),
    ...(cdpMetrics?.documents !== undefined ? { documents: cdpMetrics.documents } : {}),
    ...(ipcLatencyP50Ms !== undefined ? { ipcLatencyP50Ms } : {}),
    ...(ipcLatencyP95Ms !== undefined ? { ipcLatencyP95Ms } : {}),
    ...(ipcWaterfall ? { ipcWaterfall } : {}),
  };
}

export function computeMemoryGrowth(
  before: PerformanceMetricsSnapshot | undefined,
  after: PerformanceMetricsSnapshot | undefined,
  viewsNavigated: number
): MemoryGrowthSummary | undefined {
  if (!before || !after) return undefined;
  const beforeHeap = before.jsHeapUsedMb ?? 0;
  const afterHeap = after.jsHeapUsedMb ?? 0;
  const beforeDom = before.domNodes ?? 0;
  const afterDom = after.domNodes ?? 0;
  if (beforeHeap === 0 && afterHeap === 0 && beforeDom === 0 && afterDom === 0) {
    return undefined;
  }
  return {
    beforeHeapMb: beforeHeap,
    afterHeapMb: afterHeap,
    heapGrowthMb: Math.round((afterHeap - beforeHeap) * 100) / 100,
    beforeDomNodes: beforeDom,
    afterDomNodes: afterDom,
    domNodeGrowth: afterDom - beforeDom,
    viewsNavigated,
  };
}
