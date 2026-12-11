'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { promisify } = require('util');

const lstat = promisify(fs.lstat);
const SOCKET = '/run/iteriodev-overlays/ctl.sock';
const SEATS = ['driver.heat', 'passenger.heat'];
const CHOICES = ['auto', 'on', 'off'];
const TIMEOUT_MS = 2500;
const active = new Set();

// The other tool's button on the screen spot where this service draws each seat. Set to a
// right-hand drive car, that tool draws its two seats on each other's spots.
function seatButtons(reply) {
    const settings = reply && reply.state && reply.state.settings;
    const show = settings && settings.show;
    // Only the two seat choices and the side are used. A status without them is not acted on.
    if (!show || typeof show !== 'object' || !SEATS.every(key => CHOICES.includes(show[key]))) {
        throw new Error('Unexpected reply from IterioDev Overlays');
    }
    const [driver, passenger] = settings.side === 'right' ? [SEATS[1], SEATS[0]] : SEATS;
    return { show, theirs: { [SEATS[0]]: driver, [SEATS[1]]: passenger } };
}

// Switches the other tool's button off on the spot of each seat given, and answers with the buttons
// it switched off as that tool names them. The choice is stored by that tool, applies to that
// button alone and sends nothing to the car.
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
                // That tool may still apply a change it was sent. The failure names the buttons asked for.
                if (error && phase === 'confirm') error = new Error(error.message + '; asked to switch off ' + changed.join(', '));
                if (error) reject(error);
                else resolve({ present: true, changed });
            }
            function receive(line) {
                const { show: choices, theirs } = seatButtons(JSON.parse(line));
                if (phase === 'hello') {
                    // The tool sends an unsolicited snapshot as soon as it accepts the socket.
                    phase = 'read';
                    client.write('{"op":"get"}\n');
                } else if (phase === 'read') {
                    const show = {};
                    changed = [];
                    for (const key of new Set(keys)) {
                        // An auto seat with no current provider can return after wake.
                        // Persist the choice even when Iterio's climate strip is currently disabled.
                        if (choices[theirs[key]] !== 'off' && (!options.isReady || options.isReady(key))) {
                            show[theirs[key]] = 'off';
                            changed.push(theirs[key]);
                        }
                    }
                    if (!changed.length) return finish();
                    phase = 'confirm';
                    client.write(JSON.stringify({ op: 'set', settings: { show } }) + '\n');
                } else if (changed.every(key => choices[key] === 'off')) {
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
