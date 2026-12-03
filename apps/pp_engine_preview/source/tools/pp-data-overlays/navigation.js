'use strict';

const { fork } = require('child_process');
const path = require('path');

function spawnNavigation() {
    const env = Object.assign({}, process.env, { VSOMEIP_APPLICATION_NAME: 'pp-data-nav-' + process.pid });
    return fork(path.join(__dirname, 'navigation-worker.js'), [], { env });
}

function navigation(spawn = spawnNavigation, timeout = 5500, idleTimeout = 60000) {
    let worker;
    let pending;
    let stopped = false;
    let nextId = 0;
    let idle;

    function scheduleIdle() {
        if (stopped || !worker || worker.retiring) return;
        clearTimeout(idle);
        idle = setTimeout(() => stopWorker(), idleTimeout);
        idle.unref();
    }

    function finish(error, result) {
        if (!pending) return;
        const request = pending;
        pending = null;
        clearTimeout(request.timer);
        if (error) request.reject(error);
        else request.resolve(result);
        scheduleIdle();
    }

    function stopWorker(error) {
        clearTimeout(idle);
        // Retire the worker immediately to reject late replies. Keep its slot occupied
        // until close, so a deadlocked native client cannot overlap a replacement.
        if (worker && !worker.retiring) {
            worker.retiring = true;
            worker.child.kill('SIGKILL');
        }
        finish(error);
    }

    function startWorker() {
        const child = spawn();
        const record = { child, retiring: false };
        worker = record;
        child.on('message', (reply) => {
            if (worker !== record || record.retiring || !pending || !reply || reply.id !== pending.id) return;
            if (reply.error) finish(new Error(reply.error));
            else finish(null, reply.value);
        });
        child.on('error', (error) => {
            if (worker === record) stopWorker(error);
        });
        child.on('disconnect', () => {
            if (worker === record) stopWorker(new Error('Navigation worker disconnected'));
        });
        child.on('close', () => {
            if (worker !== record) return;
            worker = null;
            clearTimeout(idle);
            finish(new Error('Navigation worker closed'));
        });
        return record;
    }

    function request(message) {
        if (stopped) return Promise.reject(new Error('Navigation stopped'));
        if (pending || (worker && (worker.retiring || !worker.child.connected))) {
            return Promise.reject(new Error('Navigation is busy'));
        }
        clearTimeout(idle);
        return new Promise((resolve, reject) => {
            const record = worker || startWorker();
            const id = ++nextId;
            const timer = setTimeout(() => stopWorker(new Error('Navigation timed out')), timeout);
            pending = { id, resolve, reject, timer };
            try {
                record.child.send(Object.assign({ id }, message), (error) => {
                    if (error && pending && pending.id === id) stopWorker(error);
                });
            } catch (error) { stopWorker(error); }
        });
    }

    return {
        open: (target) => request({ op: 'open', target }),
        current: () => request({ op: 'current' }),
        start: (app) => request({ op: 'start', app }),
        close() {
            stopped = true;
            stopWorker(new Error('Navigation stopped'));
        },
    };
}

module.exports = navigation;
