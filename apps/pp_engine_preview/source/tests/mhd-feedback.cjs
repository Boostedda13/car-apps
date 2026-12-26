'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Mhd } = require('../package/data/mhd');
const { TasuRefusal } = require('../package/data/kit/diag');
const { ReadOnlyDiag } = require('../package/data/kit/readonly-diag');
const { Recorder, play } = require('../package/renderer/kit/record');
const { Canvas, rgba } = require('../package/renderer/kit/canvas');
const { createTitleArtwork } = require('../package/renderer/shift-artwork');
const { drawEngineStrip, SCREEN, APP } = require('../package/renderer/pages');
const { COLOR, FAULT_TONES, THRESHOLD_COLORS } = require('../package/renderer/theme');

const study = (mhd, group = 0) => mhd.view().groups[group];
const selected = (mhd, group = 0) => study(mhd, group).controls.find(({ active }) => active)?.label;
const state = (mhd) => mhd.view().status.state;

test('startup map remains unknown until an in-range DME read, and each visit keeps its own result', async () => {
    let finish;
    let calls = 0;
    let visible = false;
    const mhd = new Mhd({ mhdReadyAt: 0, mhdMapReadyAt: 0, readMhdMap(beforeSend) {
        beforeSend();
        calls++;
        return new Promise((resolve) => { finish = resolve; });
    } }, () => visible);
    await mhd.checkMap();
    assert.equal(calls, 0);
    assert.equal(state(mhd), 'waiting');
    assert.equal(selected(mhd), undefined);

    visible = true;
    const first = mhd.checkMap();
    assert.equal(state(mhd), 'checking');
    await mhd.checkMap();
    assert.equal(calls, 1);
    finish(2);
    await first;
    assert.equal(state(mhd), 'read');
    assert.equal(selected(mhd), '3');
    await mhd.checkMap();
    assert.equal(calls, 1, 'a confirmed startup map is not polled');

    mhd.leave();
    assert.equal(state(mhd), 'waiting');
    assert.equal(selected(mhd), undefined);
    const second = mhd.checkMap();
    const cancelled = finish;
    mhd.cancel();
    const resumed = mhd.checkMap();
    const reopened = finish;
    cancelled(0);
    await second;
    assert.equal(state(mhd), 'checking', 'recovering foreground can restart an interrupted visit check');
    mhd.leave();
    reopened(0);
    await resumed;
    assert.equal(state(mhd), 'waiting', 'a closed visit must never highlight a late reply');
});

test('a slow DME startup retries with capped backoff until a map is read in the same visit', async t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    let attempts = 0;
    let visible = true;
    const diagnostics = {
        mhdReadyAt: 0, mhdMapReadyAt: 0,
        async readMhdMap(beforeSend) {
            beforeSend();
            attempts++;
            if (attempts === 1) throw new TasuRefusal('APP_REQUEST_TEMPORARILY_NOT_ACCEPTED');
            if (attempts === 7) return 0;
        },
    };
    const mhd = new Mhd(diagnostics, () => visible);
    await mhd.checkMap();
    for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
        const calls = attempts;
        assert.equal(state(mhd), calls === 1 ? 'transportRefused' : 'waiting');
        assert.equal(selected(mhd), undefined);
        now += delay - 1;
        await mhd.checkMap();
        assert.equal(attempts, calls, 'no read before its backoff expires');
        now++;
        visible = false;
        await mhd.checkMap();
        assert.equal(attempts, calls, 'an elapsed retry cannot run in the background');
        visible = true;
        await mhd.checkMap();
        assert.equal(attempts, calls + 1);
    }
    assert.equal(selected(mhd), '1', 'zero is a valid DME reply');
    assert.equal(state(mhd), 'read');
    now += 60000;
    await mhd.checkMap();
    assert.equal(attempts, 7);
});

