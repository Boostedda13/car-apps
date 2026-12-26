'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Telemetry, readings } = require('../src/telemetry');

const VEHICLE = 'de.bmw.infotainment.vehicle.Vehicle2';
const CDS = 'de.bmw.infotainment.vehicle.CDS';
const speed = (value) => ({ speedVehicleCentreOfGravity: value });
const crankshaft = (value) => ({ actualValueRPMEngineCrankshaft: value });
const turn = () => new Promise(setImmediate);

test('Simulate samples the typed speed getter after a cold connection, without waiting for gear or RPM', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    let connectVehicle;
    let response = speed(0);
    const proxy = { statusCarSpeed2: { getValue() {
        if (response instanceof Error) throw response;
        return response;
    } } };
    const seen = [];
    const telemetry = new Telemetry((service) => service === VEHICLE ?
        new Promise((resolve) => { connectVehicle = resolve; }) : Promise.resolve({}), (raw, now) => {
        const state = telemetry.shiftPreviewState(true, now);
        seen.push({ state, speed: readings(raw, 'engine').speed });
    });
    const current = (now = Date.now()) => telemetry.shiftPreviewState(true, now);
    const advance = async (ms = 100) => { t.mock.timers.tick(ms); await turn(); };
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    assert.equal(seen[0].state.stationary, null);
    // The live proxy becomes available after the two-second sample freshness window.
    await advance(2500);
    connectVehicle(proxy);
    await turn();
    assert.equal(current().stationary, true, 'the getter actually ran after the slow connect');
    await advance();
    assert.equal(seen.at(-1).state.stationary, true);
    assert.equal(seen.at(-1).state.rpm, null);
    assert.equal(seen.at(-1).speed, '0 km/h');
    assert.equal(current(Date.now() + 2001).stationary, null);
    assert.equal(current(Date.now() - 1).stationary, null);
    for (const [sample, expected] of [
        [speed(1), false], [speed(64), false], [speed(65534), false], [speed(65535), null],
        [speed(-1), null], [speed(0.5), null], [speed('0'), null], [0, null], [null, null], [{}, null],
        [speed(0), true], [Error('speed unavailable'), null],
    ]) {
        response = sample;
        await advance();
        assert.equal(current().stationary, expected);
    }
});

test('Engine provides fresh CDS crankshaft RPM without speed or selector and drops failed or malformed reads', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    let connectCds;
    let reply = crankshaft(24001);
    const getter = { getValue() { if (reply instanceof Error) throw reply; return reply; } };
    const proxy = { statusEngineSpeed2: getter };
    const telemetry = new Telemetry((service) => service === CDS
        ? new Promise((resolve) => { connectCds = resolve; }) : Promise.resolve({}), (_, now) => telemetry.shiftPreviewState(true, now));
    const current = (now = Date.now()) => telemetry.shiftPreviewState(true, now);
    const advance = async (ms = 100) => { t.mock.timers.tick(ms); await turn(); };
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    assert.equal(current().rpm, null);
    await advance(2500);
    connectCds(proxy);
    await turn();
    assert.equal(current().rpm, 6000.25);
    assert.equal(current().stationary, null);
    assert.equal(current(Date.now() + 2000).rpm, 6000.25);
    assert.equal(current(Date.now() + 2001).rpm, null);
    assert.equal(current(Date.now() - 1).rpm, null);
    for (const [sample, expected] of [
        [crankshaft(28800), 7200], [crankshaft(0), 0], [crankshaft(65534), 16383.5],
        [crankshaft(65535), null], [crankshaft(65536), null], [crankshaft(-1), null],
        [crankshaft(1.5), null], [crankshaft('28800'), null], [{}, null], [0, null], [null, null],
        [crankshaft(28000), 7000], [Error('CDS disconnected'), null], [crankshaft(24004), 6001],
    ]) {
        reply = sample;
        await advance();
        assert.equal(current().rpm, expected);
    }
    delete proxy.statusEngineSpeed2;
    await advance();
    assert.equal(current().rpm, null, 'a disconnected getter cannot reuse its last high reading');
    proxy.statusEngineSpeed2 = getter;
    await advance();
    assert.equal(current().rpm, 6001);
});

