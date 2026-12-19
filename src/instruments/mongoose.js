import {
    mongooseQueryDuration,
    mongooseQueryTotal,
    mongooseQueryErrorsTotal,
    mongooseAggregationDuration,
    mongooseReconnectsTotal,
    mongooseConnectionState,
    defaultLabelValues,
    Builder,
    slowQueryTracker,
} from '../metrics.js';
import config from '../config.js';

const instrumentedConnections = new WeakSet();
const insertManyStartQueues = new WeakMap();

const sanitizeQueryShape = (value, depth = 0) => {
    if (value === null || value === undefined) return '?';
    if (depth > 4) return '[...]';
    if (typeof value !== 'object') return '?';
    if (value instanceof Date || value instanceof RegExp || Buffer.isBuffer(value)) return '?';
    if (value._bsontype === 'ObjectId' || value._bsontype === 'ObjectID') return '?';
    if (Array.isArray(value)) {
        return value.slice(0, 5).map((item) => sanitizeQueryShape(item, depth + 1));
    }
    const out = {};
    const keys = Object.keys(value).slice(0, 20);
    for (const key of keys) {
        out[key] = sanitizeQueryShape(value[key], depth + 1);
    }
    return out;
};

const resolveCollection = (ctx) => {
    if (ctx.mongooseCollection && ctx.mongooseCollection.name) {
        return ctx.mongooseCollection.name;
    } else if (ctx.model && ctx.model.collection && ctx.model.collection.name) {
        return ctx.model.collection.name;
    } else if (ctx._model && ctx._model.collection && ctx._model.collection.name) {
        return ctx._model.collection.name;
    } else if (ctx.constructor && ctx.constructor.collection && ctx.constructor.collection.name) {
        return ctx.constructor.collection.name;
    } else if (ctx.collection && ctx.collection.name) {
        return ctx.collection.name;
    }
    return 'unknown';
};

const resolveOperation = (ctx) => {
    let operation = ctx.op;
    if (!operation) {
        if (typeof ctx.pipeline === 'function') {
            operation = 'aggregate';
        } else if (typeof ctx.isNew === 'boolean') {
            operation = 'save';
        } else if (
            ctx.modelName ||
            typeof ctx.insertMany === 'function' ||
            (ctx.prototype && ctx.prototype.$isMongooseDocument)
        ) {
            operation = 'insertMany';
        } else {
            operation = 'unknown';
        }
    }
    return operation;
};

const isInsertManyContext = (ctx) =>
    ctx &&
    (ctx.modelName || typeof ctx.insertMany === 'function' || (ctx.prototype && ctx.prototype.$isMongooseDocument));

/**
 * Mongoose schema plugin that tracks query and aggregation latencies, counts, errors, and slow queries.
 *
 * Example 1 (Global plugin):
 *   mongoose.plugin(mongooseMetricsPlugin);
 *
 * Example 2 (Per-schema):
 *   const UserSchema = new mongoose.Schema({ name: String });
 *   UserSchema.plugin(mongooseMetricsPlugin);
 *   const User = mongoose.model('User', UserSchema);
 */