test('read retries respect the transport reply window and manual map status owns the visit', async t => {
    let now = 1000;
    t.mock.method(Date, 'now', () => now);
    let attempts = 0;
    const diagnostics = {
        mhdReadyAt: 0, mhdMapReadyAt: 0,
        async readMhdMap(beforeSend) {
            beforeSend();
            attempts++;
            if (attempts === 1) diagnostics.mhdMapReadyAt = now + 13000;
            else return null;
        },
        async adjustMhd(selector, value, beforeSend) {
            beforeSend();
            return [0x6f, selector, value];
        },
    };
    const mhd = new Mhd(diagnostics, () => true);
    await mhd.checkMap();
    now += 12999;
    await mhd.checkMap();
    assert.equal(attempts, 1);
    now++;
    await mhd.checkMap();
    assert.equal(attempts, 2);
    assert.equal(state(mhd), 'readUnavailable');
    assert.equal(selected(mhd), undefined);
    now += 60000;
    await mhd.checkMap();
    assert.equal(attempts, 2, 'a definitive negative read is not polled');
    assert(study(mhd).controls.every(({ enabled }) => enabled));
    await mhd.action('mhd:1:1');
    assert.equal(state(mhd), 'accepted');
    assert.equal(selected(mhd), '2');
    await mhd.checkMap();
    assert.equal(attempts, 2);
    mhd.leave();
    await mhd.checkMap();
    assert.equal(attempts, 3);
});

test('leaving during startup backoff allows a fresh read on re-entry', async t => {
    t.mock.method(Date, 'now', () => 1000);
    let attempts = 0;
    const mhd = new Mhd({ mhdReadyAt: 0, mhdMapReadyAt: 0, async readMhdMap() {
        if (++attempts === 2) return 3;
    } }, () => true);
    await mhd.checkMap();
    await mhd.checkMap();
    assert.equal(attempts, 1);
    mhd.leave();
    await mhd.checkMap();
    assert.equal(selected(mhd), '4');
});

test('matching DME echo, DME refusal, TASU refusal and missing confirmation stay distinct', async () => {
    let finish;
    let response;
    const mhd = new Mhd({ mhdReadyAt: 0, readMhdMap: async () => 1, async adjustMhd(selector, value, beforeSend) {
        beforeSend();
        if (response instanceof Error) throw response;
        return response === undefined ? new Promise((resolve) => { finish = resolve; }) : response;
    } }, () => true);
    await mhd.checkMap();
    assert.equal(selected(mhd), '2');
    const first = mhd.action('mhd:1:2');
    assert.equal(state(mhd), 'pending');
    assert.equal(study(mhd).controls[2].pending, true);
    assert.equal(study(mhd, 1).controls.some(({ enabled }) => enabled), false);
    finish([0x6f, 1, 2]);
    await first;
    assert.equal(state(mhd), 'accepted');
    assert.equal(selected(mhd), '3');

    response = [0x7f, 0x2f, 0x22];
    await mhd.action('mhd:1:1');
    assert.equal(state(mhd), 'rejected');
    assert.equal(mhd.view().status.nrc, 0x22);
    assert.equal(study(mhd).controls[1].enabled, true);
    assert.equal(selected(mhd), '3');

    response = new TasuRefusal('APP_REQUEST_TEMPORARILY_NOT_ACCEPTED');
    await mhd.action('mhd:1:1');
    assert.equal(state(mhd), 'transportRefused');
    assert.equal(selected(mhd), '3');

    response = [0x7f, 0x2f, 0x31];
    await mhd.action('mhd:1:1');
    assert.equal(study(mhd).controls[1].enabled, false);
    assert.equal(study(mhd).controls[0].enabled, true);
    response = [0x6f, 2, 0];
    await mhd.action('mhd:1:0');
    assert.equal(state(mhd), 'uncertain', 'a mismatched echo does not confirm a map');
    assert.equal(selected(mhd), undefined);

    response = null;
    await mhd.action('mhd:2:0');
    assert.deepEqual(mhd.view().status, { state: 'noReply', selector: 2, name: 'Exhaust', label: 'OEM' });
});

