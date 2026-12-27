'use strict';

const { fork } = require('child_process');
const path = require('path');
const { READ_BUSY } = require('./m-mode');

const TIMEOUT_MS = 12000;
const RETRY_MS = 5000;
const MAX_RETRY_MS = 60000;
const SHUTDOWN_MS = 3000;
const WATCH_MS = 2000;
// This process missed its own timer for this long, so the head unit was suspended.
const SLEEP_MS = 15000;

function spawnWorker() {
    const env = Object.assign({}, process.env, { VSOMEIP_APPLICATION_NAME: 'pp-data-mmode-' + process.pid });
    return fork(path.join(__dirname, 'm-mode-worker.js'), [], { env });
}

function createMModeTransport(onEvent, onLost, spawn = spawnWorker) {
    let running = false;
    let worker;
    let pending;
    let restart;
    let retryDelay = RETRY_MS;
    let watch;
    let id = 0;
    let watchedAt = 0;
    let slept = false;

    function lost() {
        const parked = slept;
        slept = false;
        if (parked) onLost(true);
        else onLost();
    }

    function finish(error, value) {
        if (!pending) return;
        const request = pending;
        pending = null;
        clearTimeout(request.timer);
        if (error) request.reject(error);
        else request.resolve(value);
    }

    function retry() {
        if (!running || restart) return;
        restart = setTimeout(() => { restart = null; connect(); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
    }

    function retire(current, error, graceful = false) {
        if (worker !== current || current.retiring) return;
        current.retiring = true;
        finish(error);
        if (running) lost();
        if (graceful && current.child.connected) {
            current.force = setTimeout(() => current.child.kill('SIGKILL'), SHUTDOWN_MS);
            current.force.unref();
            try { current.child.disconnect(); }
            catch (failure) { current.child.kill('SIGKILL'); }
        } else current.child.kill('SIGKILL');
    }

    function responsive(current, now) {
        if (now - watchedAt >= SLEEP_MS) slept = true;
        if (now >= current.lastHeard && now - current.lastHeard <= TIMEOUT_MS) return true;
        // After a gap in heartbeats, wait for the old process to release its button before reconnecting.
        current.restartOnExit = current.wasReady;
        retire(current, new Error('M Mode worker stopped responding'), true);
        return false;
    }

    function connect() {
        if (!running || worker) return;
        let child;
        try { child = spawn(); }
        catch (error) { lost(); retry(); return; }
        const current = { child, revision: 0, lastHeard: Date.now(), retiring: false };
        worker = current;
        child.on('message', (message) => {
            if (worker !== current || current.retiring || !running || !message) return;
            // A queued pre-sleep selection can arrive before the watchdog's first tick after wake.
            const now = Date.now();
            if (!responsive(current, now)) return;
            current.lastHeard = now;
            if (message.event) {
                if (Number.isSafeInteger(message.revision)) current.revision = message.revision;
                if (message.event.type === 'availability' && message.event.ready === true) {
                    current.wasReady = true;
                    retryDelay = RETRY_MS;
                }
                onEvent(message.event);
            }
            if (!pending || message.id !== pending.id) return;
            if (message.result === READ_BUSY) finish(null, READ_BUSY);
            else if (message.ok === true) finish(null, true);
            else finish(new Error(typeof message.error === 'string' ? message.error : 'M Mode request failed'));
        });
        child.on('error', (error) => retire(current, error));
        child.on('disconnect', () => retire(current, new Error('M Mode worker disconnected')));
        // Node omits 'close' after a graceful disconnect(). 'exit' frees the slot.
        const ended = () => {
            if (worker !== current) return;
            clearTimeout(current.force);
            worker = null;
            finish(new Error('M Mode worker closed'));
            if (running && !current.retiring) lost();
            if (running && current.restartOnExit) connect();
            else retry();
        };
        child.on('exit', ended);
        child.on('close', ended);
    }

    return {
        start() {
            if (running || worker) return;
            running = true;
            retryDelay = RETRY_MS;
            watchedAt = Date.now();
            watch = setInterval(() => {
                const now = Date.now();
                if (worker && !worker.retiring) responsive(worker, now);
                watchedAt = now;
            }, WATCH_MS);
            watch.unref();
            connect();
        },
        request(mode) {
            if (!running || !worker || worker.retiring || !worker.child.connected || pending ||
                (mode !== 'road' && mode !== 'sport')) return false;
            const current = worker;
            if (!responsive(current, Date.now())) return false;
            return new Promise((resolve, reject) => {
                const requestId = ++id;
                const timer = setTimeout(() => retire(current, new Error('M Mode request timed out')), TIMEOUT_MS);
                pending = { id: requestId, resolve, reject, timer };
                try {
                    current.child.send({ id: requestId, mode, revision: current.revision }, (error) => {
                        if (error && pending && pending.id === requestId) retire(current, error);
                    });
                } catch (error) { retire(current, error); }
            });
        },
        close() {
            running = false;
            clearInterval(watch);
            clearTimeout(restart);
            restart = null;
            if (worker) retire(worker, new Error('M Mode monitoring stopped'), true);
        },
    };
}

module.exports = createMModeTransport;
