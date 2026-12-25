'use strict';

// The companion registers the selectable widget. The foreground app alone
// owns its pixels, using the existing Engine samples and no additional reads.
const TARGET = 'ppdata';
const W = 600, H = 440;
const AREA = { target: TARGET, klass: 'content', prewarm: 1, remember: 0,
    x: 820, y: 220, w: W, h: H, fps: 4 };

function connect() {
    const { ClusterRender } = require('/var/opt/cluster-render/current/cluster_render_client.js');
    return new ClusterRender('pp_engine_preview');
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

function createWidget(open = connect, draw = data => require('./performance-widget').drawWidget(data),
    clock = () => process.uptime() * 1000) {
    let client, ref, shown, previous, signature, due = 0, failed = false;
    function reset() {
        ref = null;
        shown = false;
        previous = signature = null;
        due = 0;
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
            if (client !== c || ref) return;
            try {
                if (c.backend !== 'id8' || !String(c.targets).split(',').includes(TARGET + ':2240x896')) {
                    return fail(new Error('PP DATA widget unavailable until renderer loads companion configuration'));
                }
                ref = c.image(Object.assign({}, AREA));
                if (!ref) throw new Error('Widget layer refused');
            } catch (e) { fail(e); }
        });
        c.on('target', (name, state) => {
            if (client !== c || name !== TARGET || !ref) return;
            const visible = state === 'shown';
            if (shown && !visible && previous) {
                // Never replay the previous visit's measurements on selection.
                try { c.pixels(ref, null, Buffer.alloc(W * H * 4)); }
                catch (e) { return fail(e); }
                previous = signature = null;
                due = 0;
            }
            shown = visible;
        });
        c.on('disconnected', () => {
            if (client !== c) return;
            try { if (ref) c.drop(ref); reset(); } catch (e) { fail(e); }
        });
        c.on('refused', (op, layer, reason) => {
            if (client === c) fail(new Error(op + ': ' + reason));
        });
        c.connect();
    }
    function update(data) {
        if (!data) { close(); failed = false; return; }
        if (failed) return;
        try {
            if (!client) start();
            if (!shown || !ref || clock() < due) return;
            due = clock() + 250;
            const key = JSON.stringify(data);
            if (signature === key) return;
            const pixels = draw(data);
            if (!send(client, ref, previous, pixels)) throw new Error('Widget pixels rejected');
            previous = pixels;
            signature = key;
        } catch (e) { fail(e); }
    }
    return { update, close };
}

module.exports = { createWidget };
