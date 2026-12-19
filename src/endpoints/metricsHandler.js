import client from 'prom-client';
import { registry, metricsPayloadSizeBytes, defaultLabelValues, getClusterMetrics } from '../metrics.js';
import config from '../config.js';
import { sendText, sendJson, sendHtml, getRequestHeaders, getRequestQuery } from '../utils/framework.js';
import { analyzeMetrics } from '../dashboard/analyzer.js';
import { renderMetricsDashboard } from '../dashboard/renderDashboard.js';
import { getGrafanaDashboardJson } from '../dashboard/grafanaTemplate.js';

const { Histogram, Counter } = client;

const metricsScrapeDurationSeconds =
    registry.getSingleMetric('metrics_scrape_duration_seconds') ||
    new Histogram({
        name: 'metrics_scrape_duration_seconds',
        help: 'Duration of /metrics scrape serialization in seconds',
        labelNames: ['service_name', 'environment', 'instance'],
        buckets: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 5],
        registers: [registry],
    });

const metricsScrapeErrorsTotal =
    registry.getSingleMetric('metrics_scrape_errors_total') ||
    new Counter({
        name: 'metrics_scrape_errors_total',
        help: 'Total errors while generating the /metrics response',
        labelNames: ['service_name', 'environment', 'instance'],
        registers: [registry],
    });

const PRESERVED_STATE_GAUGES = new Set([
    'http_requests_in_flight',
    'http_active_connections',
    'http_client_active_connections',
    'rabbitmq_active_consumers',
    'rabbitmq_connection_state',
    'redis_connection_state',
    'mongoose_connection_state',
    'circuit_breaker_open',
    'back_pressure_overloaded',
    'back_pressure_reason',
    'back_pressure_active_requests',
    'readiness_check_status',
]);

const resetNonStateMetrics = () => {
    const excludeNames = new Set([
        ...PRESERVED_STATE_GAUGES,
        ...(config.metricsNotToReset || []).map((m) => (typeof m === 'string' ? m : m.name)),
    ]);
    registry.getMetricsAsArray().forEach((metric) => {
        if (!excludeNames.has(metric.name) && typeof metric.reset === 'function') {
            metric.reset();
        }
    });
};

/**
 * Universal Prometheus scrape endpoint handler.
 * Compatible with Express, Fastify, Koa, NestJS, and native Node.js HTTP.
 *
 * Supports automatic analysis and visual Grafana dashboard (disabled by default):
 * - By default: Prometheus scrapers and browsers receive raw Prometheus text exposition
 * - When enabled via options ({ enableDashboard: true }), config (config.dashboard.enabled = true),
 *   or env (METRICS_DASHBOARD_ENABLED=true): browser requests (Accept: text/html) render Grafana dashboard
 * - On demand: ?format=dashboard or ?dashboard=true always renders Grafana dashboard
 * - ?format=json or ?format=analysis: Returns automated health & performance analysis JSON
 * - ?format=grafana: Returns ready-to-import Grafana dashboard JSON template
 *
 * @param {object} [options]
 * @param {boolean} [options.enableDashboard=false] - Whether to serve Grafana dashboard to browsers (disabled by default)
 * @param {string} [options.title] - Custom dashboard title
 * @param {string} [options.metricsEndpoint] - Override metrics endpoint path
 * @param {number} [options.refreshInterval=5] - Default dashboard auto-refresh in seconds
 * @param {number} [options.sloThresholdMs] - Custom latency SLO threshold in ms
 * @returns {Function} Route handler function
 */
