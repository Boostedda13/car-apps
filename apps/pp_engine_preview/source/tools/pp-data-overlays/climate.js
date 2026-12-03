'use strict';

const { fork } = require('child_process');
const path = require('path');

const KEYS = ['driver.heat', 'passenger.heat', 'driver.wheel'];
const empty = () => ({ 'driver.heat': null, 'passenger.heat': null, 'driver.wheel': null });

function createClimate(onChange, spawn = () => fork(path.join(__dirname, 'climate-worker.js'))) {
    let current = empty();
    let announced = false;
    let live = false;
    let child;
    let retiring = false;
    let restart;
    let watch;
    let pending;
    let lastHeard = 0;
    let sequence = 0;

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
        publish(empty());
    }

    function connect() {
        if (!live || child) return;
        const worker = spawn();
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
            if (live) restart = setTimeout(() => { restart = null; connect(); }, 5000);
        });
        worker.on('message', (message) => {
            if (!live || child !== worker || retiring || !message || typeof message !== 'object') return;
            lastHeard = Date.now();
            if (pending && message.done === pending.id) finish();
            if (!message.snapshot) return;
            const next = empty();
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
            if (live || child) return;
            live = true;
            watch = setInterval(() => {
                if (!retiring && child && Date.now() - lastHeard > 6500) reset();
            }, 1500);
            connect();
        },
        close() {
            live = false;
            clearInterval(watch);
            clearTimeout(restart);
            reset();
        },
        state() { return current; },
        tap(key) {
            if (!live || !KEYS.includes(key) || !current[key] || pending || !child || retiring || !child.connected) return false;
            const id = ++sequence;
            pending = { id, timer: setTimeout(reset, 7000) };
            try {
                child.send({ key, id }, (error) => {
                    if (error && pending && pending.id === id) reset();
                });
            } catch (error) { reset(); return false; }
            return true;
        },
    };
}

module.exports = createClimate;
