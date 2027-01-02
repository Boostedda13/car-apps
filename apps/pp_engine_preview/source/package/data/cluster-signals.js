'use strict';

// DME8FF_R measurements. Keep the read list identical on both sides of the socket.
// One request for every widget with boost and for the app's Engine and Fuel pages: pressure before the
// throttle, its deviation from the target, wastegate duty, average knock retard and air pressure. The DME
// takes about as long for one value as for five, so a separate request would only delay boost.
// 58DD is the pressure MHD logs as "Boost". 4205 is BMW's own, asked only when 58DD is missing.
// 4651 is MHD's "WGDC 1". Not 5927: that is the measured position, about 0 with the gate shut in boost.
const BOOST_ID = 0x58dd, BOOST_SPARE_ID = 0x4205, DEVIATION_ID = 0x4536, DUTY_ID = 0x4651;
const BOOST_IDS = [BOOST_ID, DEVIATION_ID, DUTY_ID, 0x554c, 0x4201];
const BYTE_IDS = [0x554c, 0x550d, 0x4650];
const DME_SOFTWARE = 0xf101;
// MHD's logger definitions place the CAN ethanol sensor (percent) at B00060D2 and the active
// map (0 to 3) at B00060FD on every listed 5C64 version 14 program. One 44-byte read covers
// both. For other 5C64 and 5D55 software only the map address is known.
const MHD_ID = 0x60d2, MHD_MAP_ID = 0x60fd;
const MHD_PROGRAMS = [0x5c64, 0x5d55];
const memory = (id, size) => Object.freeze([0x24, 0xb0, 0, id >> 8, id & 255, 0, size]);
const MHD_MODES = {
    block: { id: MHD_ID, bytes: memory(MHD_ID, 44), refused: 'ethanol' },
    ethanol: { id: MHD_ID, bytes: memory(MHD_ID, 1), refused: false },
    map: { id: MHD_MAP_ID, bytes: memory(MHD_MAP_ID, 1), refused: false },
};
// Timing correction per cylinder: six words, 0.1 degree each, low byte first. The address and the
// cylinder of each word depend on the exact DME program, so any other program is never asked.
// Source: MHD 5.42 logger definitions, RamSources.java in the owner's MHD_DISASEMBLY repo.
const TIMING_ID = 0x3800; // names the read in the queue, not an address
const FIRING = [1, 5, 3, 6, 2, 4], NUMBERED = [1, 2, 3, 4, 5, 6];
const TIMING_READS = {
    '00005C64143206': [0x38d6, FIRING], '00005C64143C05': [0x38d6, FIRING], '00005C64144606': [0x38d6, FIRING],
    '00005C64145007': [0x38d6, FIRING], '00005C64145A05': [0x38ce, FIRING], '00005C64146E06': [0x38ce, FIRING],
    '00005C64148205': [0x38be, FIRING], '00005C64148706': [0x38be, FIRING], '00005C6414C808': [0x3864, NUMBERED],
};
const mhdRequest = (id, interval) => Object.freeze({ ecu: 0x12, service: 0x23, id, interval, optional: true });
const request = (id, interval) => ({ ecu: 0x12, service: id > 255 ? 0x22 : 1, id, interval, optional: true });
/** Single reads for when the DME refuses the boost group. `target` is for a page that shows target and duty. */
const boostRequests = (target, interval = 250) => [request(BOOST_ID, interval), request(0x4201, 15000), request(0x554c, 750),
    request(DEVIATION_ID, target ? 500 : 15000), request(DUTY_ID, target ? 500 : 15000), request(BOOST_SPARE_ID, interval)];
const REQUESTS = [
    ...boostRequests(false), request(15, 4000), request(0x46, 10000),
    request(0x550d, 30000), request(0x52, 30000),
    mhdRequest(MHD_ID, 2000), mhdRequest(MHD_MAP_ID, 2000),
];

