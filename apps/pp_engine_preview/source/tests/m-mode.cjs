'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { DEFAULT_SETTINGS, parseSettings, settingPatch, createMMode } = require('../tools/pp-data-overlays/m-mode');

function fixture(request = () => true) {
    const pending = new Map();
    const writes = [];
    const snapshots = [];
    let now = 0;
    let timerId = 0;
    const controller = createMMode(snapshot => snapshots.push(snapshot), mode => {
        writes.push(mode);
        return request(mode);
    }, {
        clock: () => now,
        setTimeout(fn, delay) { pending.set(++timerId, { at: now + delay, fn }); return timerId; },
        clearTimeout(id) { pending.delete(id); },
    });
    return {
        ...controller,
        writes,
        snapshots,
        pending,
        ready(ready = true) { controller.event({ type: 'availability', ready }); },
        setup(active, split = true) { controller.event({ type: 'setup', active, split }); },
        mode(mode) { controller.event({ type: 'mode', mode }); },
        awake(awake) { controller.event({ type: 'vehicle', awake }); },
        standard(standard) { controller.event({ type: 'cluster', standard }); },
        stall(elapsed) { now += elapsed; },
        async tick(elapsed) {
            const end = now + elapsed;
            while (pending.size) {
                const [id, { at, fn }] = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0];
                if (at > end) break;
                now = Math.max(now, at);
                pending.delete(id);
                fn();
                await Promise.resolve();
            }
            now = end;
            await Promise.resolve();
        },
    };
}

test('M Mode settings accept only known keys, modes and booleans', () => {
    assert.deepEqual(parseSettings(null), DEFAULT_SETTINGS);
    assert.deepEqual(parseSettings({ enabled: true, m1: 'track', m2: 'TRACK', unknown: 'road', bootSport: 1 }),
        { ...DEFAULT_SETTINGS, enabled: true, m1: 'track' });
    assert.equal(settingPatch('__proto__', 'road'), null);
    assert.equal(settingPatch('off', 'comfort'), null);
    assert.deepEqual(settingPatch('bootSport', false), { bootSport: false });
    const state = fixture();
    const view = state.view();
    view.settings.enabled = true;
    assert.equal(state.view().settings.enabled, false);
});

test('readiness reports identify the missing provider or reading and clear as each one returns', async () => {
    const state = fixture();
    state.configure({ enabled: true });
    for (const reason of ['power-provider', 'vehicle-condition', 'm-drive', 'm-drive-interface']) {
        state.event({ type: 'availability', ready: false, reason });
        assert.equal(state.view().reason, reason);
        assert.equal(state.snapshots.at(-1).reason, reason, 'the reason can change while still unavailable');
    }
    state.event({ type: 'availability', ready: false, reason: 'unknown-string' });
    assert.equal(state.view().reason, undefined);
    state.ready(); assert.equal(state.view().reason, 'vehicle-condition');
    state.awake(false); assert.equal(state.view().reason, 'drive-ready');
    state.awake(true); assert.equal(state.view().reason, 'setup');
    state.setup(0); assert.equal(state.view().reason, 'mode');
    state.mode('road'); assert.equal(state.view().reason, undefined);
    state.setup(1);
    await state.tick(300);
    assert.equal(state.view().status, 'requested');
    assert.equal(state.view().reason, undefined);
    state.disconnected();
    assert.equal(state.view().reason, 'worker');
    assert.equal(state.view().active, null);
    state.ready(); state.awake(true); state.mode('road'); state.setup(1);
    await state.tick(6000);
    assert.deepEqual(state.writes, ['sport'], 'restoring M1 starts a baseline');
    assert.equal(state.view().reason, undefined);
});

test('absolute setup primes a baseline, ignores pulses, and settles one confirmed change', async () => {
    const state = fixture();
    state.configure({ enabled: true, m2: 'road' });
    state.ready();
    state.event({ type: 'pulse' });
    state.event({ type: 'pulse' });
    assert.equal(state.view().capability, 'checking');
    state.setup(2);
    state.mode('road');
    state.awake(true);
    state.event({ type: 'pulse' });
    await state.tick(300);
    assert.equal(state.view().active, 2);
    assert.equal(state.view().capability, 'split');
    assert.deepEqual(state.writes, []);

    state.setup(1);
    await state.tick(299);
    state.setup(1);
    assert.deepEqual(state.writes, []);
    await state.tick(1);
    assert.deepEqual(state.writes, ['sport']);
    state.mode('sport');
    await state.tick(5000);
    assert.deepEqual(state.writes, ['sport']);
    assert.equal(state.view().status, 'ready');
    assert.equal(state.pending.size, 0);
});

