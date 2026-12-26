'use strict';

const { fork } = require('child_process');
const path = require('path');

const KEYS = ['driver.heat', 'passenger.heat', 'driver.wheel'];
const HEARTBEAT_TIMEOUT_MS = 6500;
const RETRY_MS = 5000;
const MAX_RETRY_MS = 30000;
const STEADY_MS = 60000;
const empty = () => ({ 'driver.heat': null, 'passenger.heat': null, 'driver.wheel': null });

function spawnWorker(masterZones) {
    const env = Object.assign({}, process.env, { VSOMEIP_APPLICATION_NAME: 'pp-data-climate-' + process.pid });
    return fork(path.join(__dirname, 'climate-worker.js'), masterZones.map(String), { env });
}

function createClimate(onChange, spawn = spawnWorker) {
    let current = empty();
    let revisions = {};
    let announced = false;
    let live = false;
    let child;
    let retiring = false;
    let restart;
    let watch;
    let pending;
    let lastHeard = 0;
    let retryDelay = RETRY_MS;
    let startedAt = 0;
    let sequence = 0;
    const masterZones = new Set();

    function publish(next) {
        if (announced && JSON.stringify(current) === JSON.stringify(next)) return;
        announced = true;
        current = next;
        onChange(current);
    }

    function finish() {
        if (!pending) return;
        clearTimeout(pending.timer);
        pending = null;
    }

    function reset() {
        if (child && !retiring) {
            retiring = true;
            child.kill('SIGKILL');
        }
        finish();
        revisions = {};
        publish(empty());
    }

    function checkWorker(now = Date.now()) {
        if (!child || retiring) return false;
        if (now >= lastHeard && now - lastHeard <= HEARTBEAT_TIMEOUT_MS) return true;
        // After a wake, queued IPC or a touch can run before the watchdog timer.
        reset();
        return false;
    }

    function retry() {
        if (!live || restart) return;
        // A helper that keeps failing would otherwise load the BMW database again every few seconds.
        if (Date.now() - startedAt >= STEADY_MS) retryDelay = RETRY_MS;
        restart = setTimeout(() => { restart = null; connect(); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
    }

    function connect() {
        if (!live || child) return;
        let worker;
        startedAt = Date.now();
        try { worker = spawn(Array.from(masterZones)); }
        catch (error) { publish(empty()); retry(); return; }
        child = worker;
        retiring = false;
        lastHeard = Date.now();
        worker.on('error', () => {
            if (child === worker) reset();
        });
        worker.on('disconnect', () => {
            if (child === worker) reset();
        });
        worker.on('close', () => {
            if (child !== worker) return;
            child = null;
            reset();
            retry();
        });
        worker.on('message', (message) => {
            if (!live || child !== worker || !message || typeof message !== 'object') return;
            const now = Date.now();
            if (!checkWorker(now)) return;
            lastHeard = now;
            if (pending && message.done === pending.id) finish();
            if (!message.snapshot) return;
            if (Array.isArray(message.masterZones)) {
                for (const zone of message.masterZones) if (zone === 1 || zone === 2) masterZones.add(zone);
            }
            const next = empty();
            revisions = message.revisions || {};
            for (const key of KEYS) {
                const control = message.snapshot[key];
                if (control && Number.isInteger(control.level) && Number.isInteger(control.max) &&
                    control.max > 0 && control.max <= 4 && control.level >= 0 && control.level <= control.max) {
                    next[key] = { level: control.level, max: control.max };
                }
            }
            publish(next);
        });
    }

    return {
        start() {
            if (live) return;
            live = true;
            watch = setInterval(checkWorker, 1500);
            connect();
        },
        close() {
            live = false;
            clearInterval(watch);
            clearTimeout(restart);
            restart = null;
            reset();
        },
        state() { return current; },
        revision(key) { return revisions[key]; },
        // True while this control's heat request is with the car.
        pending(key) { return !!pending && pending.key === key; },
        tap(key) {
            const at = Date.now();
            if (!live || !KEYS.includes(key) || !current[key] || !checkWorker(at) || pending || !child.connected ||
                !Number.isSafeInteger(revisions[key])) return false;
            const id = ++sequence;
            pending = { id, key, timer: setTimeout(reset, 7000) };
            const request = { key, id, expected: current[key], at, revision: revisions[key] };
            try {
                child.send(request, (error) => {
                    if (error && pending && pending.id === id) reset();
                });
            } catch (error) { reset(); return false; }
            return true;
        },
    };
}

module.exports = createClimate;