/** One reply per identifier, or null unless every one repeats in order with its exact size. */
function splitReply(frame, ids) {
    if (!frame || frame[0] !== 0x62) return null;
    const parts = [];
    let at = 1;
    for (const id of ids) {
        const end = at + (BYTE_IDS.includes(id) ? 3 : 4);
        if (end > frame.length || frame[at] * 256 + frame[at + 1] !== id) return null;
        parts.push(Buffer.from([0x62].concat(Array.from(frame.slice(at, end)))));
        at = end;
    }
    return at === frame.length ? parts : null;
}

/** Which MHD_MODES read fits this software list, false for none, undefined when it cannot tell. */
function mhdMode(frame) {
    if (!frame || frame.length < 28 || frame[0] !== 0x62 || frame[1] !== 0xf1 || frame[2] !== 1) return undefined;
    let mode = false;
    for (let at = 20; at + 8 <= frame.length; at += 8) {
        if (frame[at] !== 8 || frame[at + 1] || frame[at + 2]) continue;
        const program = frame[at + 3] * 256 + frame[at + 4];
        if (program === 0x5c64 && frame[at + 5] === 0x14) return 'block';
        if (MHD_PROGRAMS.includes(program)) mode = 'map';
    }
    return mode || ((frame.length - 20) % 8 ? undefined : false);
}

/** The timing read for this software list, or false. */
function timingRead(frame) {
    if (mhdMode(frame) !== 'block') return false;
    for (let at = 20; at + 8 <= frame.length; at += 8) {
        if (frame[at] !== 8) continue;
        const found = TIMING_READS[Buffer.from(frame.slice(at + 1, at + 8)).toString('hex').toUpperCase()];
        if (found) return { bytes: [0x24, 0x60, 0, found[0] >> 8, found[0] & 255, 0, 12], order: found[1] };
    }
    return false;
}

/** The same reply with its words sorted from cylinder 1 to 6. */
function orderTiming(frame, order) {
    const sorted = Buffer.from(frame);
    order.forEach((cylinder, i) => {
        sorted[2 * cylinder - 1] = frame[1 + 2 * i];
        sorted[2 * cylinder] = frame[2 + 2 * i];
    });
    return sorted;
}

function mhdValues(reply) {
    const frame = reply(0x23, MHD_ID, 20000);
    if (frame && frame[0] === 0x63) {
        if (frame.length === 2) return { ethanol: frame[1] };
        // All zeros means MHD is not filling this memory. Slot 0 alone would read as Map 1.
        if (frame.length === 45 && frame.slice(1).some(Boolean)) {
            const recent = reply(0x23, MHD_ID, 10000);
            return { ethanol: frame[1], slot: recent ? recent[44] : undefined };
        }
    }
    const single = reply(0x23, MHD_MAP_ID, 10000);
    return { slot: single && single.length === 2 && single[0] === 0x63 ? single[1] : undefined };
}

function alcoholPercent(reply) {
    // Zero also means no sensor, so it leaves the BMW reading in place.
    const sensor = mhdValues(reply).ethanol;
    if (sensor > 0 && sensor <= 100) return sensor;
    const frame = reply(0x22, 0x550d, 90000);
    if (frame && frame.length === 4 && frame[0] === 0x62 && frame[1] === 0x55 && frame[2] === 0x0d)
        return frame[3] * 100 / 255;
    const fallback = reply(1, 0x52, 90000);
    return fallback && fallback.length === 3 && fallback[0] === 0x41 && fallback[1] === 0x52 ?
        fallback[2] * 100 / 255 : null;
}

/** The raw number in a live data reply, or NaN when it is missing, malformed or marked invalid. */
function raw(reply, id, size, age) {
    const obd = id <= 255, offset = obd ? 2 : 3;
    const bytes = reply(obd ? 1 : 0x22, id, age);
    if (!bytes || bytes.length !== offset + size || bytes[0] !== (obd ? 0x41 : 0x62) ||
        bytes[offset - 1] !== (id & 255) || (!obd && bytes[1] !== (id >> 8))) return NaN;
    const value = size === 1 ? bytes[offset] : bytes[offset] * 256 + bytes[offset + 1];
    return size === 2 && value === 65535 ? NaN : value;
}

