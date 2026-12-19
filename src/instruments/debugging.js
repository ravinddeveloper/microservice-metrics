import { unhandledRejectionsTotal, uncaughtExceptionsTotal, defaultLabelValues } from '../metrics.js';

let _registered = false;

const classifyReason = (reason) => {
    if (reason === null || reason === undefined) return 'unknown';
    if (typeof reason === 'object' && typeof reason.name === 'string' && reason.name) {
        return reason.name;
    }
    return typeof reason;
};

export const initDebuggingMetrics = () => {
    if (_registered) return;
    _registered = true;

    process.on('unhandledRejection', (reason) => {
        unhandledRejectionsTotal.inc({
            reason: classifyReason(reason),
            ...defaultLabelValues,
        });
    });

    process.on('uncaughtException', (error) => {
        uncaughtExceptionsTotal.inc({
            error_type: error?.name || 'Error',
            ...defaultLabelValues,
        });
    });
};