test('Max Cooling can only be switched on while the engine runs, up to the moment it is sent', async () => {
    let running = false;
    const sent = [];
    let requests = 0;
    const mhd = new Mhd({ mhdReadyAt: 0, readMhdMap: async () => 1, async adjustMhd(selector, value, beforeSend) {
        requests++;
        beforeSend();
        sent.push([selector, value]);
        return [0x6f, selector, value];
    } }, (coolingOn) => running || !coolingOn);
    await mhd.checkMap();
    const cooling = () => mhd.view().groups[2].controls.map(({ enabled }) => enabled);
    assert.deepEqual(cooling(), [true, false]);
    await mhd.action('mhd:3:1');
    assert.equal(requests, 0);
    await mhd.action('mhd:3:0');
    await mhd.action('mhd:1:2');
    assert.deepEqual(sent, [[3, 0], [1, 2]], 'Off and the map do not need a running engine');

    running = true;
    assert.deepEqual(cooling(), [true, true]);
    const { adjustMhd } = mhd.diagnostics;
    mhd.diagnostics.adjustMhd = (...request) => { running = false; return adjustMhd(...request); };
    await mhd.action('mhd:3:1');
    assert.deepEqual(sent, [[3, 0], [1, 2]], 'an engine that stops first cancels the request');
});

test('an unanswered MHD command keeps the next one back until its late reply can no longer arrive', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
    const { link, calls } = fakeTasu(null, null);
    await link.init();
    const flush = async (ms) => { for (let i = 0; i < ms; i += 100) { await new Promise(setImmediate); t.mock.timers.tick(100); } };
    const first = link.adjustMhd(1, 2, () => {});
    await flush(4000);
    assert.equal(await first, null);
    const sentAt = 10000;
    assert.equal(calls.length, 1);
    assert(link.mhdReadyAt >= Date.now(), 'the reply window outlasts the wait for a reply');
    assert(link.mhdReadyAt >= sentAt + 5000);
    const early = link.adjustMhd(1, 2, () => {});
    await flush(500);
    assert.equal(await early, undefined);
    assert.equal(calls.length, 1, 'a second tap inside the window is not sent');
    await flush(link.mhdReadyAt - Date.now());
    const later = link.adjustMhd(1, 2, () => {});
    await flush(1000);
    assert.equal(calls.length, 2);
    await flush(4000);
    await later;
});

test('a late startup snapshot cannot overwrite a map command, and cancellation invalidates late acknowledgments', async () => {
    let completeRead;
    let completeWrite;
    const mhd = new Mhd({ mhdReadyAt: 0, readMhdMap: (beforeSend) => {
        beforeSend();
        return new Promise((resolve) => { completeRead = resolve; });
    }, adjustMhd(selector, value, beforeSend) {
        beforeSend();
        return new Promise((resolve) => { completeWrite = resolve; });
    } }, () => true);
    const read = mhd.checkMap();
    const write = mhd.action('mhd:1:3');
    completeRead(0);
    await read;
    assert.equal(selected(mhd), undefined);
    assert.deepEqual(mhd.view().status, { state: 'pending', selector: 1, name: 'Map', label: '4' });
    completeWrite([0x6f, 1, 3]);
    await write;
    assert.equal(selected(mhd), '4');
    const abandoned = mhd.action('mhd:1:0');
    mhd.cancel();
    completeWrite([0x6f, 1, 0]);
    await abandoned;
    assert.equal(state(mhd), 'uncertain');
    assert.equal(selected(mhd), undefined);
});

