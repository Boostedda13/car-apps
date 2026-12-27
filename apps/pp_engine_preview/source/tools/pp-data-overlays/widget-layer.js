'use strict';

// PP Widgets owns the selectable cluster widgets, independent of center-screen focus.
// cluster-render shares 16 MB of pixel memory between all its clients and counts a full
// widget as 2.9 MB. Each widget keeps a tiny empty layer, which lists it in the cluster's
// menu. Only the visible widget also has a full layer.
const { Canvas } = require('../../package/renderer/kit/canvas');
const { WIDGET_VIEWS } = require('../../package/data/widget-views');
// The picture spans BMW's angled panel, so it starts left of the panel's straight middle.
const W = 820, H = 440;
const ENTRY = { klass: 'content', prewarm: 1, remember: 1, x: 820, y: 220, w: 2, h: 2, fps: 1 };
const PICTURE = { klass: 'content', x: 740, y: 220, w: W, h: H, fps: 30 };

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
    let chosen = WIDGET_VIEWS;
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
    /** Take the visible widget's picture down and free its memory. */
    function hide() {
        if (ref) client.drop(ref);
        ref = null;
        shown = false;
        releaseFrames();
    }
    /** Match the menu entries to the driver's choice and what the renderer registered. */
    function list() {
        const available = String(client.targets).split(',');
        for (const target of WIDGET_VIEWS) {
            const wanted = chosen.includes(target) && available.includes(target + ':2240x896');
            if (wanted === refs.has(target)) continue;
            if (wanted) {
                const layer = client.image(Object.assign({ target }, ENTRY));
                if (!layer) throw new Error('Widget layer refused');
                refs.set(target, layer);
                continue;
            }
            if (shown === target) { hide(); visibility(false); }
            client.drop(refs.get(target));
            refs.delete(target);
        }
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
                if (c.backend !== 'id8' || !String(c.targets).split(',').some(entry => WIDGET_VIEWS.includes(entry.replace(':2240x896', '')))) {
                    return fail(new Error('PP DATA widget unavailable until renderer loads companion configuration'));
                }
                failed = false;
                list();
            } catch (e) { fail(e); }
        });
        c.on('target', (name, state) => {
            if (client !== c || !refs.has(name)) return;
            if (state !== 'shown' && shown !== name) return;
            if (state === 'shown' && shown === name) return;
            try {
                hide();
                if (state === 'shown') {
                    ref = c.image(Object.assign({ target: name }, PICTURE));
                    if (!ref) throw new Error('Widget layer refused');
                    shown = name;
                }
            } catch (e) { return fail(e); }
            visibility(!!shown, shown);
        });
        c.on('disconnected', () => {
            if (client !== c) return;
            try { if (ref) c.drop(ref); for (const layer of refs.values()) c.drop(layer); reset(); } catch (e) { fail(e); }
        });
        c.on('quarantine', () => { if (client === c && shown) { hide(); visibility(false); } });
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
            due = clock() + 40;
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
                    picture.data.copy(pixels, ((28 + y) * W + 188) * 4, y * 1536, (y + 1) * 1536);
                }
            } else pixels = draw(data, canvas);
            if (!send(client, ref, previous, pixels)) throw new Error('Widget pixels rejected');
            previous = pixels;
            signature = key;
        } catch (e) { fail(e); }
    }
    return { update, close, choose(names) {
        chosen = names;
        if (!client || client.backend !== 'id8') return;
        try { list(); } catch (error) { fail(error); }
    }, offer() {
        if (client) return;
        try { start(); } catch (error) { fail(error); }
    } };
}

module.exports = { createWidget };
