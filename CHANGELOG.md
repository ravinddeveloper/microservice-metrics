# Changelog

All notable changes to `microservice-metrics` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.0.3] - 2026-12-19

### Added
- **Backpressure live diagnostics & CPU throttling** (`src/middleware/backPressure.js`):
  - `back_pressure_rejections_total{reason}` — live counter for HTTP `429` rejections during active overload.
  - `back_pressure_triggers_total{reason}` — counts overload entries and breach reason transitions.
  - `back_pressure_reason{reason}` — gauge indicating the active breach reason (`1`), cleared on recovery.
  - `back_pressure_episode_duration_seconds` — histogram of completed overload episode durations.
  - `container_cpu_throttled_total` and `container_cpu_throttled_seconds_total` — cgroup v2 `cpu.stat` delta counters (baselined on first read).
  - Exported `isP95LatencyEnabled()` to synchronize middleware-level p95 latency configuration with HTTP middleware.
- **Readiness check metrics** (`src/endpoints/readiness.js`):
  - `readiness_check_status{name}` (`1` = ready, `0` = failing) and `readiness_check_duration_seconds{name}`.
- **Scrape self-monitoring & safe resets** (`src/endpoints/metricsHandler.js`):
  - `metrics_scrape_duration_seconds` histogram and `metrics_scrape_errors_total` counter.
  - `PRESERVED_STATE_GAUGES` / `resetNonStateMetrics()` to preserve live state gauges across scrape/size resets and `resetMetricsHandler()`.
- **Mongoose state & failed query timing** (`src/metrics.js`, `src/instruments/mongoose.js`, `src/index.js`, `index.d.ts`):
  - Exported `mongoose_connection_state` (`0` disconnected, `1` connected, `2` connecting, `3` disconnecting).
  - Failed queries now also observe duration in `mongoose_query_duration_seconds` (and `mongoose_aggregation_duration_seconds` for aggregations).
- **Node.js GC & active resources** (`src/instruments/perfHooks.js`):
  - `nodejs_gc_duration_seconds{kind}` via `PerformanceObserver` (disconnected cleanly on `stopPerfHooksMetrics()`).
  - `nodejs_active_resources{type}` via `process.getActiveResourcesInfo()`.
- **Global `fetch()` / `undici` instrumentation** (`src/instruments/outbound.js`):
  - Wraps `globalThis.fetch` with latency, status, error, active connection metrics, W3C `traceparent`/`x-request-id` header injection (using `globalThis.Headers`), and restoration via `untrackOutboundDependencies()`.

### Fixed
- **Request timeout** (`src/middleware/timeout.js`):
  - Switched from `req.once('close')` to `res.once('close')` guarded by `!res.writableEnded` to prevent false HTTP `499` aborts after normal POST/PUT body completion.
  - Replaced direct `req.signal = combined` assignment with guarded `Object.defineProperty` (fixes `TypeError` on Node 24 where `IncomingMessage.signal` is getter-only).
  - Added re-entry guard, `configurable: true` on `req.ip`, `!res.destroyed` response guard, and positive-integer env var validation.
- **Circuit breaker** (`src/instruments/circuitBreaker.js`):
  - Prevented `undefined` return on concurrent `halfOpen` `EOPENBREAKER` rejections (returns destroyed `ClientRequest` and increments `circuit_breaker_rejections_total`).
  - Rejected breaker promise on HTTP `5xx` responses so upstream 5xx outages trip the breaker.
  - Read `method`/`path` from `args[1]` for `http.request(url, options, cb)`, prevented `host:port:port`, reset `circuit_breaker_open` to `0` on eviction (both `getBreaker` and `createCircuitBreaker`), and intercepted `req.emit('error')`.
- **Outbound HTTP** (`src/instruments/outbound.js`):
  - Prevented `host:port:port`, checked `args[1]?.method`, and intercepted `req.emit('error')` with deduplication to preserve unhandled-error semantics.
- **Redis** (`src/instruments/redis.js`, `src/metrics.js`):
  - Added `'command'` to `redis_connection_errors_total` `labelNames` so error metrics are no longer silently dropped.
  - Fixed `ioredis` `client.call()` `key_prefix` extraction, added `multi._queue` pipeline support, added cluster connection tracking + `+node` wrapping, and made `untrackRedis()` restore original methods and detach listeners.
- **RabbitMQ** (`src/instruments/rabbitmq.js`):
  - Preserved `ConfirmChannel` callbacks on `publish()` and `sendToQueue()`.
  - Tracked per-channel consuming queues so `rabbitmq_active_consumers` decrements on channel `close`.
  - Added null-safe `err?.name` guards, removed unused `isRedelivery`, and intercepted `emit('error')` on channels and connections.
- **Mongoose** (`src/instruments/mongoose.js`, `src/metrics.js`):
  - Sanitized slow-query `query` labels via `sanitizeQueryShape()` (PII-free, cardinality-bounded; field keys only for `_doc`).
  - Fixed concurrent `insertMany` timing race via per-model FIFO `WeakMap` queue.
  - Added null-safe `error?.name` guard and `WeakSet` guards against duplicate plugin/listener registration in `initMetrics({ mongoose })`.
- **Core initialization** (`src/metrics.js`):
  - Stopped forcing `redis_connection_state = 1` and `rabbitmq_connection_state = 1` during `initMetrics()`.
  - Replaced `endpointAllowlist`/`endpointDenylist` when explicitly passed instead of duplicating entries.
  - Fixed `Pushgateway` constructor options argument (`{}` instead of `[]`).
- **Debugging, Perf Hooks & VM Monitor** (`src/instruments/debugging.js`, `src/instruments/perfHooks.js`, `src/instruments/vmMonitor.js`):
  - Replaced raw `unhandledRejection` reason strings with low-cardinality `classifyReason()` (safe for null-prototype objects); kept `uncaughtException` count-only.
  - Validated positive `sampleIntervalMs` in `initPerfHooksMetrics()`.
  - Switched `vmMonitor` directory scan to sequential walk (symlink/loop-safe, ignores files deleted mid-scan) with positive interval validation and overlap guard.
- **HTTP, Runtime State & IP Extraction** (`src/middleware/http.js`, `src/middleware/runtimeState.js`, `src/utils/framework.js`):
  - Removed unsanitized GraphQL `operationName` fallback, aligned `incrementActive()`/`decrementActive()` with `trackedInFlight`, moved increments after listener registration, supported parameterized allowlists at request start, and wired `isP95LatencyEnabled()`.
  - Validated `MAX_SAMPLES` / `RESET_WINDOW_MS` as positive integers and detected container cgroup v1/v2 CPU quotas.
  - Hardened `getClientIp()` to prefer Express-resolved `req.ip` and fall back to the rightmost `X-Forwarded-For` hop (prevents client spoofing), and removed deprecated `req.connection?.remoteAddress`.
- **TypeScript declarations & docs** (`index.d.ts`, `README.md`):
  - Removed duplicate `vmMonitoring` / `debuggingMetrics` fields in `ObservabilityOptions` and added `mongooseConnectionState`.
  - Updated `README.md` with `v0.0.3` release highlights, accurate `prom-client` dependency note, `fetch()` note, new metrics tables, and `npm run format` command.

## [0.0.2] - Previous Release
- Baseline multi-framework Prometheus observability package (Express, Fastify, Koa, NestJS, native Node.js HTTP), W3C tracing, correlation IDs, health/readiness probes, interactive Grafana dashboard, circuit breakers, and backpressure load shedding.
