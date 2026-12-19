import os from 'os';
import fs from 'fs';
import path from 'path';
import {
    vmTotalMemoryBytes,
    vmUsedMemoryBytes,
    vmCpuUsagePercent,
    vmStorageUsageBytes,
    defaultLabelValues,
} from '../metrics.js';

/**
 * Returns CPU usage percent per core by computing the delta between two os.cpus() snapshots
 * separated by sampleMs milliseconds. This is accurate unlike a single snapshot.
 */
const getCpuUsagePerCore = (sampleMs = 500) =>
    new Promise((resolve) => {
        const before = os.cpus();
        setTimeout(() => {
            const after = os.cpus();
            const cores = after.map((cpu, i) => {
                const prev = before[i] || cpu;
                const deltaIdle = cpu.times.idle - prev.times.idle;
                const deltaTotal =
                    Object.values(cpu.times).reduce((a, b) => a + b, 0) -
                    Object.values(prev.times).reduce((a, b) => a + b, 0);
                const usage = deltaTotal > 0 ? (((deltaTotal - deltaIdle) / deltaTotal) * 100).toFixed(2) : '0.00';
                return { core: `core ${i + 1}`, usage };
            });
            resolve(cores);
        }, sampleMs);
    });

const getDirectorySize = async (directory, visited = new Set()) => {
    let real;
    try {
        real = await fs.promises.realpath(directory);
    } catch {
        return 0;
    }
    if (visited.has(real)) return 0;
    visited.add(real);

    let dirents;
    try {
        dirents = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
        return 0;
    }

    let total = 0;
    for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) continue;
        const res = path.resolve(directory, dirent.name);
        if (dirent.isDirectory()) {
            total += await getDirectorySize(res, visited);
        } else {
            try {
                total += (await fs.promises.lstat(res)).size;
            } catch {
                // Ignore files rotated/deleted mid-scan
            }
        }
    }
    return total;
};

const getStorageUsage = async () => {
    const dir = process.env.LOGS_STORAGE_PATH;
    if (!dir) return 0;
    try {
        return await getDirectorySize(dir);
    } catch (err) {
        console.error('vmMonitor/getStorageUsage', err.message);
        return 0;
    }
};

let _running = false;

const monitorVM = async () => {
    if (_running) return;
    _running = true;
    try {
        const labels = defaultLabelValues;

        const cores = await getCpuUsagePerCore();
        cores.forEach(({ core, usage }) => vmCpuUsagePercent.set({ core, ...labels }, +usage));

        vmTotalMemoryBytes.set(labels, os.totalmem());
        vmUsedMemoryBytes.set(labels, os.totalmem() - os.freemem());

        const storageBytes = await getStorageUsage();
        vmStorageUsageBytes.set(labels, storageBytes);
    } catch (err) {
        console.error('vmMonitor/error', err.message);
    } finally {
        _running = false;
    }
};

let _timer = null;

export const initVmMonitoring = (intervalSeconds) => {
    if (_timer) return;
    const parsedArg = parseInt(intervalSeconds, 10);
    const parsedEnv = parseInt(process.env.VM_MONITORING_TIME_INTERVAL_SECONDS, 10);
    const seconds =
        Number.isFinite(parsedArg) && parsedArg > 0
            ? parsedArg
            : Number.isFinite(parsedEnv) && parsedEnv > 0
              ? parsedEnv
              : 10;
    _timer = setInterval(monitorVM, seconds * 1000);
    if (_timer.unref) _timer.unref();
};

export const stopVmMonitoring = () => {
    if (_timer) {
        clearInterval(_timer);
        _timer = null;
    }
};