test('one chronological DME status survives a late read from before an exhaust command', async () => {
    let connected, finishRead, finishCommand;
    const mhd = new Mhd({
        mhdReadyAt: 0, mhdMapReadyAt: 0,
        async readMhdMap(beforeSend, onConnected) {
            beforeSend();
            connected = onConnected;
            return new Promise((resolve) => { finishRead = resolve; });
        },
        async adjustMhd(selector, value, beforeSend) {
            beforeSend();
            return new Promise((resolve) => { finishCommand = resolve; });
        },
    }, () => true);
    assert.deepEqual(mhd.view().status, { state: 'waiting' });
    const startup = mhd.checkMap();
    assert.equal(state(mhd), 'checking', 'having a proxy and a dispatched query does not confirm the DME');
    connected();
    assert.deepEqual(mhd.view().status, { state: 'connected' });
    const exhaust = mhd.action('mhd:2:1');
    assert.deepEqual(mhd.view().status, { state: 'pending', selector: 2, name: 'Exhaust', label: 'Open' });
    finishCommand([0x6f, 2, 1]);
    await exhaust;
    const accepted = { state: 'accepted', selector: 2, name: 'Exhaust', label: 'Open' };
    assert.deepEqual(mhd.view().status, accepted);
    connected();
    finishRead(0);
    await startup;
    assert.deepEqual(mhd.view().status, accepted);
    assert.equal(selected(mhd, 1), 'Open');
    assert.equal(selected(mhd), undefined);
    const cooling = mhd.action('mhd:3:1');
    finishCommand([0x7f, 0x2f, 0x22]);
    await cooling;
    assert.deepEqual(mhd.view().status, { state: 'rejected', selector: 3, name: 'Cooling', label: 'On', nrc: 0x22 });
    assert.equal(selected(mhd, 1), 'Open', 'showing the latest error preserves confirmed settings for other controls');
    mhd.leave();
    assert.deepEqual(mhd.view().status, { state: 'waiting' });
});

function fakeTasu(software, mapBytes) {
    const calls = [];
    const messages = [];
    let response;
    const link = new ReadOnlyDiag({
        proxy: async () => ({}),
        on: async (proxy, name, receive) => { response = receive; },
        onAvailable: async (proxy, report) => report(true),
        async call(proxy, method, request) {
            calls.push([request.targetAddress, request.serviceID, ...request.udsData]);
            const bytes = request.serviceID === 0x22 ? software : mapBytes;
            if (bytes) {
                const frame = Array(9).fill(0);
                frame[6] = 0x12;
                response({ errorCode: 'NO_ERROR', udsResponse: frame.concat(bytes) });
            }
            return 'REQUEST_PENDING';
        },
    }, { info(message) { messages.push(message); }, warn() {}, error() {} }, { gapMs: 1 });
    return { link, calls, messages };
}

const program = (family, id) => [8, 0, 0, family, id, 1, 0, 0];
const software = (...entries) => [0x62, 0xf1, 1, ...Array(17).fill(0), ...entries.flat()];
const supportedProgram = program(0x5d, 0x55);
const calibration = [0x0d, 0, 0, 0x5d, 0x55, 1, 0, 0];
const softwareRequest = [0x12, 0x22, 0xf1, 1];
const mapRequest = [0x12, 0x23, 0x24, 0xb0, 0, 0x60, 0xfd, 0, 1];

test('DME software identification distinguishes an unsupported program from an unreadable list', async () => {
    for (const [reply, result, loggedIds] of [
        [software(program(0x5d, 0x54), calibration, program(0x5d, 0x53)), null, '00005D54, 00005D53'],
        [software(supportedProgram).slice(0, -3), undefined],
        [software(program(0x5d, 0x54), [8, 0]), undefined],
        [software([0], supportedProgram), undefined],
        [software(calibration), undefined],
    ]) {
        const { link, calls, messages } = fakeTasu(reply, [0x63, 2]);
        await link.init();
        assert.equal(await link.readMhdMap(() => {}), result);
        assert.deepEqual(calls, [softwareRequest], 'an unverified program must never unlock the slot read');
        assert.deepEqual(messages.filter((line) => line.startsWith('MHD')),
            loggedIds ? ['MHD map read unavailable for DME program ' + loggedIds] : []);
    }
});

test('the additional documented program ID returns the map slot from the same fixed read', async () => {
    const { link, calls } = fakeTasu(software(program(0x5c, 0x64)), [0x63, 2]);
    await link.init();
    assert.equal(await link.readMhdMap(() => {}), 2);
    assert.deepEqual(calls, [softwareRequest, mapRequest]);
});