test('shared and panel reports are normalized; switching reporting sources takes a new baseline', async () => {
    const state = fixture();
    state.configure({ enabled: true, m1: 'sport', m2: 'road' });
    state.ready();
    state.awake(true);
    state.event({ type: 'panel', button: 1, active: false });
    assert.equal(state.view().active, null);
    state.event({ type: 'panel', button: 2, active: false });
    state.mode('road');
    state.event({ type: 'panel', button: 1, active: true });
    assert.equal(state.view().active, 1);
    state.setup(0, false);
    state.event({ type: 'panel', button: 2, active: true });
    assert.equal(state.view().active, 0);
    assert.equal(state.view().capability, 'shared');
    await state.tick(300);
    assert.deepEqual(state.writes, []);
    state.setup(2, false);
    assert.equal(state.view().active, 1);
    await state.tick(300);
    assert.deepEqual(state.writes, ['sport']);
    state.close();
});

test('factory Track, a matching current mode, or a manual override supersede automation', async () => {
    const state = fixture();
    state.configure({ enabled: true, m1: 'sport', m2: 'track', off: 'road' });
    state.ready();
    state.awake(true);
    state.setup(0);
    state.mode('sport');
    state.setup(1);
    assert.equal(state.view().status, 'unchanged');
    state.setup(2);
    assert.equal(state.view().status, 'use-factory-track');
    state.setup(0);
    state.mode('track');
    await state.tick(5000);
    assert.deepEqual(state.writes, []);

    state.setup(1);
    await state.tick(300);
    state.mode('road');
    await state.tick(5000);
    assert.deepEqual(state.writes, ['sport']);
    assert.equal(state.view().status, 'ready');
});

test('confirmation permits only one retry and clears failure when new telemetry arrives', async () => {
    const state = fixture();
    state.configure({ enabled: true });
    state.ready();
    state.awake(true);
    state.setup(0);
    state.mode('road');
    state.setup(1);
    await state.tick(1500);
    assert.deepEqual(state.writes, ['sport', 'sport']);
    await state.tick(5000);
    assert.equal(state.view().status, 'request-failed');
    assert.equal(state.pending.size, 0);
    state.mode('sport');
    assert.equal(state.view().status, 'ready');
});

test('an expired display-mode reading or an unknown awake state cannot replay a transition', async () => {
    const unknown = fixture();
    unknown.configure({ enabled: true });
    unknown.ready();
    unknown.awake(true);
    unknown.setup(0);
    unknown.setup(1);
    await unknown.tick(2600);
    assert.deepEqual(unknown.writes, []);
    assert.equal(unknown.view().status, 'checking');
    unknown.mode('road');
    await unknown.tick(5000);
    assert.deepEqual(unknown.writes, []);
    assert.equal(unknown.view().status, 'ready');

    const noAwake = fixture();
    noAwake.configure({ enabled: true });
    noAwake.ready();
    noAwake.setup(0);
    noAwake.mode('road');
    noAwake.setup(1);
    await noAwake.tick(100);
    assert.deepEqual(noAwake.writes, []);
    noAwake.awake(true);
    await noAwake.tick(5000);
    assert.deepEqual(noAwake.writes, []);
    noAwake.setup(0);
    noAwake.setup(1);
    await noAwake.tick(300);
    assert.deepEqual(noAwake.writes, ['sport']);
});

test('a verified selection while awake can use a shortly delayed first display-mode report', async () => {
    for (const source of ['absolute', 'panel']) {
        for (const delay of [20, 600]) {
            const state = fixture();
            state.configure({ enabled: true, m1: 'sport' });
            state.ready(); state.awake(true);
            if (source === 'absolute') { state.setup(0); state.setup(1); }
            else {
                state.event({ type: 'panel', button: 1, active: false });
                state.event({ type: 'panel', button: 1, active: true });
            }
            await state.tick(delay);
            assert.deepEqual(state.writes, []);
            state.mode('road');
            await state.tick(300);
            assert.deepEqual(state.writes, ['sport'], source);
            state.mode('sport');
            await state.tick(6000);
            assert.deepEqual(state.writes, ['sport']);
        }
    }
});

