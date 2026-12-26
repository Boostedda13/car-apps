'use strict';

// DME8FF_R measurements. Keep the read list identical on both sides of the socket.
const IGNITION = [0x4a49, 0x4a4a, 0x4a4c, 0x4a4d, 0x4a4e, 0x4a4f];
// MHD's logger definitions place the CAN ethanol sensor (percent, one byte) here on
// every listed 5C64 version 14 program. Other software keeps the BMW reading.
const DME_SOFTWARE = 0xf101;
const MHD_ETHANOL = Object.freeze({ ecu: 0x12, service: 0x23, id: 0x60d2, interval: 5000, optional: true });
const MHD_ETHANOL_READ = Object.freeze([0x24, 0xb0, 0, 0x60, 0xd2, 0, 1]);
const request = (id, interval) => ({ ecu: 0x12, service: id > 255 ? 0x22 : 1, id, interval, optional: true });
const REQUESTS = [
    request(0x4205, 250), request(0x4201, 15000), request(15, 5000), request(0x46, 10000),
    request(0x550d, 30000), request(0x554c, 750),
    ...IGNITION.map(id => request(id, 500)), request(0x52, 30000), MHD_ETHANOL,
];

function splitAngles(frame) {
    return splitWords(frame, IGNITION);
}

function splitWords(frame, ids) {
    if (!frame || frame.length !== 1 + 4 * ids.length || frame[0] !== 0x62) return null;
    const parts = [];
    for (let i = 0; i < ids.length; i++) {
        const pos = 1 + 4 * i;
        if (frame[pos] * 256 + frame[pos + 1] !== ids[i]) return null;
        parts.push(Buffer.from([0x62, frame[pos], frame[pos + 1], frame[pos + 2], frame[pos + 3]]));
    }
    return parts;
}

/** True or false once the software list is complete, undefined when it cannot tell. */
function hasMhdEthanol(frame) {
    if (!frame || frame.length < 28 || frame[0] !== 0x62 || frame[1] !== 0xf1 || frame[2] !== 1) return undefined;
    for (let at = 20; at + 8 <= frame.length; at += 8) {
        if (frame[at] === 8 && !frame[at + 1] && !frame[at + 2] && frame[at + 3] === 0x5c &&
            frame[at + 4] === 0x64 && frame[at + 5] === 0x14) return true;
    }
    return (frame.length - 20) % 8 ? undefined : false;
}

function alcoholPercent(reply) {
    // Zero also means no sensor, so it leaves the BMW reading in place.
    const sensor = reply(0x23, MHD_ETHANOL.id, 20000);
    if (sensor && sensor.length === 2 && sensor[0] === 0x63 && sensor[1] > 0 && sensor[1] <= 100) return sensor[1];
    const frame = reply(0x22, 0x550d, 90000);
    if (frame && frame.length === 4 && frame[0] === 0x62 && frame[1] === 0x55 && frame[2] === 0x0d)
        return frame[3] * 100 / 255;
    const fallback = reply(1, 0x52, 90000);
    return fallback && fallback.length === 3 && fallback[0] === 0x41 && fallback[1] === 0x52 ?
        fallback[2] * 100 / 255 : null;
}

function decodeCluster(reply, outside, intakeFallback) {
    function read(id, size, age) {
        const obd = id <= 255;
        const bytes = reply(obd ? 1 : 0x22, id, age);
        const offset = obd ? 2 : 3;
        if (!bytes || bytes.length !== offset + size || bytes[0] !== (obd ? 0x41 : 0x62) ||
            bytes[offset - 1] !== (id & 255) || (!obd && bytes[1] !== (id >> 8))) return NaN;
        return size === 1 ? bytes[offset] : bytes[offset] * 256 + bytes[offset + 1];
    }
    const charge = read(0x4205, 2, 2200) * 0.078125;
    const air = read(0x4201, 2, 45000) * 0.0390625;
    const preBoost = charge > 0 && charge < 5119.9 && air >= 300 && air <= 1200 ? (charge - air) / 1000 : null;
    const temp = read(15, 1, 12000);
    const intake = temp < 255 ? temp - 40 : intakeFallback;
    const ambient = Number.isFinite(outside) ? outside : read(0x46, 1, 30000) - 40;
    const heat = Number.isFinite(intake) && Number.isFinite(ambient) && ambient < 215 ? intake - ambient : null;
    const pull = read(0x554c, 1, 7500);
    const angles = IGNITION.map(id => {
        const n = read(id, 2, 9000);
        const angle = (n >= 32768 ? n - 65536 : n) / 10;
        return Math.abs(angle) <= 180 ? angle : null;
    });
    return { preBoost, intake, heat, angles, ethanol: alcoholPercent(reply),
        retard: Number.isFinite(pull) ? (pull >= 128 ? pull - 256 : pull) * 0.375 : null };
}


const FUEL_WORDS = [0x5658, 0x56c1, 0x5889, 0x5816, 0x58f3];
const FUEL_REQUESTS = FUEL_WORDS.concat(0x550d, 0x52)
    .map(id => request(id, id === 0x550d || id === 0x52 ? 30000 : 500)).concat(MHD_ETHANOL);
function decodeFuel(reply) {
    const read = id => {
        const frame = reply(0x22, id, 6500);
        if (!frame || frame.length !== 5 || frame[0] !== 0x62 || frame[1] !== (id >> 8) || frame[2] !== (id & 255)) return null;
        const raw = 256 * frame[3] + frame[4];
        return raw === 65535 ? null : raw;
    };
    const value = (id, scale) => {
        const n = read(id);
        return n === null ? null : n * scale;
    };
    const psiPerMPa = 145.037738;
    return { rail: value(0x5658, 0.002 * psiPerMPa), railTarget: value(0x56c1, 0.002 * psiPerMPa),
        lambda: value(0x5889, 1 / 4096), lambdaTarget: value(0x5816, 1 / 4096),
        lowPsi: value(0x58f3, 0.0001 * psiPerMPa), ethanol: alcoholPercent(reply) };
}
module.exports = { DME_SOFTWARE, MHD_ETHANOL_READ, hasMhdEthanol, splitWords, REQUESTS, IGNITION, splitAngles, decodeCluster, FUEL_WORDS, FUEL_REQUESTS, decodeFuel };
