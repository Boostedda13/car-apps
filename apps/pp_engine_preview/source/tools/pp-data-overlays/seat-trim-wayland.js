'use strict';

const net = require('net');
const SOCKET = '/run/wayland/wayland-0';

// Wayland v1 wire format, little-endian on the MGU. Winston exposes the
// GENIVI 1.11 ivi_controller_screen.screenshot(filename) request (opcode 3).
function uint(value) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value, 0);
    return bytes;
}

function string(value) {
    const bytes = Buffer.from(value + '\0', 'utf8');
    const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
    bytes.copy(padded);
    return Buffer.concat([uint(bytes.length), padded]);
}

function request(object, opcode, args) {
    const body = Buffer.concat(args);
    return Buffer.concat([uint(object), uint((body.length + 8) * 65536 + opcode), body]);
}

function requestCenterBitmap(filename, stillValid, socketPath = SOCKET) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let pending = Buffer.alloc(0);
        let output = 0;
        let controller = 0;
        let screen = 0;
        let centerSizeOK = false;
        let done = false;
        const timeout = setTimeout(() => finish(new Error('Seat display did not respond')), 2000);
        function finish(error) {
            if (done) return;
            done = true;
            clearTimeout(timeout);
            socket.destroy();
            if (error) reject(error);
            else resolve();
        }
        function sync(callback) { socket.write(request(1, 0, [uint(callback)])); }
        function bind(global, name, id) {
            socket.write(request(2, 0, [uint(global), string(name), uint(1), uint(id)]));
        }
        function event(object, opcode, data) {
            if (!stillValid()) throw new Error('Seat display changed');
            if ((object === 1 && opcode === 0) || (object === 5 && opcode === 3)) {
                throw new Error('Seat display rejected the capture');
            }
            if (object === 2 && opcode === 0) {
                const length = data.readUInt32LE(4);
                if (!length || length > 256 || data.length !== 12 + Math.ceil(length / 4) * 4 ||
                    data[8 + length - 1] !== 0) throw new Error('Invalid display registry event');
                const name = data.toString('utf8', 8, 8 + length - 1);
                const global = data.readUInt32LE(0);
                if (name === 'wl_output' && !output) output = global;
                if (name === 'ivi_controller') controller = global;
            } else if (object === 3 && opcode === 0) {
                if (!output || !controller) throw new Error('Center display capture unavailable');
                bind(output, 'wl_output', 4);
                bind(controller, 'ivi_controller', 5);
                sync(6);
            } else if (object === 4 && opcode === 1 && (data.readUInt32LE(0) & 1)) {
                // mgu-render selects the first advertised output for the center screen.
                centerSizeOK = data.readInt32LE(4) === 2880 && data.readInt32LE(8) === 960;
            } else if (object === 5 && opcode === 0 && data.readUInt32LE(0) === 4) {
                // GENIVI identifies this screen by our bound wl_output resource ID.
                screen = data.readUInt32LE(4);
            } else if (object === 6 && opcode === 0) {
                if (!screen || !centerSizeOK) throw new Error('Unsupported center display');
                socket.write(request(screen, 3, [string(filename)]));
                // Wait for dispatch before closing. Winston writes the BMP on its next repaint.
                sync(7);
            } else if (object === 7 && opcode === 0) {
                finish();
            }
        }
        socket.on('connect', () => {
            if (!stillValid()) { finish(new Error('Seat display changed')); return; }
            socket.write(request(1, 1, [uint(2)])); // wl_display.get_registry
            sync(3);
        });
        socket.on('data', chunk => {
            try {
                pending = Buffer.concat([pending, chunk]);
                let offset = 0;
                while (!done && pending.length - offset >= 8) {
                    const size = pending.readUInt16LE(offset + 6);
                    if (size < 8 || size % 4) throw new Error('Invalid display message size');
                    if (pending.length - offset < size) break;
                    event(pending.readUInt32LE(offset), pending.readUInt16LE(offset + 4),
                        pending.slice(offset + 8, offset + size));
                    offset += size;
                }
                pending = pending.slice(offset);
            } catch (error) { finish(error); }
        });
        socket.on('error', finish);
        socket.on('close', () => finish(new Error('Seat display disconnected')));
    });
}

module.exports = { requestCenterBitmap };
