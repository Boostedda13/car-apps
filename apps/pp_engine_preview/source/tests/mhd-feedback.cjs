'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const DisplaySettings = require('../package/data/display-settings');
const { Mhd } = require('../package/data/mhd');
const { TasuRefusal } = require('../package/data/kit/diag');
const { ReadOnlyDiag } = require('../package/data/kit/readonly-diag');
const { Recorder, play } = require('../package/renderer/kit/record');
const { Canvas, rgba } = require('../package/renderer/kit/canvas');
const { createTitleArtwork } = require('../package/renderer/shift-artwork');
const { drawEngineStrip, SCREEN, APP } = require('../package/renderer/pages');
const { COLOR } = require('../package/renderer/theme');

const study = (mhd, group = 0) => mhd.view().groups[group];
const selected = (mhd, group = 0) => study(mhd, group).controls.find(({ active }) => active)?.label;
const state = (mhd, group = 0) => study(mhd, group).status.state;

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
    assert.equal(state(mhd), 'unknown');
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
    assert.equal(state(mhd), 'unknown');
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
    assert.equal(state(mhd), 'unknown', 'a closed visit must never highlight a late reply');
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
        assert.equal(state(mhd), 'unknown');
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
    assert.equal(study(mhd).status.nrc, 0x22);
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
    assert.equal(state(mhd, 1), 'noReply');
    assert.equal(state(mhd, 2), 'unknown');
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
        [software(program(0x5c, 0x64)), null, '00005C64'],
        [software(program(0x5d, 0x54), calibration, program(0x5d, 0x53)), null, '00005D54, 00005D53'],
        [software(supportedProgram).slice(0, -3), undefined],
        [software(program(0x5c, 0x64), [8, 0]), undefined],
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
    return { labels, images, targets, canvas };
}

test('the three read-only DME statuses fit to the right of both Max Cooling buttons', async () => {
    const mhd = new Mhd({ mhdReadyAt: 0, readMhdMap: async () => 3, async adjustMhd(selector, value, beforeSend) {
        beforeSend();
        return selector === 2 ? [0x7f, 0x2f, 0x33] : null;
    } }, () => true);
    await mhd.checkMap();
    await mhd.action('mhd:2:2');
    await mhd.action('mhd:3:1');
    const display = new DisplaySettings({});
    for (const [language, messages] of [
        ['en', ['DME read', 'DME rejected 0x33', 'No DME reply']],
        ['es', ['Leído del DME', 'DME rechazó 0x33', 'DME sin respuesta']],
    ]) {
        assert.equal(display.language, language);
        for (const width of [2880, 1920, 1280]) {
            const { labels, targets } = renderStrip(mhd.view(), display.language, null, width / SCREEN.w);
            assert.equal(targets.length, 9);
            for (let i = 1; i < targets.length; i++) assert(targets[i].x > targets[i - 1].x + targets[i - 1].w);
            const last = targets[targets.length - 1];
            assert.equal(last.id, 'mhd:3:1');
            const status = labels.filter(box => box.x > last.x + last.w);
            assert.equal(status.length, 6, 'three group names and three messages after the last hit target');
            assert.deepEqual(status.filter((_, i) => i % 2 === 1).map(box => box.label), messages);
            for (const box of status) {
                assert(box.x + box.width <= SCREEN.w - 40, box.label);
                assert(box.y - box.size > APP.y + 58 && box.y + 5 < APP.y + 126, box.label);
            }
            const unsupported = new Mhd({ mhdReadyAt: 0, readMhdMap: async () => null }, () => true);
            await unsupported.checkMap();
            const reading = renderStrip(unsupported.view(), language, null, width / SCREEN.w).labels;
            const message = reading.find(box => box.label === (language === 'es' ? 'Lectura no disponible' : 'Read unavailable'));
            assert(message && message.x > last.x + last.w && message.x + message.width <= SCREEN.w - 40);
        }
        display.action('settings:spanish');
    }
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
