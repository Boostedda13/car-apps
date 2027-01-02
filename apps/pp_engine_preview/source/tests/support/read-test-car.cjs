'use strict';

// Preload for tools/dev/widget-read-test.js. Stands in for the car's schema loader and native
// binding, and prints every request so the test can check what would reach the vehicle.
const Module = require('module');
const path = require('path');
const TOOLS = path.join(__dirname, '../../tools/pp-data-overlays/');
const SCENE = process.env.PP_SCENE || '';
const SIZES = { 0x58dd: '4100', 0x4205: '4100', 0x5816: '0e00', 0x58f3: '1000', 0x4201: '6500', 0x554c: 'fc', 0x4536: 'fd80', 0x4651: '2000', 0x4436: '1400',
    0x5658: '2710', 0x56c1: '2869', 0x5889: '0e00', 0x4650: 'a8', 0x4402: '00c0', 0x4300: '0e60', 0xd9d0: '00100008647700' };
let receive, polls = 0;

function answer({ serviceID: sid, udsData: d, targetAddress: ecu }) {
    const no = code => [0x7f, sid, code];
    if (sid === 1) {
        if (d[0] === 0x0c) return [0x41, 0x0c, 12, 128];
        if (d[0] === 0x0d) return [0x41, 0x0d, SCENE === 'moving' ? 30 : 0];
        return [0x41, 0x70, 3, 0x0e, 0x40, 0x0d, 0x80, 0, 0, 0, 0, 0];
    }
    if (sid === 0x23) {
        const address = d.readUInt32BE(1), size = d.readUInt16BE(5);
        const out = Buffer.alloc(size);
        if (address === 0x600038d6) [-15, 0, -30, 0, 0, 5].forEach((n, i) => out.writeInt16LE(n, 2 * i));
        else if (address === 0xb00060d2) { out[0] = 46; if (size === 44) out[43] = 1; }
        else if (address === 0xb00060c2) { out[0] = 46; out[16] = 46; out[14] = 70; out[59] = 1; }
        else return no(0x31);
        return [0x63].concat(Array.from(out));
    }
    if (d.readUInt16BE(0) === 0xf101) {
        const id = SCENE === 'other software' ? '0000999914320600' : '00005c6414320600';
        return [0x62, 0xf1, 1].concat(new Array(17).fill(0), [8], Array.from(Buffer.from(id, 'hex')).slice(0, 7));
    }
    if (d.length === 2 && d.readUInt16BE(0) === 0x58dd && ++polls > 3) return no(0x21);
    if (SCENE === 'refuses heat' && d.length === 10 && d.readUInt16BE(0) === 0x4436) return no(0x31);
    const out = [0x62];
    for (let i = 0; i < d.length; i += 2) {
        const value = SIZES[d.readUInt16BE(i)];
        if (!value) return no(0x31);
        out.push(d[i], d[i + 1], ...Buffer.from(value, 'hex'));
    }
    return out;
}

function frame(ecu, uds) {
    return { errorCode: 0, udsResponse: Buffer.from([0xf0, 0xf2, 0x71, 1, 15, 11, ecu, 0, uds.length].concat(uds)) };
}

const load = Module._load;
Module._load = function (request) {
    const tool = /^\/var\/opt\/pp-data-diagnostics\/current\/tools\/pp-data-overlays\/([a-z-]+)$/.exec(request);
    if (tool && tool[1] === 'navigation-worker') {
        return { loadDatabase: async () => ({}), generateConfigs: async (db, wanted) => ({ [Object.keys(wanted)[0]]: {} }) };
    }
    if (tool) return load.call(this, TOOLS + tool[1], module, false);
    if (request !== '/usr/lib/someip.node') return load.apply(this, arguments);
    return { buildProxy: async () => ({
        init() {}, shutdown() { console.log('SHUTDOWN'); }, isAvailable: () => true,
        subscribe(listener) {
            receive = listener.onReceive;
            if (SCENE === 'another reader') setTimeout(() => receive(frame(0x12, [0x62, 0x42, 1, 1, 1])), 50);
        },
        callMethod(name, request) {
            console.log('SENT ' + request.targetAddress.toString(16) + ' ' + request.serviceID.toString(16) + ' ' +
                request.udsData.toString('hex'));
            setTimeout(() => receive(frame(request.targetAddress, answer(request))), 5);
            return 0;
        },
    }) };
};
