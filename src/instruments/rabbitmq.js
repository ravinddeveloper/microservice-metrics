import {
    rabbitmqPublished,
    rabbitmqConsumed,
    rabbitmqPublishDuration,
    rabbitmqConsumeDuration,
    rabbitmqPublishErrors,
    rabbitmqChannelErrors,
    rabbitmqConnectionState,
    rabbitmqRedeliveries,
    rabbitmqActiveConsumers,
    rabbitmqConsumeErrors,
    defaultLabelValues,
    sanitizeLabels,
} from '../metrics.js';

const trackedModules = new WeakSet();
const trackedConnections = new WeakSet();
const CHANNEL_WRAPPED = Symbol('rabbitmqChannelWrapped');
const consumerCounts = new Map();

const isConnectionAlive = (connection) => connection?.isConnected?.() ?? !connection?._closing;

const wrapChannel = (channel) => {
    if (!channel || channel[CHANNEL_WRAPPED]) return channel;
    channel[CHANNEL_WRAPPED] = true;

    const originalPublish = channel.publish.bind(channel);
    const originalSendToQueue = channel.sendToQueue.bind(channel);
    const originalConsume = channel.consume.bind(channel);
    const channelConsumers = new Map();

    const recordPublishSuccess = (labels, start) => {
        const duration = Number(process.hrtime.bigint() - start) / 1e9;
        rabbitmqPublished.inc(labels);
        rabbitmqPublishDuration.observe(labels, duration);
    };

    const recordPublishError = (exchangeLabel, err) => {
        rabbitmqPublishErrors.inc(
            sanitizeLabels({
                exchange: exchangeLabel,
                error_type: err?.name || 'Error',
            })
        );
    };

    channel.publish = (exchange, routingKey, content, options, callback) => {
        const start = process.hrtime.bigint();
        const exchangeLabel = exchange || 'default';
        const labels = sanitizeLabels({ exchange: exchangeLabel, routing_key: routingKey || '' });
        let wrappedCallback = callback;
        if (typeof callback === 'function') {
            wrappedCallback = (err, ok) => {
                if (err) {
                    recordPublishError(exchangeLabel, err);
                } else {
                    recordPublishSuccess(labels, start);
                }
                callback(err, ok);
            };
        }
        try {
            const result =
                typeof wrappedCallback === 'function'
                    ? originalPublish(exchange, routingKey, content, options, wrappedCallback)
                    : originalPublish(exchange, routingKey, content, options);

            if (typeof wrappedCallback === 'function') {
                return result;
            }

            if (result && typeof result.then === 'function') {
                return result
                    .then((res) => {
                        recordPublishSuccess(labels, start);
                        return res;
                    })
                    .catch((err) => {
                        recordPublishError(exchangeLabel, err);
                        throw err;
                    });
            }

            recordPublishSuccess(labels, start);
            return result;
        } catch (err) {
            recordPublishError(exchangeLabel, err);
            throw err;
        }
    };

    channel.sendToQueue = (queue, content, options, callback) => {
        const start = process.hrtime.bigint();
        const labels = sanitizeLabels({ exchange: '', routing_key: queue || '' });
        let wrappedCallback = callback;
        if (typeof callback === 'function') {
            wrappedCallback = (err, ok) => {
                if (err) {
                    recordPublishError('', err);
                } else {
                    recordPublishSuccess(labels, start);
                }
                callback(err, ok);
            };
        }

        try {
            const result =
                typeof wrappedCallback === 'function'
                    ? originalSendToQueue(queue, content, options, wrappedCallback)
                    : originalSendToQueue(queue, content, options);

            if (typeof wrappedCallback === 'function') {
                return result;
            }

            if (result && typeof result.then === 'function') {
                return result
                    .then((res) => {
                        recordPublishSuccess(labels, start);
                        return res;
                    })
                    .catch((err) => {
                        recordPublishError('', err);
                        throw err;
                    });
            }

            recordPublishSuccess(labels, start);
            return result;
        } catch (err) {
            recordPublishError('', err);
            throw err;
        }
    };

    channel.consume = (queue, handler, options) => {
        const queueKey = queue || 'unknown';
        const queueLabels = sanitizeLabels({ queue: queueKey });
        try {
            rabbitmqActiveConsumers.inc(queueLabels);
            channelConsumers.set(queueKey, (channelConsumers.get(queueKey) || 0) + 1);
            consumerCounts.set(queueKey, (consumerCounts.get(queueKey) || 0) + 1);
        } catch (e) {}

        const wrappedHandler = async (msg) => {
            if (!msg) {
                return handler(msg);
            }

            const start = process.hrtime.bigint();
            let failed = false;

            try {
                if (msg.fields && msg.fields.redelivered) {
                    try {
                        rabbitmqRedeliveries.inc(queueLabels);
                    } catch (e) {}
                }

                await handler(msg);
            } catch (err) {
                failed = true;
                try {
                    rabbitmqConsumeErrors.inc(
                        sanitizeLabels({
                            queue: queueKey,
                            error_type: err?.name || err?.code || 'Error',
                        })
                    );
                } catch (e) {}
                throw err;
            } finally {
                const duration = Number(process.hrtime.bigint() - start) / 1e9;
                if (!failed) {
                    try {
                        rabbitmqConsumed.inc(queueLabels);
                    } catch (e) {}
                }

                try {
                    rabbitmqConsumeDuration.observe(queueLabels, duration);
                } catch (e) {}
            }
        };

        return originalConsume(queue, wrappedHandler, options);
    };

    if (typeof channel.emit === 'function') {
        const origEmit = channel.emit;
        channel.emit = function (event, ...eventArgs) {
            if (event === 'error') {
                const err = eventArgs[0];
                try {
                    rabbitmqChannelErrors.inc(
                        sanitizeLabels({
                            error_type: err?.name || 'Error',
                        })
                    );
                } catch (e) {}
            }
            return origEmit.apply(this, [event, ...eventArgs]);
        };
    }

    channel.once('close', () => {
        try {
            channelConsumers.forEach((count, queueKey) => {
                const labels = sanitizeLabels({ queue: queueKey });
                rabbitmqActiveConsumers.dec(labels, count);
                if (consumerCounts.has(queueKey)) {
                    consumerCounts.set(queueKey, Math.max(0, consumerCounts.get(queueKey) - count));
                }
            });
            channelConsumers.clear();
        } catch (e) {}
    });

    return channel;
};