test('a late RPM getter cannot furnish another Engine visit or refresh itself after expiry', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 50000 });
    let resolveRpm;
    const telemetry = new Telemetry(async (service) => service === CDS ? {
        statusEngineSpeed2: { getValue: () => new Promise((resolve) => { resolveRpm = resolve; }) },
    } : {}, (_, now) => telemetry.shiftPreviewState(true, now));
    const current = () => telemetry.shiftPreviewState(true, Date.now());
    const advance = async (ms = 100) => { t.mock.timers.tick(ms); await turn(); };
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    await turn();
    await advance(2500);
    resolveRpm(crankshaft(28000));
    await turn();
    assert.equal(current().rpm, null);

    await advance();
    const previous = resolveRpm;
    telemetry.show('settings');
    assert.equal(current(), null);
    telemetry.show('engine');
    previous(crankshaft(29000));
    await turn();
    assert.equal(current().rpm, null);
    await advance();
    resolveRpm(crankshaft(24002));
    await turn();
    assert.equal(current().rpm, 6000.5);
    telemetry.shiftPreviewState(false, Date.now());
    assert.equal(current().rpm, null, 'activation requires a new current-visit RPM sample');
    telemetry.hide();
    assert.equal(current(), null);
});

test('a pending speed read cannot qualify a different Engine visit or keep an expired sample alive', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 20000 });
    let resolveSpeed;
    let pending = false;
    let enabled = true;
    const telemetry = new Telemetry(async (service) => service !== VEHICLE ? {} : {
        statusCarSpeed2: { getValue() {
            return pending ? new Promise((resolve) => { resolveSpeed = resolve; }) : speed(0);
        } },
    }, (_, now) => telemetry.shiftPreviewState(enabled, now));
    const current = () => telemetry.shiftPreviewState(enabled, Date.now());
    const advance = async (ms = 100) => { t.mock.timers.tick(ms); await turn(); };
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    await turn();
    assert.equal(current().stationary, true);
    pending = true;
    await advance();
    await advance(2100);
    assert.equal(current().stationary, null, 'a getter in progress cannot refresh the prior zero');
    resolveSpeed(speed(0));
    await turn();
    assert.equal(current().stationary, null, 'an already expired getter response cannot qualify playback');

    await advance();
    const old = resolveSpeed;
    telemetry.show('settings');
    assert.equal(current(), null);
    telemetry.show('engine');
    old(speed(0));
    await turn();
    assert.equal(current().stationary, null, 'a prior Engine visit cannot populate a new visit');
    pending = false;
    await advance();
    assert.equal(current().stationary, true);
    enabled = false;
    assert.equal(current(), null);
    enabled = true;
    assert.equal(current().stationary, null, 'reactivation requires another real speed getter');
});

test('selected widgets accelerate the one foreground timer without changing fault timing or surviving hide', t => {
    t.mock.timers.enable({apis:['setInterval','Date'],now:10000});
    let count=0;
    const telemetry=new Telemetry(async()=>({}),()=>count++);
    telemetry.show('settings');
    for (let i=0;i<20;i++) telemetry.setWidgetActive(true);
    t.mock.timers.tick(1000);
    assert.equal(count,6);
    telemetry.setWidgetActive(false);
    t.mock.timers.tick(1000);
    assert.equal(count,8);
    telemetry.show('faults');
    telemetry.setWidgetActive(true);
    t.mock.timers.tick(1000);
    assert.equal(count,11);
    telemetry.hide();
    t.mock.timers.tick(1000);
    assert.equal(count,11);
});

test('a slow reading does not hold back another one from the same service', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
    let connects = 0, rpmReads = 0, temperatureReads = 0, finish;
    const proxy = {
        statusEngineSpeed2: { async getValue() { rpmReads++; return crankshaft(12000); } },
        statusEngineTemperature: { getValue() { temperatureReads++; return new Promise((resolve) => { finish = resolve; }); } },
    };
    const telemetry = new Telemetry((service) => { if (service === CDS) connects++; return Promise.resolve(service === CDS ? proxy : {}); }, () => {});
    t.after(() => telemetry.hide());
    telemetry.show('engine');
    for (let i = 0; i < 20; i++) { await turn(); t.mock.timers.tick(100); }
    await turn();
    assert.equal(connects, 1);
    assert.equal(temperatureReads, 1, 'the unanswered reading is not asked again');
    assert(rpmReads >= 18, rpmReads + ' RPM reads in two seconds');
    finish({ temperatureEngineOilDrive: 140, temperatureEngineDrive: 138 });
    await turn();
    t.mock.timers.tick(100);
    await turn();
    assert.equal(temperatureReads, 2);
});