test('restored selections, lost sessions and manual overrides cannot recover a delayed M mapping', async () => {
    for (const reason of ['restored', 'same mode', 'disabled', 'mapping changed', 'sleep', 'provider',
        'new selection', 'TRACK', 'manual override', 'clock rollback']) {
        const state = fixture();
        state.configure({ enabled: true, m2: 'road' });
        state.ready(); state.awake(true);
        if (reason !== 'restored') state.setup(0);
        state.setup(1);
        if (reason === 'disabled') { state.configure({ enabled: false }); state.configure({ enabled: true }); }
        if (reason === 'mapping changed') state.configure({ enabled: true, m1: 'road', m2: 'road' });
        if (reason === 'sleep') { state.awake(false); state.awake(true); state.setup(1); }
        if (reason === 'provider') { state.ready(false); state.ready(); state.awake(true); state.setup(1); }
        if (reason === 'new selection') state.setup(2);
        if (reason === 'clock rollback') state.stall(-10000);
        state.mode(reason === 'same mode' ? 'sport' : reason === 'TRACK' ? 'track' : 'road');
        if (reason === 'manual override') state.mode('track');
        await state.tick(6000);
        assert.deepEqual(state.writes, [], reason);
        state.close();
    }
});

test('failed sends are reported without retrying', async () => {
    const failed = fixture(() => Promise.reject(new Error('provider unavailable')));
    failed.configure({ enabled: true });
    failed.ready();
    failed.awake(true);
    failed.setup(0);
    failed.mode('road');
    failed.setup(1);
    await failed.tick(5000);
    assert.deepEqual(failed.writes, ['sport']);
    assert.equal(failed.view().status, 'request-failed');
});

test('disconnect, settings changes, sleep and close invalidate scheduled work', async () => {
    const state = fixture();
    state.configure({ enabled: true });
    state.ready();
    state.awake(true);
    state.setup(0);
    state.mode('road');
    state.setup(1); // A SPORT request is now due, so only invalidation keeps it from being sent.
    state.disconnected();
    assert.equal(state.view().active, null);
    assert.equal(state.view().capability, 'unavailable');
    state.ready();
    state.awake(true);
    state.setup(1);
    await state.tick(5000);
    assert.deepEqual(state.writes, []);

    state.mode('sport');
    state.setup(0);
    state.configure({ enabled: true, off: 'sport' });
    await state.tick(5000);
    assert.deepEqual(state.writes, []);
    state.mode('road');
    state.setup(1);
    state.awake(false);
    state.setup(1);
    assert.equal(state.view().active, null);
    await state.tick(5000);
    state.awake(true);
    state.setup(0);
    state.mode('road');
    state.setup(1);
    state.close();
    await state.tick(5000);
    assert.equal(state.pending.size, 0);
    assert.deepEqual(state.writes, []);
});

test('temporary provider unavailability drops the awake sample even without a worker disconnect', async () => {
    const state = fixture();
    state.configure({ enabled: true });
    state.ready();
    state.awake(true);
    state.setup(0);
    state.mode('road');
    state.setup(1);
    state.ready(false);
    state.ready(true);
    state.setup(0);
    state.mode('road');
    state.setup(1);
    await state.tick(300);
    assert.deepEqual(state.writes, []);
    state.awake(true);
    state.setup(0);
    state.setup(1);
    await state.tick(300);
    assert.deepEqual(state.writes, ['sport']);
});

test('a replacement intent waits for the old in-flight request without retrying the old command', async () => {
    let finish;
    const state = fixture(mode => mode === 'sport' ? new Promise(resolve => { finish = resolve; }) : true);
    state.configure({ enabled: true });
    state.ready();
    state.awake(true);
    state.setup(0);
    state.mode('road');
    state.setup(1);
    await state.tick(300);
    state.disconnected();
    state.ready();
    state.awake(true);
    state.setup(1);
    state.mode('sport');
    state.setup(0);
    await state.tick(300);
    assert.deepEqual(state.writes, ['sport']);
    finish(false);
    await state.tick(0);
    assert.deepEqual(state.writes, ['sport', 'road']);
    state.mode('road');
    await state.tick(5000);
    assert.deepEqual(state.writes, ['sport', 'road']);
});

