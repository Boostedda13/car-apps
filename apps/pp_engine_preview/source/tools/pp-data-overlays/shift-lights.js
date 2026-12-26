'use strict';

const { fork } = require('child_process');
const path = require('path');
const { DEFAULTS, parseSettings } = require('../../package/data/shift-settings');
const { openClient, createLayers } = require('./shift-renderer');

const RPM_FRESH_MS = 500;
const RETRY_MS = 5000;
const MAX_RETRY_MS = 30000;
const STEADY_MS = 60000;
const WORKER_TIMEOUT_MS = 10000;
const LAYER_STATES = ['hidden', 'waiting', 'shown', 'suspended', 'stalled', 'error'];

function spawnWorker() {
    const env = Object.assign({}, process.env, { VSOMEIP_APPLICATION_NAME: 'pp-data-shift-' + process.pid });
    return fork(path.join(__dirname, 'shift-worker.js'), [], { env });
}

function createShiftLights(onChange, { createRenderer = openClient, spawn = spawnWorker, clock = Date.now } = {}) {
    let settings = DEFAULTS;
    let client;
    let layers;
    let renderer = 'off';
    let layer = 'hidden';
    let worker;
    let retryAt = 0;
    let retryDelay = RETRY_MS;
    let startedAt = 0;
    let timer;
    let lastStatus;
    let rpm = null;
    let sampleAt = 0;
    let visible = false;
    let lowSince = null;
    let own = false;
    let closed = false;

    function view() {
        return { renderer, layer, own };
    }

    function publish() {
        if (closed) return;
        const status = view();
        const signature = JSON.stringify(status);
        if (signature !== lastStatus) {
            lastStatus = signature;
            onChange(status);
        }
    }

    function draw(now) {
        if (!layers) return;
        const age = now - sampleAt;
        if (!rpm || age < 0 || age >= RPM_FRESH_MS || renderer !== 'connected') {
            visible = false;
            lowSince = null;
            layers.update(0, false, false, false);
            return;
        }
        if (rpm >= settings.start - 1000) visible = true;
        if (visible && rpm < settings.start - 1500) {
            if (lowSince === null) lowSince = now;
            if (now - lowSince >= 3000) visible = false;
        } else lowSince = null;
        const fraction = (rpm - settings.start) / (settings.flash - settings.start);
        const count = Math.max(0, Math.min(8, Math.ceil(8 * fraction)));
        layers.update(count, rpm >= settings.flash, visible, settings.hud);
    }

    function retire() {
        rpm = null;
        draw(clock());
        if (worker && !worker.retiring) {
            worker.retiring = true;
            worker.child.kill('SIGKILL');
        }
    }

    function stop() {
        clearInterval(timer);
        timer = null;
        retire();
        const previous = client;
        client = layers = null;
        if (previous) previous.close();
        renderer = 'off';
        layer = own && settings.on ? 'factory' : 'hidden';
        retryAt = 0;
    }

    function setFactory(active) {
        if (closed || !active || own) return;
        // Once the vehicle identifies its own lights, that capability persists across provider losses.
        own = true;
        stop();
        publish();
    }

    // Each start loads the BMW database. Wait longer while the helper keeps failing.
    function backOff() {
        const now = clock();
        if (now - startedAt >= STEADY_MS) retryDelay = RETRY_MS;
        retryAt = now + retryDelay;
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_MS);
    }

    function startWorker() {
        if (worker || renderer !== 'connected' || !layers.canDraw(settings.hud) || clock() < retryAt) return;
        let child;
        startedAt = clock();
        try { child = spawn(); }
        catch (error) { backOff(); return; }
        const current = { child, retiring: false, heard: clock() };
        worker = current;
        child.on('message', (message) => {
            if (worker !== current || current.retiring || !message) return;
            const now = clock();
            current.heard = now;
            if (message.factory === true) {
                setFactory(true);
            } else if (Object.prototype.hasOwnProperty.call(message, 'rpm')) {
                const age = now - message.at;
                const fresh = Number.isFinite(message.at) && age >= 0 && age < RPM_FRESH_MS;
                rpm = fresh && Number.isFinite(message.rpm) && message.rpm >= 0 && message.rpm < 16383.75
                    ? message.rpm : null;
                sampleAt = fresh ? message.at : 0;
                draw(now);
            }
        });
        const failed = () => {
            if (worker !== current || current.retiring) return;
            backOff();
            retire();
        };
        child.on('disconnect', failed);
        child.on('error', failed);
        child.on('close', () => {
            if (worker !== current) return;
            worker = null;
            rpm = null;
            draw(clock());
            if (!current.retiring) backOff();
        });
    }

    function open() {
        try {
            const current = createRenderer();
            client = current;
            layers = createLayers(current);
            renderer = 'connecting';
            layer = 'waiting';
            current.on('ready', () => {
                if (client !== current) return;
                renderer = 'connected';
                startWorker();
                publish();
            });
            current.on('layer', (ref, state) => {
                if (client !== current || !LAYER_STATES.includes(state)) return;
                if (state === 'error') refuse(ref);
                else if (ref === layers.guide && layer !== 'error') layer = state;
                publish();
            });
            function refuse(ref) {
                if (client !== current || (ref !== layers.guide && ref !== layers.hud)) return;
                layers.setUsable(ref, false);
                if (ref === layers.guide || !layers.canDraw(settings.hud)) layer = 'error';
                if (!layers.canDraw(settings.hud)) retire();
                publish();
            }
            current.on('refused', (operation, ref) => refuse(ref));
            current.on('disconnected', () => {
                if (client !== current) return;
                renderer = 'disconnected';
                layer = 'waiting';
                layers.setUsable(layers.guide, true);
                layers.setUsable(layers.hud, true);
                retire();
                publish();
            });
            current.connect();
        } catch (error) {
            const previous = client;
            client = layers = null;
            if (previous) previous.close();
            retire();
            renderer = 'missing';
            layer = 'hidden';
            retryAt = clock() + RETRY_MS;
        }
    }

    function tick() {
        const now = clock();
        if (!client && now >= retryAt) {
            open();
            publish();
        }
        if (renderer !== 'connected') return;
        if (!layers.canDraw(settings.hud) || (worker && (now < worker.heard || now - worker.heard > WORKER_TIMEOUT_MS))) {
            retire();
        } else startWorker();
        draw(now);
    }

    return {
        configure(value) {
            if (closed) return;
            settings = parseSettings(value);
            if (!settings.on || own) stop();
            else {
                if (!timer) timer = setInterval(tick, 100);
                tick();
            }
            publish();
        },
        setFactory, view,
        close() {
            closed = true;
            stop();
        },
    };
}

module.exports = { createShiftLights };