const orNull = value => Number.isFinite(value) ? value : null;
const within = (value, low, high) => value >= low && value <= high ? value : null;

/** An absolute pressure in hPa as bar above the air around the car. */
function gauge(reply, absolute) {
    const air = raw(reply, 0x4201, 2, 45000) * 0.0390625;
    return absolute > 0 && air >= 300 && air <= 1200 ? (absolute - air) / 1000 : null;
}
function absoluteBoost(reply) {
    const main = raw(reply, BOOST_ID, 2, 2200);
    return (Number.isFinite(main) ? main : raw(reply, BOOST_SPARE_ID, 2, 2200)) * 0.078125;
}
const preThrottle = reply => gauge(reply, absoluteBoost(reply));

/** A two-byte value for which FFFF is an ordinary reading, or NaN. */
function word(reply, id, age) {
    const bytes = reply(0x22, id, age);
    return bytes && bytes.length === 5 && bytes[0] === 0x62 && bytes[1] === id >> 8 && bytes[2] === (id & 255) ?
        bytes[3] * 256 + bytes[4] : NaN;
}

/** Target in bar. 4AB0 holds the target too, but stops at 2560 hPa, about 23 psi of boost. */
function boostTarget(reply) {
    const counts = word(reply, DEVIATION_ID, 2200); // target minus actual, signed
    return gauge(reply, absoluteBoost(reply) + (counts >= 32768 ? counts - 65536 : counts) * 0.125);
}

function averageRetard(reply) {
    const pull = raw(reply, 0x554c, 1, 7500);
    return orNull((pull >= 128 ? pull - 256 : pull) * 0.375);
}

function intakeAir(reply, outside) {
    const temp = raw(reply, 15, 1, 12000);
    const intake = temp < 255 ? temp - 40 : null;
    const ambient = Number.isFinite(outside) ? outside : raw(reply, 0x46, 1, 30000) - 40;
    return { intake, heat: intake !== null && ambient < 215 ? intake - ambient : null };
}

function decodeCluster(reply, outside) {
    const { slot } = mhdValues(reply);
    return Object.assign({ preBoost: preThrottle(reply), retard: averageRetard(reply),
        map: slot >= 0 && slot <= 3 ? slot + 1 : null, ethanol: alcoholPercent(reply) }, intakeAir(reply, outside));
}

const FUEL_WORDS = [0x5658, 0x56c1, 0x5889, 0x5816, 0x58f3];
/** The fuel words. Alone, after a refused group, the ones nobody shows are seldom asked. */
const fuelRequests = (interval, shown) => FUEL_WORDS.map(id => request(id, shown.includes(id) ? interval : 10000));
const FUEL_REQUESTS = FUEL_WORDS.concat(0x550d, 0x52)
    .map(id => request(id, id === 0x550d || id === 0x52 ? 30000 : 500)).concat(mhdRequest(MHD_ID, 5000));
const PSI_PER_MPA = 145.037738;
function decodeFuel(reply) {
    const value = (id, scale) => orNull(raw(reply, id, 2, 6500) * scale);
    return { rail: value(0x5658, 0.002 * PSI_PER_MPA), railTarget: value(0x56c1, 0.002 * PSI_PER_MPA),
        lambda: value(0x5889, 1 / 4096), lambdaTarget: value(0x5816, 1 / 4096),
        lowPsi: value(0x58f3, 0.0001 * PSI_PER_MPA), ethanol: alcoholPercent(reply) };
}

const TARGET_REQUESTS = boostRequests(true).concat(request(15, 4000), request(0x46, 10000));
function decodeTarget(reply, outside) {
    return Object.assign({ preBoost: preThrottle(reply), retard: averageRetard(reply),
        boostTarget: boostTarget(reply), wastegate: orNull(word(reply, DUTY_ID, 3000) * 100 / 65536) }, intakeAir(reply, outside));
}