test('startup Sport is independent and uses one fresh standard-view sample after a known wake', async () => {
    const state = fixture();
    state.configure({ bootSport: true });
    state.ready();
    state.awake(true);
    state.setup(0);
    state.mode('road');
    state.standard(false);
    state.standard(true);
    await state.tick(300);
    assert.deepEqual(state.writes, []);

    state.awake(false);
    state.awake(true);
    state.standard(true);
    await state.tick(50);
    state.mode('road');
    state.setup(0);
    await state.tick(300);
    assert.deepEqual(state.writes, ['sport']);
    state.mode('sport');
    state.standard(false);
    state.standard(true);
    await state.tick(5000);
    assert.deepEqual(state.writes, ['sport']);
    state.setup(1);
    state.setup(0);
    await state.tick(5000);
    assert.deepEqual(state.writes, ['sport']);
});

test('the latest M setup survives delayed feedback for a superseded ROAD press', async () => {
    for (const feedback of ['before release', 'after release', 'never', 'manual TRACK', 'factory TRACK selection']) {
        let release;
        const state = fixture((mode) => mode === 'road' ? new Promise(resolve => { release = resolve; }) : true);
        state.configure({ enabled: true, m1: 'sport', off: 'road', m2: 'track' });
        state.ready(); state.awake(true); state.mode('sport'); state.setup(1);
        state.setup(0);
        await state.tick(300);
        if (feedback === 'after release') { release(true); await state.tick(0); }
        state.setup(1); // The screen is still in SPORT while the old ROAD request settles.
        await state.tick(300);
        if (feedback === 'manual TRACK') state.mode('track');
        if (feedback === 'factory TRACK selection') state.setup(2);
        if (feedback !== 'never') state.mode('road');
        if (feedback !== 'after release') release(true);
        await state.tick(0);
        await state.tick(300);
        const corrective = feedback === 'after release' || feedback === 'before release';
        assert.deepEqual(state.writes, corrective ? ['road', 'sport'] : ['road'], feedback);
        if (corrective) state.mode('sport');
        await state.tick(6000);
        assert.equal(state.pending.size, 0);
        assert.deepEqual(state.writes, corrective ? ['road', 'sport'] : ['road'], feedback);
    }
});

test('rapid direct M1 and M2 changes restore the last selection after delayed display feedback', async () => {
    const mapping = { 1: 'sport', 2: 'road' };
    for (const first of [1, 2]) {
        const last = 3 - first;
        for (const switchAfterRelease of [false, true]) {
            let release;
            const state = fixture(mode => mode === mapping[first] ? new Promise(resolve => { release = resolve; }) : true);
            state.configure({ enabled: true, m1: mapping[1], m2: mapping[2] });
            state.ready(); state.awake(true); state.setup(0); state.mode(mapping[last]);

            state.setup(first);
            await state.tick(350);
            assert.deepEqual(state.writes, [mapping[first]]);
            if (!switchAfterRelease) state.setup(last);
            await state.tick(450); // The first native press finishes its 500 ms hold at t=800.
            release(true);
            await state.tick(50);
            if (switchAfterRelease) state.setup(last);
            assert.equal(state.view().active, last);
            assert.equal(state.view().mode, mapping[last]);
            assert.deepEqual(state.writes, [mapping[first]], 'the last setup still matches the displayed mode');

            state.mode(mapping[first]); // The first press only now reaches the display.
            await state.tick(300);
            const expected = [mapping[first], mapping[last]];
            assert.deepEqual(state.writes, expected,
                `after M${first} is superseded by M${last}, the display must return to ${mapping[last].toUpperCase()}`);
            state.mode(mapping[last]);
            await state.tick(5000);
            assert.equal(state.view().active, last);
            assert.equal(state.view().mode, mapping[last]);
            assert.deepEqual(state.writes, expected, 'the confirmed correction sends no duplicate request');
            assert.equal(state.pending.size, 0);
        }
    }
});