test('read-unavailable feedback names only a uniquely identified unsupported program', async () => {
    const unsupported = program(0x5d, 0x54);
    for (const [identity, expected] of [
        [software(unsupported), '00005D54'],
        [software(unsupported, program(0x5d, 0x53)), undefined],
        [software(supportedProgram), undefined],
    ]) {
        const { link } = fakeTasu(identity, [0x7f, 0x23, 0x31]);
        await link.init();
        const mhd = new Mhd({
            mhdReadyAt: 0, mhdMapReadyAt: 0,
            readMhdMap: (beforeSend, onConnected) => link.readMhdMap(beforeSend, onConnected),
        }, () => true);
        await mhd.checkMap();
        assert.equal(state(mhd), 'readUnavailable');
        assert.equal(mhd.view().status.program, expected);
        assert.equal(selected(mhd), undefined);
        mhd.leave();
        assert.equal(mhd.view().status.program, undefined);
    }
});

test('the fixed read returns all four zero-based slots, distinguishes refusals and isolates late replies', async () => {
    // A complete matching program remains identifiable with subsequent unparsed bytes.
    const list = software(calibration, supportedProgram, [8, 0]);
    for (const [reply, result] of [
        [[0x63, 0], 0], [[0x63, 1], 1], [[0x63, 2], 2], [[0x63, 3], 3],
        [[0x63, 4], undefined], [[0x7f, 0x23, 0x21], undefined], [[0x7f, 0x23, 0x22], undefined],
        [[0x7f, 0x23, 0x11], null], [[0x7f, 0x23, 0x31], null],
    ]) {
        const { link, calls } = fakeTasu(list, reply);
        await link.init();
        assert.equal(await link.readMhdMap(() => {}), result);
        if (!Number.isInteger(result)) {
            assert.equal(await link.readMhdMap(() => {}), undefined, 'reserve the reply window after an unconfirmed read');
        }
        assert.deepEqual(calls, [softwareRequest, mapRequest]);
        await assert.rejects(link.physical(0x12, 0x23, mapRequest.slice(2)), /not allowed/);
    }
});

test('losing foreground eligibility between the two reads prevents the map request', async () => {
    const { link, calls } = fakeTasu(software(supportedProgram), [0x63, 0]);
    await link.init();
    let checks = 0;
    await assert.rejects(link.readMhdMap(() => {
        if (++checks === 2) throw new Error('Engine left');
    }), /Engine left/);
    assert.deepEqual(calls, [softwareRequest]);
});

function renderStrip(mhd, language, picture, scale = 1) {
    const canvas = new Recorder(SCREEN.w, SCREEN.h, { textScale: scale });
    const labels = [];
    const images = [];
    const targets = [];
    const circles = [];
    const circle = canvas.circle.bind(canvas);
    canvas.circle = (x, y, radius, tint) => {
        circles.push({ x, y, radius, tint });
        return circle(x, y, radius, tint);
    };
    const text = canvas.text.bind(canvas);
    canvas.text = (label, x, y, size, tint, opts) => {
        const width = text(label, x, y, size, tint, opts);
        labels.push({ label, x, y, size, tint, width });
        return width;
    };
    const image = canvas.image.bind(canvas);
    canvas.image = (source, x, y, w, h) => {
        images.push({ source, x, y, w, h });
        return image(source, x, y, w, h);
    };
    drawEngineStrip(canvas, mhd, targets, language, picture);
    return { labels, images, targets, circles, canvas };
}