const metricsHandler = (options = {}) => {
    const isDashboardEnabled =
        options.enableDashboard === true ||
        (options.enableDashboard === undefined && config.dashboard?.enabled === true) ||
        process.env.METRICS_DASHBOARD_ENABLED === 'true';

    return async (reqOrCtx, resOrReply) => {
        try {
            const query = getRequestQuery(reqOrCtx);
            const headers = getRequestHeaders(reqOrCtx);
            const accept = String(headers.accept || '').toLowerCase();
            const format = String(query.format || '').toLowerCase();

            // 1. Check for Grafana Dashboard request
            // Disabled by default: browser Accept: text/html returns raw text unless explicitly enabled.
            // On demand: ?dashboard=true or ?format=dashboard renders dashboard if requested.
            const explicitlyRequested =
                format === 'dashboard' || format === 'html' || query.dashboard === 'true' || query.dashboard === '';

            const browserWantsHtml =
                isDashboardEnabled &&
                accept.includes('text/html') &&
                format !== 'raw' &&
                format !== 'prometheus' &&
                query.dashboard !== 'false';

            const wantsDashboard =
                (explicitlyRequested || browserWantsHtml) &&
                options.enableDashboard !== false &&
                query.dashboard !== 'false';

            if (wantsDashboard) {
                const analysis = await analyzeMetrics({
                    registry,
                    sloThresholdMs: options.sloThresholdMs || config.dashboard?.sloThresholdMs,
                });
                const html = renderMetricsDashboard(analysis, {
                    title: options.title || config.dashboard?.title,
                    metricsEndpoint:
                        options.metricsEndpoint ||
                        (typeof reqOrCtx?.url === 'string' ? reqOrCtx.url.split('?')[0] : '/metrics'),
                    refreshInterval:
                        options.refreshInterval !== undefined
                            ? options.refreshInterval
                            : (config.dashboard?.refreshInterval ?? 5),
                });
                return sendHtml(reqOrCtx, resOrReply, 200, html);
            }

            // 2. Check for Automated Analysis JSON request
            const wantsAnalysis =
                format === 'json' ||
                format === 'analysis' ||
                format === 'analyzed' ||
                query.analyze === 'true' ||
                query.analyze === '' ||
                (accept.includes('application/json') && !accept.includes('*/*') && format !== 'raw');

            if (wantsAnalysis) {
                const analysis = await analyzeMetrics({
                    registry,
                    sloThresholdMs: options.sloThresholdMs,
                });
                return sendJson(reqOrCtx, resOrReply, 200, analysis);
            }

            // 3. Check for Grafana Dashboard JSON template export
            if (format === 'grafana') {
                const grafanaJson = getGrafanaDashboardJson({
                    title: options.title,
                });
                return sendJson(reqOrCtx, resOrReply, 200, grafanaJson);
            }

            // 4. Default / Raw Prometheus exposition
            const scrapeStart = process.hrtime.bigint();
            const metricsText = await registry.metrics();
            const bytes = Buffer.byteLength(metricsText, 'utf8');

            metricsPayloadSizeBytes.set(defaultLabelValues, bytes);
            metricsScrapeDurationSeconds.observe(
                defaultLabelValues,
                Number(process.hrtime.bigint() - scrapeStart) / 1e9
            );

            const contentType = registry.contentType;
            sendText(reqOrCtx, resOrReply, 200, metricsText, contentType);

            if (
                config.resetAfterScrape ||
                (config.maxMetricsSizeMb && bytes / (1024 * 1024) > config.maxMetricsSizeMb)
            ) {
                resetNonStateMetrics();
            }
        } catch (err) {
            metricsScrapeErrorsTotal.inc(defaultLabelValues);
            sendText(reqOrCtx, resOrReply, 500, err instanceof Error ? err.message : String(err));
        }
    };
};

/**
 * Universal handler to reset Prometheus metrics.
 * Useful for automated test suites and debug endpoints.
 *
 * @returns {Function} Route handler function
 */
const resetMetricsHandler = () => {
    return (reqOrCtx, resOrReply) => {
        try {
            resetNonStateMetrics();
            sendJson(reqOrCtx, resOrReply, 200, { message: 'Metrics reset successfully' });
        } catch (err) {
            sendText(reqOrCtx, resOrReply, 500, err instanceof Error ? err.message : String(err));
        }
    };
};

/**
 * Universal Prometheus scrape endpoint handler for Node.js Cluster / PM2 cluster mode.
 * Aggregates metrics from all worker processes via IPC.
 *
 * @returns {Function} Route handler function
 */
const clusterMetricsHandler = () => {
    return async (reqOrCtx, resOrReply) => {
        try {
            const metricsText = await getClusterMetrics();
            const contentType = registry.contentType;
            sendText(reqOrCtx, resOrReply, 200, metricsText, contentType);
        } catch (err) {
            sendText(reqOrCtx, resOrReply, 500, err instanceof Error ? err.message : String(err));
        }
    };
};

export { metricsHandler, resetMetricsHandler, clusterMetricsHandler };
