import http from 'node:http';
import https from 'node:https';
import {
    dependencyRequestDuration,
    dependencyFailuresTotal,
    httpClientActiveConnections,
    httpClientRequestDurationSeconds,
    httpClientErrorsTotal,
    defaultLabelValues,
} from '../metrics.js';
import { getTraceContext, generateSpanId } from '../middleware/correlation.js';

let isTracking = false;
let originalHttpRequest = null;
let originalHttpGet = null;
let originalHttpsRequest = null;
let originalHttpsGet = null;
let originalFetch = null;

const injectTraceHeaders = (args) => {
    try {
        const traceCtx = getTraceContext();
        if (!traceCtx) return;

        let options = null;

        if (typeof args[0] === 'string' || args[0] instanceof URL) {
            if (typeof args[1] === 'object' && args[1] !== null) {
                options = args[1];
            } else {
                options = {};
                const cb = typeof args[1] === 'function' ? args[1] : null;
                args[1] = options;
                if (cb) args[2] = cb;
            }
        } else if (typeof args[0] === 'object' && args[0] !== null) {
            options = args[0];
        }

        if (options) {
            options.headers = options.headers ? { ...options.headers } : {};
            if (traceCtx.correlationId && !options.headers['x-request-id'] && !options.headers['X-Request-Id']) {
                options.headers['x-request-id'] = traceCtx.correlationId;
            }
            if (traceCtx.traceId && !options.headers['traceparent'] && !options.headers['Traceparent']) {
                const outboundSpanId = generateSpanId();
                options.headers['traceparent'] = `00-${traceCtx.traceId}-${outboundSpanId}-01`;
            }
        }
    } catch {
        // Trace injection error must never block outbound call
    }
};

const wrapRequest = (originalModule, isHttps = false) => {
    try {
        const originalRequest = originalModule.request;
        const originalGet = originalModule.get;

        if (isHttps) {
            originalHttpsRequest = originalRequest;
            originalHttpsGet = originalGet;
        } else {
            originalHttpRequest = originalRequest;
            originalHttpGet = originalGet;
        }

        const wrappedFn = (original) => {
            return function (...args) {
                const start = process.hrtime.bigint();

                let urlOrOptions = args[0];
                let dependency = 'unknown';

                if (typeof urlOrOptions === 'string' || urlOrOptions instanceof URL) {
                    try {
                        const parsed = new URL(urlOrOptions);
                        dependency = parsed.host || parsed.hostname || 'unknown';
                    } catch {
                        dependency = String(urlOrOptions);
                    }
                } else if (urlOrOptions && typeof urlOrOptions === 'object') {
                    dependency = urlOrOptions.host || urlOrOptions.hostname || 'unknown';
                    if (urlOrOptions.port && !/:\d+$/.test(String(dependency))) dependency += `:${urlOrOptions.port}`;
                }

                // Inject correlation and W3C traceparent headers before request initialization
                injectTraceHeaders(args);

                const req = original.apply(this, args);

                const operation =
                    req.method ||
                    (urlOrOptions && urlOrOptions.method) ||
                    (args[1] && typeof args[1] === 'object' && args[1].method) ||
                    'GET';
                const labels = { dependency, operation, ...defaultLabelValues };
                const baseClientLabels = { host: dependency, ...defaultLabelValues };

                try {
                    httpClientActiveConnections.inc(baseClientLabels);
                } catch {}

                let isFinished = false;
                let errorRecorded = false;
                const decrementActiveOnce = () => {
                    if (!isFinished) {
                        isFinished = true;
                        try {
                            httpClientActiveConnections.dec(baseClientLabels);
                        } catch {}
                    }
                };

                req.once('response', (res) => {
                    try {
                        const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
                        dependencyRequestDuration.observe(labels, durationSeconds);

                        const clientLabels = {
                            host: dependency,
                            method: operation,
                            status: res.statusCode ? String(res.statusCode) : 'unknown',
                            ...defaultLabelValues,
                        };
                        httpClientRequestDurationSeconds.observe(clientLabels, durationSeconds);
                    } catch {}

                    decrementActiveOnce();
                });

                const origEmit = req.emit;
                req.emit = function (event, ...eventArgs) {
                    if (event === 'error' && !errorRecorded) {
                        errorRecorded = true;
                        const err = eventArgs[0];
                        try {
                            const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
                            dependencyRequestDuration.observe(labels, durationSeconds);
                            dependencyFailuresTotal.inc({
                                ...labels,
                                error_type: (err && (err.code || err.name)) || 'Error',
                            });

                            httpClientErrorsTotal.inc({
                                ...baseClientLabels,
                                error_type: (err && (err.code || err.name)) || 'Error',
                            });
                        } catch {}

                        decrementActiveOnce();
                    }
                    return origEmit.apply(this, [event, ...eventArgs]);
                };

                req.once('close', decrementActiveOnce);

                return req;
            };
        };

        originalModule.request = wrappedFn(originalRequest);
        originalModule.get = wrappedFn(originalGet);
    } catch (error) {
        console.error('Error wrapping outbound request:', error);
    }
};