test('switching directly to another setup with the same pending SPORT mapping reuses its confirmation', async () => {
    const state = fixture();
    state.configure({ enabled: true, m1: 'sport', m2: 'sport' });
    state.ready(); state.awake(true); state.mode('road'); state.setup(0);
    state.setup(1);
    await state.tick(300);
    state.setup(2);
    await state.tick(400);
    assert.equal(state.view().active, 2);
    assert.deepEqual(state.writes, ['sport']);
    state.mode('sport');
    await state.tick(5000);
    assert.deepEqual(state.writes, ['sport']);
});

test('an absolute selection preserves a verified matching panel transition and cancels conflicting baselines', async () => {
    for (const absolute of [1, 2, 0]) {
        const state = fixture();
        state.configure({ enabled: true });
        state.ready(); state.awake(true); state.mode('road');
        state.event({ type: 'panel', button: 1, active: false });
        state.event({ type: 'panel', button: 1, active: true });
        await state.tick(50);
        state.setup(absolute);
        await state.tick(250);
        assert.equal(state.view().active, absolute);
        assert.deepEqual(state.writes, absolute === 1 ? ['sport'] : []);
        state.close();
    }
});

test('a physical pulse before the first panel selection must survive in the same enabled session', async () => {
    for (const interruption of ['none', 'configure', 'sleep', 'late', 'mode', 'uncorrelated']) {
        const state = fixture();
        state.configure({ enabled: true });
        state.ready(); state.awake(true); state.mode('road');
        const when = 0;
        if (interruption !== 'uncorrelated') state.event({ type: 'pulse', beforePanelAt: when });
        if (interruption === 'configure') { state.configure({ enabled: false }); state.configure({ enabled: true }); }
        if (interruption === 'sleep') { state.awake(false); state.awake(true); state.mode('road'); }
        if (interruption === 'mode') { state.mode('track'); state.mode('road'); }
        await state.tick(interruption === 'late' ? 251 : 20);
        state.event({ type: 'panel', button: 1, active: true, beforePanelAt: when, afterNeutralAt: when });
        state.event({ type: 'pulse', button: 1, afterNeutralAt: when });
        await state.tick(300);
        assert.deepEqual(state.writes, interruption === 'none' ? ['sport'] : [], interruption);
        state.close();
    }
});

test('a definitely unsent superseded press never authorizes a manual mode change', async () => {
    for (const reportFirst of [true, false]) {
        let release;
        const state = fixture(() => new Promise(resolve => { release = resolve; }));
        state.configure({ enabled: true, m1: 'sport', m2: 'road' });
        state.ready(); state.awake(true); state.mode('road'); state.setup(0);
        state.setup(1);
        await state.tick(300);
        state.setup(2);
        if (reportFirst) state.mode('sport');
        release('read-busy');
        await state.tick(0);
        if (!reportFirst) state.mode('sport');
        await state.tick(5000);
        assert.deepEqual(state.writes, ['sport']);
        assert.equal(state.view().mode, 'sport');
    }
});

test('alternating setups await one release and keep only one live timer for the latest selection', async () => {
    let release;
    const state = fixture(() => new Promise(resolve => { release = resolve; }));
    state.configure({ enabled: true, m1: 'sport', m2: 'road' });
    state.ready(); state.awake(true); state.mode('road'); state.setup(0);
    state.setup(1);
    await state.tick(300);
    for (let i = 0; i < 11; i++) {
        state.setup(i % 2 ? 1 : 2);
        await state.tick(10);
        assert.equal(state.pending.size, 1);
    }
    release(true);
    await state.tick(0);
    assert.equal(state.pending.size, 1);
    state.mode('sport');
    assert.equal(state.pending.size, 1);
    await state.tick(300);
    assert.deepEqual(state.writes, ['sport', 'road']);
    state.mode('road');
    release(true);
    await state.tick(3000);
    assert.equal(state.pending.size, 0);
    assert.deepEqual(state.writes, ['sport', 'road']);
});

test('leaving standard view or activating an M setup cancels a pending startup write', async () => {
    const state = fixture();
    state.configure({ enabled: true, bootSport: true, m1: 'track' });
    state.ready();
    for (const interruptStartup of [() => state.standard(false), () => state.standard(null), () => state.setup(1)]) {
        state.awake(false);
        state.awake(true);
        state.setup(0);
        state.mode('road');
        state.standard(false);
        state.standard(true);
        await state.tick(100);
        interruptStartup();
        await state.tick(5000);
        assert.deepEqual(state.writes, []);
    }
});

