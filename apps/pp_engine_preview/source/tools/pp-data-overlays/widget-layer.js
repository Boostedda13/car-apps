'use strict';

// PP Widgets owns one selectable layer, independent of center-screen focus.
const { Canvas } = require('../../package/renderer/kit/canvas');
const TARGET = 'ppdata';
const W = 600, H = 440;
const AREA = { target: TARGET, klass: 'content', prewarm: 1, remember: 1,
    x: 820, y: 220, w: W, h: H, fps: 8 };

function connect() {
    const { ClusterRender } = require('/var/opt/cluster-render/current/cluster_render_client.js');
    return new ClusterRender('pp-data-widgets');
}

// Coalesce changes into horizontal bands. The client keeps one backing
// image and merges pending changes if the socket is busy.
function send(client, ref, prev, next) {
    if (!prev) return client.pixels(ref, null, next);
    const rects = [], parts = [];
    for (let y = 0; y < H; y += 20) {
        const start = y * W * 4;
        const end = start + W * 80;
        const part = next.slice(start, end);
        if (prev.slice(start, end).equals(part)) continue;
        rects.push({ x: 0, y, w: W, h: 20 });
        parts.push(part);
    }
    return !parts.length || client.pixels(ref, rects, Buffer.concat(parts));
}

function createWidget(open = connect, draw = (data, canvas) => require('../../package/renderer/performance-widget').drawWidget(data, canvas),
    clock = () => process.uptime() * 1000, visibility = () => {}) {
    let client, ref, shown, previous, signature, due = 0, failed = false;
    const refs = new Map();
    const buffers = [];
    let slot = 0;
    function releaseFrames() {
        buffers.length = 0;
        previous = signature = null;
        due = 0;
    }
    function reset() {
        refs.clear();
        ref = null;
        if (shown) visibility(false);
        shown = false;
        releaseFrames();
    }
    function close() {
        const current = client;
        client = null;
        reset();
        if (current) current.close();
    }
    function fail(error) {
        if (!failed) console.warn('PP DATA cluster:', error.message);
        failed = true;
        close();
    }
    function start() {
        const c = client = open();
        c.on('ready', () => {
            if (client !== c || refs.size) return;
            try {
                if (c.backend !== 'id8' || !String(c.targets).split(',').includes(TARGET + ':2240x896')) {
                    return fail(new Error('PP DATA widget unavailable until renderer loads companion configuration'));
                }
                failed = false;
                for (const target of [TARGET, 'ppfuel']) {
                    if (!String(c.targets).split(',').includes(target + ':2240x896')) continue;
                    const layer = c.image(Object.assign({}, AREA, {target}));
                    if (!layer) throw new Error('Widget layer refused');
                    refs.set(target, layer);
                }
            } catch (e) { fail(e); }
        });
        c.on('target', (name, state) => {
            if (client !== c || !refs.has(name)) return;
            if (state !== 'shown' && shown !== name) return;
            if (state === 'shown' && shown === name) return;
            if (shown && previous) {
                try { c.pixels(ref, null, Buffer.alloc(W * H * 4)); }
                catch (e) { return fail(e); }
            }
            releaseFrames();
            shown = state === 'shown' ? name : false;
            ref = refs.get(shown);
            visibility(!!shown, shown);
        });
        c.on('disconnected', () => {
            if (client !== c) return;
            try { for (const layer of refs.values()) c.drop(layer); reset(); } catch (e) { fail(e); }
        });
        c.on('quarantine', () => { if (client === c && shown) { shown = false; releaseFrames(); visibility(false); } });
        c.on('refused', (op, layer, reason) => {
            if (client === c) fail(new Error(op + ': ' + reason));
        });
        c.connect();
    }
    function update(data, picture) {
        if (!data) { close(); failed = false; return; }
        if (failed) return;
        try {
            if (!client) start();
            if (!shown || !ref || (!picture && typeof signature !== 'number' && clock() < due)) return;
            due = clock() + 125;
            const key = picture ? picture.imageId : require('../../package/renderer/performance-widget').widgetSignature(data);
            if (signature === key) return;
            // ClusterRender.pixels synchronously copies into its own backing store.
            // Alternate canvases so the previous frame remains intact for dirty bands.
            slot ^= 1;
            const canvas = buffers[slot] || (buffers[slot] = new Canvas(W, H));
            let pixels;
            if (picture) {
                canvas.d.fill(0);
                pixels = Buffer.from(canvas.d.buffer);
                for (let y = 0; y < 384; y++) {
                    picture.data.copy(pixels, ((28 + y) * W + 108) * 4, y * 1536, (y + 1) * 1536);
                }
            } else pixels = draw(data, canvas);
            if (!send(client, ref, previous, pixels)) throw new Error('Widget pixels rejected');
            previous = pixels;
            signature = key;
        } catch (e) { fail(e); }
    }
    return { update, close, offer() {
        if (client) return;
        try { start(); } catch (error) { fail(error); }
    } };
}

module.exports = { createWidget };
