'use strict';

const net = require('net');

const SOCKET = '/run/pp-data-overlays/ctl.sock';
const OP = '{"op":"recover-display-settings"}\n';
const TIMEOUT_MS = 4000;
const MAX_BYTES = 64 * 1024;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60000;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

class SettingsRecoveryClient {
    constructor(needed, restore, connect = () => net.createConnection(SOCKET)) {
        this.needed = needed;
        this.restore = restore;
        this.connect = connect;
        this.delay = FIRST_RETRY_MS;
        this.retryAt = 0;
        this.active = false;
        this.done = false;
    }

    resume() {
        if (this.done) return;
        this.active = true;
        if (this.socket || this.timer) return;
        const remaining = this.retryAt - Date.now();
        if (remaining > 0) {
            this.timer = setTimeout(() => {
                this.timer = null;
                this.retryAt = 0;
                this.resume();
            }, Math.min(remaining, MAX_RETRY_MS));
            this.timer.unref();
            return;
        }
        // A present but unreadable local file, or a draft being edited, waits
        // for another local check. Only confirmed absence authorizes a query.
        let needed;
        try { needed = this.needed(); }
        catch (error) { this.retry(); return; }
        if (needed === false) { this.close(); return; }
        if (needed !== true) { this.retry(); return; }
        let socket;
        try { socket = this.connect(); }
        catch (error) { this.retry(); return; }
        this.socket = socket;
        const failed = () => { if (this.socket === socket) this.retry(); };
        this.timer = setTimeout(failed, TIMEOUT_MS);
        this.timer.unref();
        socket.setEncoding('utf8');
        socket.on('error', failed);
        socket.on('close', failed);
        socket.on('end', failed);
        let bytes = 0;
        let fragment = '';
        let requested = false;
        socket.on('data', (chunk) => {
            if (this.socket !== socket) return;
            bytes += Buffer.byteLength(chunk);
            if (bytes > MAX_BYTES) { failed(); return; }
            fragment += chunk;
            let end;
            while (this.socket === socket && (end = fragment.indexOf('\n')) >= 0) {
                try {
                    const message = JSON.parse(fragment.slice(0, end));
                    fragment = fragment.slice(end + 1);
                    // An authorized connection receives a state greeting and may
                    // receive state broadcasts while its read-only request is outstanding.
                    if (object(message) && object(message.state)) {
                        if (!requested) {
                            requested = true;
                            socket.write(OP);
                        }
                        continue;
                    }
                    const reply = message && message.settingsRecovery;
                    if (!requested || !object(reply) || !((reply.status === 'none' && reply.settings === undefined) ||
                        (reply.status === 'found' && object(reply.settings)))) { failed(); return; }
                    const settings = reply.status === 'found' ? reply.settings : null;
                    const neededNow = this.needed();
                    if (neededNow !== false && (neededNow !== true || !this.restore(settings))) { failed(); return; }
                    this.close();
                } catch (error) { failed(); return; }
            }
        });
    }

    disconnect() {
        clearTimeout(this.timer);
        this.timer = null;
        const socket = this.socket;
        this.socket = null;
        if (socket) socket.destroy();
    }

    retry() {
        this.disconnect();
        this.retryAt = Date.now() + this.delay;
        this.delay = Math.min(this.delay * 2, MAX_RETRY_MS);
        if (this.active) this.resume();
    }

    pause() {
        this.active = false;
        this.disconnect();
    }

    close() {
        this.done = true;
        this.pause();
    }
}

module.exports = SettingsRecoveryClient;