test('one round LED and one complete latest MHD message sit to the right of Max Cooling in both languages', () => {
    const view = new Mhd({ mhdReadyAt: 0 }, () => true).view();
    const ready = FAULT_TONES.ready.text, warn = THRESHOLD_COLORS.warn, alarm = THRESHOLD_COLORS.alarm;
    const map = { name: 'Map', label: '1' }, exhaust = { name: 'Exhaust', label: 'Closed' };
    const states = [
        [{ state: 'waiting' }, 'Waiting for DME', 'Esperando al DME', warn],
        [{ state: 'checking' }, 'Checking DME', 'Consultando DME', warn],
        [{ state: 'connected' }, 'DME connected', 'DME conectado', ready],
        [{ state: 'read', ...map }, 'Map 1 read from DME', 'DME informó Mapa 1', ready],
        [{ state: 'pending', ...map }, 'Waiting for DME on Map 1', 'Mapa 1 espera al DME', warn],
        [{ state: 'accepted', ...map }, 'Map 1 accepted by DME', 'DME aceptó Mapa 1', ready],
        [{ state: 'rejected', ...exhaust, nrc: 0x33 }, 'Exhaust Closed rejected by DME 0x33', 'DME rechazó Escape Cerrado 0x33', alarm],
        [{ state: 'transportRefused', ...map }, 'TASU refused Map 1', 'TASU rechazó Mapa 1', alarm],
        [{ state: 'noReply', name: 'Cooling', label: 'On' }, 'No DME reply for Cooling On', 'Enfriamiento Sí sin respuesta del DME', warn],
        [{ state: 'readUnavailable' }, 'Map read unavailable', 'Lectura de mapa no disponible', warn],
        [{ state: 'readUnavailable', program: '0000ABCD' },
            'Map unavailable on DME 0000ABCD', 'Mapa no disponible en DME 0000ABCD', warn],
        [{ state: 'notSent', ...map }, 'Map 1 not sent', 'Mapa 1 sin enviar', warn],
        [{ state: 'uncertain', ...map }, 'Map 1 unconfirmed', 'Mapa 1 sin confirmar', warn],
    ];
    for (const [status, en, es, color] of states) {
        for (const [lang, expected] of [['en', en], ['es', es]]) {
            for (const width of [2880, 1920, 1280]) {
                const { labels, circles, targets } = renderStrip({ ...view, status }, lang, null, width / SCREEN.w);
                assert.equal(targets.length, 9);
                for (let i = 1; i < targets.length; i++) assert(targets[i].x > targets[i - 1].x + targets[i - 1].w);
                const last = targets[targets.length - 1];
                assert.equal(last.id, 'mhd:3:1');
                const edge = last.x + last.w;
                const messages = labels.filter((item) => item.x > edge);
                assert.equal(messages.length, 1);
                const [message] = messages;
                assert.equal(message.label, expected);
                assert.equal(circles.length, 1);
                const [led] = circles;
                assert.equal(led.tint, color);
                assert.equal(message.tint, color);
                assert.equal(led.y, last.y + last.h / 2);
                assert(led.x - led.radius > edge && led.x + led.radius < message.x);
                assert(message.x + message.width <= SCREEN.w - 40);
                assert(message.y - message.size >= last.y && message.y + 5 <= last.y + last.h);
            }
        }
    }
});

test('an accepted command, a rejection and a timeout replace each other in the visible strip', async () => {
    let finish;
    const mhd = new Mhd({ mhdReadyAt: 0,
        adjustMhd(selector, value, beforeSend) { beforeSend(); return new Promise((resolve) => { finish = resolve; }); },
    }, () => true);
    const strip = () => {
        const { circles, labels, canvas } = renderStrip(mhd.view(), 'en');
        const [led] = circles;
        assert.equal(circles.length, 1);
        const [message, ...more] = labels.filter((part) => part.x > led.x);
        assert.equal(more.length, 0);
        const scene = play(canvas.words(), new Canvas(SCREEN.w, 220));
        const pixel = (x, y) => Array.from(scene.d.subarray((y * scene.w + x) * 4, (y * scene.w + x) * 4 + 4));
        assert.deepEqual(pixel(led.x, led.y), rgba(message.tint));
        assert.deepEqual(pixel(led.x - led.radius, led.y - led.radius), [0, 0, 0, 0]);
        return message.label;
    };
    assert.equal(strip(), 'Waiting for DME');
    const map = mhd.action('mhd:1:0');
    assert.equal(strip(), 'Waiting for DME on Map 1');
    finish([0x6f, 1, 0]); await map;
    assert.equal(strip(), 'Map 1 accepted by DME');
    const exhaust = mhd.action('mhd:2:2');
    assert.equal(strip(), 'Waiting for DME on Exhaust Closed');
    finish([0x7f, 0x2f, 0x33]); await exhaust;
    assert.equal(strip(), 'Exhaust Closed rejected by DME 0x33');
    const cooling = mhd.action('mhd:3:1');
    assert.equal(strip(), 'Waiting for DME on Cooling On');
    finish(null); await cooling;
    assert.equal(strip(), 'No DME reply for Cooling On');
    mhd.leave();
    assert.equal(strip(), 'Waiting for DME');
});

