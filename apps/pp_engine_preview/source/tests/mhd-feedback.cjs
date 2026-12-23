'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const DisplaySettings = require('../package/data/display-settings');
const { Mhd } = require('../package/data/mhd');
const { TasuRefusal } = require('../package/data/kit/diag');
const { ReadOnlyDiag } = require('../package/data/kit/readonly-diag');
const { Recorder } = require('../package/renderer/kit/record');
const { drawEngineStrip, SCREEN, APP } = require('../package/renderer/pages');
const { COLOR } = require('../package/renderer/theme');

const study = (mhd, group = 0) => mhd.view().groups[group];
const selected = (mhd, group = 0) => study(mhd, group).controls.find(({ active }) => active)?.label;
const state = (mhd, group = 0) => study(mhd, group).status.state;

test('startup map remains unknown until an in-range DME read, and each visit reads once', async () => {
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
    }, { info() {}, warn() {}, error() {} }, { gapMs: 1 });
    return { link, calls };
}

const software = (id) => [0x62, 0xf1, 1, ...Array(17).fill(0), 8, 0, 0, 0x5d, id, 1, 0, 0];
const softwareRequest = [0x12, 0x22, 0xf1, 1];
const mapRequest = [0x12, 0x23, 0x24, 0xb0, 0, 0x60, 0xfd, 0, 1];

test('only the exact supported firmware entry allows the fixed one-byte map transaction', async () => {
    for (const [reply, expected] of [
        [software(0x55), [softwareRequest, mapRequest]],
        [software(0x64), [softwareRequest]],
        [software(0x55).slice(0, -3), [softwareRequest]],
        [[...software(0x55).slice(0, 20), 0, ...software(0x55).slice(20)], [softwareRequest]],
    ]) {
        const { link, calls } = fakeTasu(reply, [0x63, 2]);
        await link.init();
        assert.equal(await link.readMhdMap(() => {}), expected.length === 2 ? 2 : undefined);
        assert.deepEqual(calls, expected);
    }
    const { link, calls } = fakeTasu(software(0x55), [0x63, 4]);
    await link.init();
    assert.equal(await link.readMhdMap(() => {}), undefined, 'out-of-range slots stay unknown');
    assert.equal(await link.readMhdMap(() => {}), undefined, 'a late read cannot become the next check');
    assert.deepEqual(calls, [softwareRequest, mapRequest]);
    await assert.rejects(link.physical(0x12, 0x23, mapRequest.slice(2)), /not allowed/);
});

test('losing foreground eligibility between the two reads prevents the map request', async () => {
    const { link, calls } = fakeTasu(software(0x55), [0x63, 0]);
    await link.init();
    let checks = 0;
    await assert.rejects(link.readMhdMap(() => {
        if (++checks === 2) throw new Error('Engine left');
    }), /Engine left/);
    assert.deepEqual(calls, [softwareRequest]);
});

test('DME statuses fit between Exhaust and Max Cooling in both languages without new hit areas', async () => {
    const mhd = new Mhd({ mhdReadyAt: 0, readMhdMap: async () => 3, async adjustMhd(selector, value, beforeSend) {
        beforeSend();
        return selector === 2 ? [0x7f, 0x2f, 0x33] : null;
    } }, () => true);
    await mhd.checkMap();
    await mhd.action('mhd:2:2');
    await mhd.action('mhd:3:1');
    const display = new DisplaySettings({});
    for (const [language, labels] of [
        ['en', ['DME read', 'DME rejected 0x33', 'No DME reply']],
        ['es', ['Leído del DME', 'DME rechazó 0x33', 'DME sin respuesta']],
    ]) {
        assert.equal(display.language, language);
        const canvas = new Recorder(SCREEN.w, SCREEN.h);
        const drawn = new Map();
        const picture = { imageId: 42, w: 224, h: 104 };
        const images = [];
        canvas.image = (...args) => images.push(args);
        const text = canvas.text.bind(canvas);
        canvas.text = (label, x, y, size, tint, opts) => {
            if (!drawn.has(label)) drawn.set(label, { x, y, size, tint, width: canvas.textWidth(label, size, opts) });
            return text(label, x, y, size, tint, opts);
        };
        const targets = [];
        drawEngineStrip(canvas, mhd.view(), targets, display.language, picture);
        assert.equal(targets.length, 9);
        const exhaust = targets.find(({ id }) => id === 'mhd:2:2');
        const cooling = drawn.get(language === 'es' ? 'Enfriamiento máx.' : 'Max Cooling');
        for (const label of labels) {
            const box = drawn.get(label);
            assert(box, label);
            assert(box.x > exhaust.x + exhaust.w && box.x + box.width < cooling.x, label);
            assert(box.y - box.size > APP.y + 58 && box.y + 5 < APP.y + 126, label);
        }
        const title = drawn.get("Jomar's");
        assert.equal(drawn.has("Jomar's G80"), false);
        assert.equal(!!title, language === 'es');
        if (title) {
            const lastMap = targets.find(({ id }) => id === 'mhd:1:3');
            const exhaustLabel = drawn.get('Escape');
            assert.equal(title.tint, COLOR.engineTitle);
            assert(title.x > lastMap.x + lastMap.w);
            assert.equal(images.length, 1);
            const [[source, x, y, w, h]] = images;
            assert.equal(source, picture);
            assert.equal(x, title.x + title.width + 18);
            assert.equal(h, 64);
            assert(Math.abs(w / picture.w - h / picture.h) < 1e-9);
            assert(x + w < exhaustLabel.x);
            assert(y > APP.y + 58 && y + h < APP.y + 126);
        } else {
            assert.equal(images.length, 0);
        }
        assert.equal(display.action('settings:spanish'), true);
    }
    assert.equal(display.language, 'en');
});
