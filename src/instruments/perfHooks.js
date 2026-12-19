import { performance, PerformanceObserver, constants as perfConstants } from 'node:perf_hooks';
import client from 'prom-client';
import { registry } from '../metrics.js';
const { Gauge, Histogram } = client;

const GC_KIND_NAMES = {
    [perfConstants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
    [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
    [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
    [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
};

const eloLagHistogram = new Histogram({
    name: 'nodejs_eventloop_lag_histogram_seconds',
    help: 'Distribution of event loop lag measured via setImmediate (seconds)',
    buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [],
});

const eluGauge = new Gauge({
    name: 'nodejs_eventloop_utilization_ratio',
    help: 'Event loop utilization ratio (0-1)',
    registers: [],
});

const startupBootstrap = new Gauge({
    name: 'nodejs_startup_bootstrap_complete_ms',
    help: 'Time from process start until Node.js bootstrap completed (ms)',
    registers: [],
});
const startupEnvironment = new Gauge({
    name: 'nodejs_startup_environment_ms',
    help: 'Time from process start until Node.js environment was initialized (ms)',
    registers: [],
});
const startupLoopStart = new Gauge({
    name: 'nodejs_startup_loop_start_ms',
    help: 'Time from process start until the event loop started (ms)',
    registers: [],
});

const gcDurationHistogram = new Histogram({
    name: 'nodejs_gc_duration_seconds',
    help: 'Duration of Node.js garbage collection pauses in seconds',
    labelNames: ['kind'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
    registers: [],
});

const activeResourcesGauge = new Gauge({
    name: 'nodejs_active_resources',
    help: 'Number of active Node.js resources keeping the event loop alive, grouped by type',
    labelNames: ['type'],
    registers: [],
    collect() {
        if (typeof process.getActiveResourcesInfo !== 'function') return;
        const counts = Object.create(null);
        for (const type of process.getActiveResourcesInfo()) {
            counts[type] = (counts[type] || 0) + 1;
        }
        this.reset();
        for (const [type, count] of Object.entries(counts)) {
            this.set({ type }, count);
        }
    },
});

let _prevElu = null;
let _sampleTimer = null;
let _lagTimer = null;
let _gcObserver = null;

function _sampleElu() {
    const current = performance.eventLoopUtilization();
    const delta = performance.eventLoopUtilization(_prevElu, current);
    _prevElu = current;
    eluGauge.set(delta.utilization);
}

function _sampleLagOnce() {
    const start = performance.now();
    setImmediate(() => {
        const lagSec = (performance.now() - start) / 1000;
        eloLagHistogram.observe(lagSec);
    }).unref?.();
}

function _setStartupTimings() {
    const t = performance.nodeTiming;
    if (!t) return;
    if (t.bootstrapComplete > 0) startupBootstrap.set(t.bootstrapComplete);
    if (t.environment > 0) startupEnvironment.set(t.environment);
    if (t.loopStart > 0) startupLoopStart.set(t.loopStart);
}

export function initPerfHooksMetrics({ sampleIntervalMs = 5000 } = {}) {
    // Register metrics lazily if not already registered
    [
        eloLagHistogram,
        eluGauge,
        startupBootstrap,
        startupEnvironment,
        startupLoopStart,
        gcDurationHistogram,
        activeResourcesGauge,
    ].forEach((metric) => {
        if (!registry.getSingleMetric(metric.name)) {
            registry.registerMetric(metric);
        }
    });

    stopPerfHooksMetrics();
    const intervalMs = Number.isFinite(sampleIntervalMs) && sampleIntervalMs > 0 ? sampleIntervalMs : 5000;
    _prevElu = performance.eventLoopUtilization();
    _setStartupTimings();
    _sampleTimer = setInterval(_sampleElu, intervalMs);
    _sampleTimer.unref?.();
    _lagTimer = setInterval(_sampleLagOnce, intervalMs);
    _lagTimer.unref?.();

    try {
        _gcObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                const rawKind = entry.detail?.kind ?? entry.kind;
                const kind = GC_KIND_NAMES[rawKind] || 'unknown';
                gcDurationHistogram.observe({ kind }, entry.duration / 1000);
            }
        });
        _gcObserver.observe({ entryTypes: ['gc'], buffered: false });
    } catch {
        _gcObserver = null;
    }
}

export function stopPerfHooksMetrics() {
    if (_sampleTimer) clearInterval(_sampleTimer);
    if (_lagTimer) clearInterval(_lagTimer);
    if (_gcObserver) {
        try {
            _gcObserver.disconnect();
        } catch {}
        _gcObserver = null;
    }
    _sampleTimer = null;
    _lagTimer = null;
}