test('startup window expires and delayed timers discard writes following a long event-loop stall', async () => {
    const state = fixture();
    state.configure({ enabled: true, bootSport: true });
    state.ready();
    state.awake(false);
    state.awake(true);
    state.setup(0);
    state.mode('road');
    await state.tick(8001);
    state.standard(true);
    await state.tick(300);
    assert.deepEqual(state.writes, []);

    state.setup(1);
    state.stall(3000);
    await state.tick(0);
    assert.deepEqual(state.writes, []);
    assert.equal(state.pending.size, 0);
    state.setup(0);
    state.setup(1);
    await state.tick(300);
    state.stall(5000);
    await state.tick(0);
    assert.deepEqual(state.writes, ['sport']);
    assert.equal(state.pending.size, 0);
});

test('a late release after a clock jump cannot rearm verification or a superseding press', async () => {
    for (const superseded of [false, true]) {
        for (const jump of [60000, -60000]) {
            let release;
            const state = fixture(() => new Promise(resolve => { release = resolve; }));
            state.configure({ enabled: true, m1: 'sport', m2: 'road' });
            state.ready(); state.awake(true); state.mode('road'); state.setup(0);
            state.setup(1);
            await state.tick(300);
            if (superseded) { state.setup(2); state.mode('sport'); }
            state.stall(jump);
            release(true);
            await state.tick(0);
            assert.equal(state.pending.size, 0);
            await state.tick(5000);
            assert.deepEqual(state.writes, ['sport']);
        }
    }
});

test('a read-busy reply cannot write an obsolete mapping after state or settings change', async () => {
    const cancel = [
        ['disabled', (state) => state.configure({ enabled: false })],
        ['changed mapping', (state) => state.configure({ enabled: true, m1: 'road' })],
        ['new M2 selection', (state) => state.setup(2)],
        ['vehicle standby', (state) => state.awake(false)],
        ['provider lost', (state) => state.ready(false)],
        ['manual selection', (state) => state.mode('track')],
    ];
    for (const [reason, change] of cancel) {
        const submitted = [];
        let reading = true;
        const state = fixture((target) => {
            if (reading) return 'read-busy';
            submitted.push(target);
            return true;
        });
        state.configure({ enabled: true, m2: 'road' });
        state.ready(); state.awake(true); state.mode('road'); state.setup(0);
        state.setup(1);
        await state.tick(300);
        assert.deepEqual(state.writes, ['sport']);
        change(state);
        reading = false;
        await state.tick(3000);
        assert.deepEqual(submitted, [], reason);
        assert.equal(state.pending.size, 0, reason);
        state.close();
    }
});

test('a continuously busy native reader expires without a late write', async () => {
    let reading = true;
    const submitted = [];
    const state = fixture((target) => {
        if (reading) return 'read-busy';
        submitted.push(target);
        return true;
    });
    state.configure({ enabled: true });
    state.ready(); state.awake(true); state.mode('road'); state.setup(0);
    state.setup(1);
    await state.tick(2800); // 300 ms to settle plus the 2.5 s read-busy window.
    assert.equal(state.view().status, 'request-failed');
    assert.equal(state.pending.size, 0);
    assert.ok(state.writes.length > 1 && state.writes.length <= 26, 'retries stay bounded');
    reading = false;
    await state.tick(5000);
    assert.deepEqual(submitted, []);
    state.close();
});

// Every start of the car begins with both M setups off and the ROAD display.
test('the first M1 of a drive is a press, even when no second button signal confirms it', async () => {
    const m1 = { type: 'panel', button: 1, active: true };
    const begin = () => {
        const state = fixture();
        state.configure({ enabled: true, off: 'road' });
        state.ready(); state.awake(true); state.mode('road');
        return state;
    };
    const drive = async (state, wait) => { await state.tick(wait); state.event(m1); await state.tick(300); };
    const press = async (state) => { state.mode('sport'); await state.tick(3000); };

    const cold = begin();
    await drive(cold, 2000);
    assert.deepEqual(cold.writes, ['sport'], 'after the head unit booted');
    await press(cold);

    for (const lost of ['parked', 'provider', 'worker', 'slept']) {
        cold.writes.length = 0;
        if (lost !== 'slept') cold.awake(false);
        if (lost === 'provider') cold.ready(false);
        if (lost === 'worker') cold.disconnected();
        if (lost === 'slept') cold.disconnected(true);
        await cold.tick(8 * 3600 * 1000);
        cold.ready(); cold.awake(true); cold.mode('road');
        await drive(cold, 2000);
        assert.deepEqual(cold.writes, ['sport'], 'the next start: ' + lost);
        await press(cold);
    }

    const late = begin();
    await late.tick(5000);
    late.disconnected(); late.ready(); late.awake(true); late.mode('road');
    late.event(m1);
    await late.tick(300);
    assert.deepEqual(late.writes, ['sport'], 'a press during a gap in the connection');
});