const wrapConnection = (connection) => {
    if (!connection) return connection;
    if (trackedConnections.has(connection)) return connection;
    trackedConnections.add(connection);

    try {
        rabbitmqConnectionState.set(sanitizeLabels(), 1);
    } catch (e) {}

    const originalCreateChannel = connection.createChannel.bind(connection);
    connection.createChannel = async () => {
        const channel = await originalCreateChannel();
        return wrapChannel(channel);
    };

    if (typeof connection.createConfirmChannel === 'function') {
        const originalCreateConfirmChannel = connection.createConfirmChannel.bind(connection);
        connection.createConfirmChannel = async () => {
            const channel = await originalCreateConfirmChannel();
            return wrapChannel(channel);
        };
    }

    const updateConnectionState = (state) => {
        try {
            rabbitmqConnectionState.set(sanitizeLabels(), state);
        } catch (e) {}
    };

    if (typeof connection.on === 'function') {
        connection.on('connect', () => updateConnectionState(1));
        connection.on('disconnect', () => updateConnectionState(0));
        connection.on('close', () => updateConnectionState(0));
    }

    if (typeof connection.emit === 'function') {
        const origEmit = connection.emit;
        connection.emit = function (event, ...eventArgs) {
            if (event === 'error') {
                updateConnectionState(0);
            }
            return origEmit.apply(this, [event, ...eventArgs]);
        };
    }

    return connection;
};

export const trackRabbitMQ = (amqplibOrConnection) => {
    if (typeof amqplibOrConnection?.createChannel === 'function') {
        return wrapConnection(amqplibOrConnection);
    }

    if (!trackedModules.has(amqplibOrConnection)) {
        trackedModules.add(amqplibOrConnection);

        if (typeof amqplibOrConnection.connect === 'function') {
            const originalConnect = amqplibOrConnection.connect.bind(amqplibOrConnection);
            amqplibOrConnection.connect = async (...args) => {
                const connection = await originalConnect(...args);
                return wrapConnection(connection);
            };
        }
    }

    const candidates = [
        amqplibOrConnection._currentConnection,
        amqplibOrConnection.connection,
        amqplibOrConnection._connection,
    ];

    for (const conn of candidates) {
        if (conn && isConnectionAlive(conn)) {
            wrapConnection(conn);
            break;
        }
    }

    return amqplibOrConnection;
};

export const cleanupRabbitMQMetrics = () => {
    consumerCounts.clear();
    try {
        rabbitmqActiveConsumers.reset();
        rabbitmqConnectionState.set({}, 0);
    } catch (e) {}
};
