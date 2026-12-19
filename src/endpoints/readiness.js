import client from 'prom-client';
import { registry, defaultLabelValues } from '../metrics.js';
import { sendJson } from '../utils/framework.js';

const { Gauge, Histogram } = client;

const readinessCheckStatus =
    registry.getSingleMetric('readiness_check_status') ||
    new Gauge({
        name: 'readiness_check_status',
        help: 'Latest readiness check status (1 = ready, 0 = failing)',
        labelNames: ['name', 'service_name', 'environment', 'instance'],
        registers: [registry],
    });

const readinessCheckDurationSeconds =
    registry.getSingleMetric('readiness_check_duration_seconds') ||
    new Histogram({
        name: 'readiness_check_duration_seconds',
        help: 'Duration of readiness check executions in seconds',
        labelNames: ['name', 'service_name', 'environment', 'instance'],
        buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 2, 5],
        registers: [registry],
    });

const readinessChecks = [];
let _isReady = true;
let _notReadyReason = '';

/**
 * Registers an asynchronous readiness check (e.g. database ping, cache ping).
 *
 * @param {object} options
 * @param {string} options.name - Descriptive name of the dependency or check
 * @param {Function} options.check - Async function returning a promise or throwing on failure
 * @param {number} [options.timeoutMs=5000] - Maximum duration allowed for the check before timing out
 */
const registerReadinessCheck = ({ name, check, timeoutMs = 5000 }) => {
    if (!name || typeof check !== 'function') {
        throw new Error('registerReadinessCheck requires a name and a check function');
    }
    // Update existing check if name already exists, or append
    const existingIndex = readinessChecks.findIndex((c) => c.name === name);
    if (existingIndex !== -1) {
        readinessChecks[existingIndex] = { name, check, timeoutMs };
    } else {
        readinessChecks.push({ name, check, timeoutMs });
    }
};

/**
 * Marks the service as unready immediately.
 * Causes `/ready` probes to return 503 so upstream load balancers remove the instance.
 *
 * @param {string} [reason='Process terminating']
 */
const markNotReady = (reason = 'Process terminating') => {
    _isReady = false;
    _notReadyReason = reason;
};

/**
 * Marks the service as ready to serve traffic.
 */
const markReady = () => {
    _isReady = true;
    _notReadyReason = '';
};

/**
 * Returns current readiness state boolean.
 *
 * @returns {boolean}
 */
const getReadinessStatus = () => _isReady;

/**
 * Clears all registered readiness checks (primarily useful for test teardown).
 */
const clearReadinessChecks = () => {
    readinessChecks.length = 0;
    _isReady = true;
    _notReadyReason = '';
};

/**
 * Universal readiness probe handler.
 * Compatible with Express, Fastify, Koa, NestJS, and native Node.js HTTP.
 *
 * @returns {Function} Route handler function
 */
const readinessHandler = () => {
    return async (reqOrCtx, resOrReply) => {
        if (!_isReady) {
            return sendJson(reqOrCtx, resOrReply, 503, {
                status: 'not ready',
                reason: _notReadyReason || 'Manually marked unready',
                checks: {},
            });
        }

        const failing = [];
        const checkResults = {};

        await Promise.all(
            readinessChecks.map(async ({ name, check, timeoutMs }) => {
                let timer;
                const start = process.hrtime.bigint();
                const labels = { name, ...defaultLabelValues };
                try {
                    const timeoutPromise = new Promise((_, reject) => {
                        timer = setTimeout(() => reject(new Error(`Check timed out after ${timeoutMs}ms`)), timeoutMs);
                    });
                    await Promise.race([check(), timeoutPromise]);
                    checkResults[name] = 'ok';
                    readinessCheckStatus.set(labels, 1);
                } catch (err) {
                    failing.push(name);
                    checkResults[name] = err instanceof Error ? err.message : String(err);
                    readinessCheckStatus.set(labels, 0);
                } finally {
                    clearTimeout(timer);
                    const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
                    readinessCheckDurationSeconds.observe(labels, durationSeconds);
                }
            })
        );

        if (failing.length === 0) {
            return sendJson(reqOrCtx, resOrReply, 200, {
                status: 'ready',
                checks: checkResults,
            });
        }

        return sendJson(reqOrCtx, resOrReply, 503, {
            status: 'not ready',
            failing,
            checks: checkResults,
        });
    };
};

export { registerReadinessCheck, clearReadinessChecks, readinessHandler, markNotReady, markReady, getReadinessStatus };
export { createHttpCheck, createMongoCheck, createRedisCheck, createMemoryCheck } from './checks.js';