test('an M1 left over from the last drive or lost in this one is not a press', async () => {
    const m1 = { type: 'panel', button: 1, active: true };
    const state = fixture();
    state.configure({ enabled: true });
    state.ready(); state.awake(true); state.mode('road');
    await state.tick(500);
    state.event(m1);
    await state.tick(5000);
    assert.deepEqual(state.writes, [], 'reported at once after the start');
    for (const slept of [undefined, false]) {
        state.disconnected(slept);
        state.ready(); state.awake(true); state.mode('road');
        await state.tick(5000);
        state.event(m1);
        await state.tick(5000);
        assert.deepEqual(state.writes, [], 'the same drive after a reconnect');
    }
    state.awake(false); state.awake(true); state.mode('road');
    state.event(m1);
    await state.tick(5000);
    assert.deepEqual(state.writes, [], 'M1 was on when the car was parked');

    state.event({ type: 'panel', button: 1, active: false });
    state.event({ type: 'panel', button: 2, active: false });
    await state.tick(5000);
    state.awake(false); state.awake(true); state.mode('road');
    state.event(m1);
    await state.tick(300);
    assert.deepEqual(state.writes, ['sport'], 'parked with M1 off, so even an early M1 is new');
});

test('the log says why a first M1 press did or did not request its mode', async () => {
    async function press({ late = 0, request = () => Promise.resolve(true), after = [], neutral = true } = {}) {
        let now = 0;
        const jobs = new Map(), lines = [];
        let id = 0;
        const state = createMMode(() => {}, request, { clock: () => now, log: line => lines.push(line),
            setTimeout(fn, delay) { jobs.set(++id, { at: now + delay, fn }); return id; },
            clearTimeout(key) { jobs.delete(key); } });
        state.configure({ enabled: true });
        for (const event of [{ type: 'availability', ready: true }, { type: 'vehicle', awake: true }, { type: 'mode', mode: 'road' }]) state.event(event);
        now = late;
        state.event({ type: 'panel', button: 1, active: true, afterNeutralAt: neutral ? 0 : undefined });
        state.event({ type: 'pulse', button: 1, afterNeutralAt: 0 });
        for (let i = 0; i < 10 && jobs.size; i++) {
            const [key, job] = [...jobs.entries()].sort((a, b) => a[1].at - b[1].at)[0];
            jobs.delete(key);
            now = job.at;
            job.fn();
            await new Promise(setImmediate);
            for (const event of after.splice(0)) state.event(event);
        }
        return lines;
    }
    assert.deepEqual(await press({ after: [{ type: 'mode', mode: 'sport' }] }), ['requesting sport', 'sport confirmed']);
    assert.deepEqual(await press({ late: 260 }), ['first M1 press arrived 260 ms late, used as the starting state']);
    assert.deepEqual(await press({ neutral: false }), ['M1 was already selected 0 ms after the start, used as the starting state']);
    assert.deepEqual(await press({ request: () => Promise.reject(new Error('timed out')) }),
        ['requesting sport', 'sport request failed: timed out']);
});

test('M Mode logging is bounded', () => {
    const lines = [];
    const state = createMMode(() => {}, () => true, { log: line => lines.push(line) });
    state.configure({ enabled: true });
    for (let i = 0; i < 500; i++) {
        state.event({ type: 'availability', ready: false });
        state.event({ type: 'availability', ready: true });
        state.event({ type: 'vehicle', awake: true });
        state.event({ type: 'mode', mode: 'road' });
        state.event({ type: 'panel', button: 1 + i % 2, active: true });
    }
    state.close();
    assert.equal(lines.length, 100);
});