const mongooseMetricsPlugin = (schema) => {
    const hooks = [
        'find',
        'findOne',
        'findOneAndUpdate',
        'findOneAndDelete',
        'findOneAndReplace',
        'updateOne',
        'updateMany',
        'save',
        'insertMany',
        'deleteOne',
        'deleteMany',
        'aggregate',
        'count',
        'countDocuments',
        'estimatedDocumentCount',
    ];

    schema.pre(hooks, function () {
        const now = process.hrtime.bigint();
        if (isInsertManyContext(this)) {
            let queue = insertManyStartQueues.get(this);
            if (!queue) {
                queue = [];
                insertManyStartQueues.set(this, queue);
            }
            queue.push(now);
        } else {
            this._startTime = now;
        }
    });

    schema.post(hooks, function (result) {
        try {
            let startTime;
            if (isInsertManyContext(this)) {
                const queue = insertManyStartQueues.get(this);
                startTime = queue && queue.length ? queue.shift() : undefined;
            } else {
                startTime = this._startTime;
            }
            if (!startTime) {
                return;
            }

            const durationSeconds = Number(process.hrtime.bigint() - startTime) / 1e9;
            const collectionName = resolveCollection(this);
            const operation = resolveOperation(this);

            mongooseQueryTotal.inc({
                collection: collectionName,
                operation: operation,
                ...defaultLabelValues,
            });

            mongooseQueryDuration.observe(
                {
                    collection: collectionName,
                    operation: operation,
                    ...defaultLabelValues,
                },
                durationSeconds
            );

            if (config.mongo.topQuery) {
                if (durationSeconds > config.mongo.slowThresholdSeconds) {
                    let queryStr = '';
                    try {
                        if (typeof this.getFilter === 'function') {
                            queryStr = JSON.stringify(sanitizeQueryShape(this.getFilter()));
                        } else if (this._conditions) {
                            queryStr = JSON.stringify(sanitizeQueryShape(this._conditions));
                        } else if (typeof this.pipeline === 'function') {
                            queryStr = JSON.stringify(sanitizeQueryShape(this.pipeline()));
                        } else if (this._pipeline) {
                            queryStr = JSON.stringify(sanitizeQueryShape(this._pipeline));
                        } else if (this._doc) {
                            queryStr = JSON.stringify({ keys: Object.keys(this._doc).slice(0, 20) });
                        }
                    } catch (_) {
                        queryStr = '[unserializable]';
                    }
                    if (queryStr.length > 300) queryStr = queryStr.slice(0, 297) + '...';

                    slowQueryTracker.observe(collectionName, operation, durationSeconds, queryStr);
                }
            }

            if (operation === 'aggregate') {
                mongooseAggregationDuration.observe(
                    {
                        collection: collectionName,
                        ...defaultLabelValues,
                    },
                    durationSeconds
                );
            }
        } catch (err) {
            console.error('Error in mongoose metrics post hook:', err);
        }
    });

    schema.post(hooks, function (error, doc, next) {
        try {
            let startTime;
            if (isInsertManyContext(this)) {
                const queue = insertManyStartQueues.get(this);
                startTime = queue && queue.length ? queue.shift() : undefined;
            } else {
                startTime = this._startTime;
            }

            const collectionName = resolveCollection(this);
            const operation = resolveOperation(this);

            if (startTime) {
                const durationSeconds = Number(process.hrtime.bigint() - startTime) / 1e9;
                mongooseQueryDuration.observe(
                    {
                        collection: collectionName,
                        operation: operation,
                        ...defaultLabelValues,
                    },
                    durationSeconds
                );
                if (operation === 'aggregate') {
                    mongooseAggregationDuration.observe(
                        {
                            collection: collectionName,
                            ...defaultLabelValues,
                        },
                        durationSeconds
                    );
                }
            }

            mongooseQueryErrorsTotal.inc({
                collection: collectionName,
                operation: operation,
                error_type: error?.name || 'Error',
                ...defaultLabelValues,
            });
        } catch (err) {
            console.error('Error in mongoose metrics post error hook:', err);
        }
        if (typeof next === 'function') {
            next(error);
        }
    });
};

/**
 * this should be imported before all schema initializations and before model creation or use mongooseDefaultMetricsPlugin()
 */
const mongooseDefaultMetricsPlugin = (customMongoose = null) => {
    const mg = customMongoose;
    if (!mg) return;

    if (typeof mg.plugin === 'function') {
        mg.plugin(mongooseMetricsPlugin);
    } else if (typeof mg.modelNames === 'function') {
        mg.modelNames().forEach((modelName) => {
            const schema = mg.model(modelName).schema;
            if (schema) {
                schema.plugin(mongooseMetricsPlugin);
            }
        });
    }

    if (mg.connection && !instrumentedConnections.has(mg.connection)) {
        instrumentedConnections.add(mg.connection);
        const conn = mg.connection;
        const updateState = (state) => {
            if (typeof state === 'number') mongooseConnectionState.set(defaultLabelValues, state);
        };
        updateState(conn.readyState);
        conn.on('connected', () => updateState(1));
        conn.on('disconnected', () => updateState(0));
        conn.on('connecting', () => updateState(2));
        conn.on('disconnecting', () => updateState(3));
        conn.on('close', () => updateState(0));
        conn.on('reconnected', () => {
            updateState(1);
            mongooseReconnectsTotal.inc(defaultLabelValues);
        });
    }
};

export { mongooseMetricsPlugin, mongooseDefaultMetricsPlugin };