const HEAT_IDS = [0x4436, 0x4201, 0x4650, 0x4402, 0x4300];
const HEAT_REQUESTS = HEAT_IDS.map(id => request(id, 1000)).concat(request(15, 2000), request(0x46, 10000));
function decodeHeat(reply, outside) {
    const celsius = (id, size, scale, zero) => within(raw(reply, id, size, 7000) * scale + zero, -60, 250);
    return Object.assign({ oil: celsius(0x4402, 2, 0.75, -48), coolant: celsius(0x4300, 2, 0.1, -273.14),
        // A byte of 255 means no reading.
        gearbox: raw(reply, 0x4650, 1, 7000) < 255 ? celsius(0x4650, 1, 0.75, -48) : null,
        oilPressure: gauge(reply, raw(reply, 0x4436, 2, 4000)) }, intakeAir(reply, outside));
}

const KNOCK_REQUESTS = [mhdRequest(TIMING_ID, 250)].concat(boostRequests(false, 500));
function decodeKnock(reply) {
    const frame = reply(0x23, TIMING_ID, 1500);
    let cylinders = null;
    if (frame && frame.length === 13 && frame[0] === 0x63) {
        const angles = [1, 3, 5, 7, 9, 11].map(at => Buffer.from(frame).readInt16LE(at) / 10);
        if (angles.every(angle => Math.abs(angle) <= 60)) cylinders = angles;
    }
    return { cylinders, preBoost: preThrottle(reply), retard: averageRetard(reply) };
}

const PULL_REQUESTS = boostRequests(false).concat(fuelRequests(500, [0x5658, 0x56c1, 0x5889]), request(15, 4000));
function decodePull(reply) {
    const { rail, railTarget, lambda } = decodeFuel(reply);
    return { preBoost: preThrottle(reply), retard: averageRetard(reply), rail, railTarget, lambda,
        intake: intakeAir(reply).intake };
}

// What each widget asks for. A group travels as one request while the DME accepts it.
// `lead` gives the first request every second turn. The background reader also gives it every
// turn the others leave free.
const READS = {
    ppdata: { requests: REQUESTS, groups: [BOOST_IDS], lead: true, decode: decodeCluster },
    ppfuel: { requests: FUEL_REQUESTS, groups: [FUEL_WORDS], lead: true, decode: decodeFuel },
    ppboost: { requests: TARGET_REQUESTS, groups: [BOOST_IDS], lead: true, decode: decodeTarget },
    ppheat: { requests: HEAT_REQUESTS, groups: [HEAT_IDS], lead: true, decode: decodeHeat },
    ppknock: { requests: KNOCK_REQUESTS, groups: [BOOST_IDS], lead: true, decode: decodeKnock },
    pppull: { requests: PULL_REQUESTS, groups: [BOOST_IDS, FUEL_WORDS], lead: true, decode: decodePull },
};
// The same groups for the app's own pages, so a widget and the open page share one reply.
const PAGE_READS = {
    engine: { requests: boostRequests(false), groups: [BOOST_IDS] },
    fuel: { requests: boostRequests(true).concat(fuelRequests(1000, [0x5658])), groups: [BOOST_IDS, FUEL_WORDS] },
};
const GROUPS = Object.keys(READS).reduce((all, view) => all.concat(READS[view].groups), []);

module.exports = { DME_SOFTWARE, MHD_MODES, mhdMode, TIMING_ID, TIMING_READS, timingRead, orderTiming, splitReply, BYTE_IDS,
    READS, PAGE_READS, GROUPS, REQUESTS, BOOST_IDS, BOOST_ID, BOOST_SPARE_ID, preThrottle, boostTarget, decodeCluster, decodeFuel, FUEL_WORDS, FUEL_REQUESTS };
