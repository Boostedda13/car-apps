'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { promisify } = require('util');

const lstat = promisify(fs.lstat);
const SOCKET = '/run/iteriodev-overlays/ctl.sock';
const SEATS = ['driver.heat', 'passenger.heat'];
const TIMEOUT_MS = 2500;
const active = new Set();

function seatStatus(reply) {
    const state = reply && reply.state;
    const settings = state && state.settings;
    const seats = state && state.car && state.car.seats;
    if (!settings || typeof settings.seats !== 'boolean' || !settings.show || !seats ||
        !Array.isArray(state.slots) || state.slots.length !== 4 || !SEATS.every(key => {
            const seat = seats[key.split('.')[0]];
            return seat && typeof seat.heat === 'boolean' && ['auto', 'on', 'off'].includes(settings.show[key]);
        })) {
        throw new Error('Unexpected reply from IterioDev Overlays');
    }
    return { settings, seats };
}

// Called once from explicit seat setup. Iterio's "hide" operation affects its whole strip.
// Its per-seat preference update is persistent and shares no vehicle-command endpoint.
async function hideIterioSeatButtons(keys, options = {}) {
    if (!Array.isArray(keys) || !keys.length || keys.some(key => !SEATS.includes(key))) {
        throw new Error('Seat setup requires supported heated-seat buttons');
    }
    const socketPath = options.socketPath || SOCKET;
    if (active.has(socketPath)) throw new Error('IterioDev seat setup is already in progress');
    active.add(socketPath);
    try {
        const owner = process.geteuid();
        try {
            const dir = await lstat(path.dirname(socketPath));
            if (!dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o022)) {
                throw new Error('Unexpected IterioDev control directory');
            }
            const socket = await lstat(socketPath);
            if (!socket.isSocket() || socket.uid !== owner) throw new Error('Unexpected IterioDev control socket');
        } catch (error) {
            if (error.code === 'ENOENT') return { present: false, changed: [] };
            throw error;
        }
        return await new Promise((resolve, reject) => {
            const client = net.createConnection(socketPath);
            let buffer = '', phase = 'hello', changed = [], finished = false;
            const timer = setTimeout(() => finish(new Error('IterioDev Overlays did not confirm seat setup')), options.timeoutMs || TIMEOUT_MS);
            function finish(error) {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                client.destroy();
                if (error) reject(error);
                else resolve({ present: true, changed });
            }
            function receive(line) {
                const { settings, seats } = seatStatus(JSON.parse(line));
                if (phase === 'hello') {
                    // The tool sends an unsolicited snapshot as soon as it accepts the socket.
                    phase = 'read';
                    client.write('{"op":"get"}\n');
                } else if (phase === 'read') {
                    const show = {};
                    for (const key of new Set(keys)) {
                        const choice = settings.show[key];
                        const have = seats[key.split('.')[0]].heat;
                        if (settings.seats && (choice === 'on' || (choice === 'auto' && have)) &&
                            (!options.isReady || options.isReady(key))) {
                            show[key] = 'off';
                        }
                    }
                    changed = Object.keys(show);
                    if (!changed.length) return finish();
                    phase = 'confirm';
                    client.write(JSON.stringify({ op: 'set', settings: { show } }) + '\n');
                } else if (changed.every(key => settings.show[key] === 'off')) {
                    finish();
                }
            }
            client.setEncoding('utf8');
            client.on('data', chunk => {
                if (finished) return;
                buffer += chunk;
                if (buffer.length > 65536) return finish(new Error('Unexpected IterioDev status size'));
                try {
                    let end;
                    while (!finished && (end = buffer.indexOf('\n')) >= 0) {
                        const line = buffer.slice(0, end);
                        buffer = buffer.slice(end + 1);
                        receive(line);
                    }
                } catch (error) { finish(error); }
            });
            client.on('error', error => finish(error));
            client.on('close', () => finish(new Error('IterioDev Overlays disconnected before confirming seat setup')));
        });
    } finally { active.delete(socketPath); }
}

module.exports = { hideIterioSeatButtons };