const wrapFetch = () => {
    if (typeof globalThis.fetch !== 'function' || globalThis.fetch._metricsWrapped) return;
    originalFetch = globalThis.fetch;

    const wrappedFetch = async function (input, init) {
        const start = process.hrtime.bigint();
        let dependency = 'unknown';
        let operation = 'GET';

        try {
            if (typeof input === 'string' || input instanceof URL) {
                dependency = new URL(input).host || 'unknown';
            } else if (input && typeof input === 'object' && input.url) {
                dependency = new URL(input.url).host || 'unknown';
                if (input.method) operation = String(input.method).toUpperCase();
            }
        } catch {
            dependency = 'unknown';
        }

        if (init && typeof init === 'object' && init.method) {
            operation = String(init.method).toUpperCase();
        }

        let nextInit = init;
        try {
            const traceCtx = getTraceContext();
            if (traceCtx && typeof globalThis.Headers === 'function') {
                const headers = new globalThis.Headers(
                    init?.headers || (input && typeof input === 'object' && input.headers) || undefined
                );
                if (traceCtx.correlationId && !headers.has('x-request-id')) {
                    headers.set('x-request-id', traceCtx.correlationId);
                }
                if (traceCtx.traceId && !headers.has('traceparent')) {
                    headers.set('traceparent', `00-${traceCtx.traceId}-${generateSpanId()}-01`);
                }
                nextInit = { ...(init || {}), headers };
            }
        } catch {
            // Trace injection error must never block outbound fetch
        }

        const labels = { dependency, operation, ...defaultLabelValues };
        const baseClientLabels = { host: dependency, ...defaultLabelValues };
        try {
            httpClientActiveConnections.inc(baseClientLabels);
        } catch {}

        try {
            const res = await originalFetch.call(this, input, nextInit);
            try {
                const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
                dependencyRequestDuration.observe(labels, durationSeconds);
                httpClientRequestDurationSeconds.observe(
                    {
                        host: dependency,
                        method: operation,
                        status: res?.status ? String(res.status) : 'unknown',
                        ...defaultLabelValues,
                    },
                    durationSeconds
                );
            } catch {}
            return res;
        } catch (err) {
            try {
                const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
                const errorType = err?.cause?.code || err?.code || err?.name || 'Error';
                dependencyRequestDuration.observe(labels, durationSeconds);
                dependencyFailuresTotal.inc({ ...labels, error_type: errorType });
                httpClientErrorsTotal.inc({ ...baseClientLabels, error_type: errorType });
            } catch {}
            throw err;
        } finally {
            try {
                httpClientActiveConnections.dec(baseClientLabels);
            } catch {}
        }
    };

    wrappedFetch._metricsWrapped = true;
    globalThis.fetch = wrappedFetch;
};

/**
 * Automatically instruments outgoing Node.js http, https, and global fetch() requests.
 * Records latency, active connections, status codes, and injects correlation headers.
 */
export const trackOutboundDependencies = () => {
    try {
        if (isTracking) return;
        wrapRequest(http, false);
        wrapRequest(https, true);
        wrapFetch();
        isTracking = true;
    } catch (error) {
        console.error('Error tracking outbound dependencies:', error);
    }
};

/**
 * Restores original unpatched http, https, and fetch client methods.
 * Useful when integrating with OpenTelemetry or custom HTTP interceptors.
 */
export const untrackOutboundDependencies = () => {
    if (!isTracking) return;
    if (originalHttpRequest) http.request = originalHttpRequest;
    if (originalHttpGet) http.get = originalHttpGet;
    if (originalHttpsRequest) https.request = originalHttpsRequest;
    if (originalHttpsGet) https.get = originalHttpsGet;
    if (originalFetch) {
        globalThis.fetch = originalFetch;
        originalFetch = null;
    }
    isTracking = false;
};
