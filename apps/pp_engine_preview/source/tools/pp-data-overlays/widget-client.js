'use strict';

const { WIDGET_VIEWS } = require('../../package/data/widget-views');
const net = require('net');

const SOCKET = '/run/pp-data-widgets/ctl.sock';
const FRAME_LIMIT = 4096;
const PULSE_MS = 750;
const LEASE_MS = 3000;
const FOREGROUND_MS = 5000;
const RETRY_MS = 500;
const MAX_RETRY_MS = 5000;

function startWidget({ onEnabled = () => {}, socketPath = SOCKET, clock = Date.now, pulseMs = PULSE_MS,
    leaseMs = LEASE_MS, retryMs = RETRY_MS } = {}) {
    let closed = false;
    let session;
    let interval;
    let retry;
    let delay = retryMs;
    let foreground;
    let serial = 0;
    let enabled = false;
    let selected = null;

    function state(value, target, force = false) {
        selected = value ? target : null;
        if (enabled === value && !force) return;
        enabled = value;
        onEnabled(value);
    }

    function reconnect() {
        if (closed || retry) return;
        retry = setTimeout(() => { retry = null; connect(); }, delay);
        delay = Math.min(delay * 2, MAX_RETRY_MS);
    }

    function write(link, message) {
        const line = JSON.stringify(message) + '\n';
        if (Buffer.byteLength(line) > FRAME_LIMIT) return false;
        link.socket.write(line, (error) => { if (error) link.socket.destroy(); });
        return true;
    }

    function sync() {
        const link = session;
        if (!link || !link.connected || link.socket.destroyed || link.socket.bufferSize) return;
        const now = clock();
        if (foreground && (now < foreground.seen || now - foreground.seen >= FOREGROUND_MS)) foreground = null;
        write(link, { op: 'sync', foreground: foreground && foreground.message || null });
    }

    function connect() {
        if (closed || session || retry) return;
        const socket = net.createConnection(socketPath);
        const link = session = { socket, heard: clock(), fragment: '' };
        socket.setEncoding('utf8');
        socket.on('connect', () => { link.connected = true; sync(); });
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
            if (session !== link) return;
            session = null;
            state(false, null, link.ready);
            reconnect();
        });
        socket.on('data', (chunk) => {
            if (session !== link) return;
            link.fragment += chunk;
            if (Buffer.byteLength(link.fragment) > FRAME_LIMIT * 2) return socket.destroy();
            let end;
            while (session === link && (end = link.fragment.indexOf('\n')) !== -1) {
                let message;
                try { message = JSON.parse(link.fragment.slice(0, end)); }
                catch (error) { return socket.destroy(); }
                link.fragment = link.fragment.slice(end + 1);
                if (!message || typeof message.enabled !== 'boolean' ||
                    (message.target !== null && !WIDGET_VIEWS.includes(message.target))) return socket.destroy();
                const first = !link.ready;
                link.heard = clock();
                link.ready = true;
                delay = retryMs;
                if (link.command && message.ack === link.command.id) link.command = null;
                state(message.enabled, message.target, first);
            }
        });
    }

    function offer() {
        if (closed) return;
        connect();
        if (interval) return;
        interval = setInterval(() => {
            const now = clock();
            const link = session;
            if (link && (now < link.heard || now - link.heard >= leaseMs ||
                (link.command && now - link.command.at >= leaseMs))) link.socket.destroy();
            else sync();
        }, pulseMs);
    }

    return {
        offer,
        receive(owner, message) {
            const now = clock();
            if (closed || !message || !Number.isFinite(message.at) || message.at > now || now - message.at >= FOREGROUND_MS) return;
            const data = message.data && typeof message.data === 'object' ? message.data : null;
            const relayed = { id: ++serial, at: message.at, data, artwork: message.artwork };
            if (Buffer.byteLength(JSON.stringify(relayed)) > FRAME_LIMIT - 60) return;
            foreground = { owner, message: relayed, seen: now };
            offer();
            sync();
        },
        leave(owner) {
            if (!foreground || foreground.owner !== owner) return;
            foreground = null;
            sync();
        },
        target() { return selected; },
        toggle() {
            const link = session;
            if (!link || !link.ready || link.command || link.socket.destroyed) return false;
            const id = ++serial;
            link.command = { id, at: clock() };
            return write(link, { op: 'toggle', id, was: enabled });
        },
        close() {
            if (closed) return;
            closed = true;
            clearInterval(interval);
            clearTimeout(retry);
            const link = session;
            session = foreground = null;
            if (link) link.socket.destroy();
            state(false, null);
        },
    };
}

module.exports = { startWidget };