test('all enabled idle DME buttons have a bright three-pixel outline and the selected map keeps its gold outline', async () => {
    const mhd = new Mhd({ mhdReadyAt: 0, readMhdMap: async () => 3 }, () => true);
    await mhd.checkMap();
    const { canvas, targets } = renderStrip(mhd.view(), 'en');
    const scene = play(canvas.words(), new Canvas(SCREEN.w, 220));
    const pixel = (x, y) => Array.from(scene.d.subarray((Math.floor(y) * scene.w + Math.floor(x)) * 4,
        (Math.floor(y) * scene.w + Math.floor(x)) * 4 + 4));
    assert.equal(targets.length, 9);
    for (const { id, x, y, w, h } of targets) {
        const selected = id === 'mhd:1:3';
        const edge = pixel(x + w / 2, y + (selected ? 3 : 2));
        assert.deepEqual(edge, rgba(selected ? COLOR.mapSelected : COLOR.rowBorder), id);
        if (!selected) assert(Math.min(...edge.slice(0, 3)) >= 120, id + ' outline stands out on black');
        assert.deepEqual(pixel(x + w / 2, y + h - 2), edge, id);
    }
});

test("the visible bottom of Jomar's lines up with the tires in both Spanish Engine layouts", async (t) => {
    const artwork = createTitleArtwork();
    t.after(() => artwork.close());
    await artwork.load(0);
    const picture = artwork.picture(0);
    assert(picture);
    const mhd = new Mhd({ mhdReadyAt: 0 }, () => true).view();
    for (const controls of [mhd, null]) {
        const { labels, images, targets, canvas } = renderStrip(controls, 'es', picture);
        const title = labels.find(box => box.label === "Jomar's");
        assert.equal(title.tint, COLOR.engineTitle);
        assert.equal(images.length, 1);
        const car = images[0];
        assert.equal(car.source, picture);
        assert.equal(car.x, title.x + title.width + 18);
        assert.equal(car.h, 64);
        assert(Math.abs(car.w / picture.w - car.h / picture.h) < 1e-9);
        assert(car.y > APP.y + 58 && car.y + car.h < APP.y + 126);
        if (controls) {
            const lastMap = targets.find(({ id }) => id === 'mhd:1:3');
            assert(title.x > lastMap.x + lastMap.w);
            assert(car.x + car.w < labels.find(box => box.label === 'Escape').x);
        }
        const scene = play(canvas.words(), new Canvas(SCREEN.w, 220));
        function bottomOfInk(left, right) {
            for (let y = Math.ceil(car.y + car.h); y >= Math.floor(car.y); y--) {
                for (let x = Math.floor(left); x < Math.ceil(right); x++) {
                    if (scene.d[(y * scene.w + x) * 4 + 3] >= 48) return y;
                }
            }
            assert.fail('expected visible artwork');
        }
        assert(Math.abs(bottomOfInk(title.x - 2, title.x + title.width) - bottomOfInk(car.x, car.x + car.w)) <= 1);
    }
    assert.equal(renderStrip(mhd, 'en', picture).images.length, 0);
    const textOnly = renderStrip(null, 'es', null);
    assert.equal(textOnly.images.length, 0);
    assert.equal(textOnly.labels[0].label, "Jomar's");
});
