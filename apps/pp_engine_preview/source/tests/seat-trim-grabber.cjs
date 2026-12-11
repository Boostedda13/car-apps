'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requestSeatFrame, startGrabber } = require('../tools/pp-data-overlays/seat-trim-grabber');
const test = require('node:test');

const frameBytes = 2880 * 960 * 4;

function setup(t, script) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-native-capture-'));
    const filename = path.join(dir, 'frame.bgra');
    const fd = fs.openSync(filename, 'wx+', 0o600);
    const program = path.join(dir, 'grabber');
    fs.writeFileSync(program, '#!' + process.execPath + '\n' + script, { mode: 0o700 });
    t.after(() => { fs.closeSync(fd); fs.rmSync(dir, { recursive: true }); });
    const launch = (output, input) => {
        assert.equal(input, fd);
        assert.equal(output, filename);
        return startGrabber(output, program, true);
    };
    return { filename, fd, launch };
}

test('stock adapter requests one native raw frame by its regular pathname and enforces the kernel write limit', async t => {
    const { filename, fd, launch } = setup(t, `
        const fs = require('fs');
        const args = process.argv.slice(2);
        if (args.length !== 4 || args[0] !== '--screen=center' || args[1] !== '--num-frames=1' ||
            args[2] !== '--pipeline=rgb,file' || !fs.statSync(args[3]).isFile()) process.exit(19);
        if (process.env.XDG_RUNTIME_DIR !== '/run/wayland' || process.env.WAYLAND_DISPLAY !== 'wayland-0') process.exit(20);
        const rlimit = fs.readFileSync('/proc/self/limits', 'utf8').match(/Max file size\\s+(\\d+)\\s+(\\d+)/);
        if (!rlimit || Number(rlimit[1]) !== ${frameBytes} || Number(rlimit[2]) !== ${frameBytes}) process.exit(21);
        fs.writeFileSync(args[3], Buffer.alloc(${frameBytes}, 73));
    `);
    await requestSeatFrame(filename, fd, () => true, launch);
    assert.equal(fs.fstatSync(fd).size, frameBytes);
    const last = Buffer.alloc(1);
    assert.equal(fs.readSync(fd, last, 0, 1, frameBytes - 1), 1);
    assert.equal(last[0], 73);
});

test('an oversized output cannot exceed one raw frame or report a successful acquisition', async t => {
    const { filename, fd, launch } = setup(t, `
        const fs = require('fs');
        try { fs.writeFileSync(process.argv[5], Buffer.alloc(${frameBytes} + 32768)); }
        catch (err) { process.exit(err.code === 'EFBIG' ? 65 : 1); }
    `);
    await assert.rejects(requestSeatFrame(filename, fd, () => true, launch), { code: 'SEAT_CAPTURE_LAYOUT' });
    assert.equal(fs.fstatSync(fd).size, frameBytes);
});

test('a stalled or cancelled capture kills the entire grabber group and does not retain the output', async t => {
    const marker = path.join(os.tmpdir(), 'pp-marker-' + process.pid + '-' + Date.now());
    t.after(() => fs.rmSync(marker, { force: true }));
    const { filename, fd, launch } = setup(t, `
        require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(
            'setTimeout(() => require("fs").writeFileSync(' + JSON.stringify(marker) + ', "late"), 800)')}], { stdio: 'ignore' });
        setInterval(() => {}, 10000);
    `);
    await assert.rejects(requestSeatFrame(filename, fd, () => true, launch, 300), { code: 'SEAT_CAPTURE_TIMEOUT' });
    let allowed = true;
    const cancelled = requestSeatFrame(filename, fd, () => allowed, launch);
    const change = setTimeout(() => { allowed = false; }, 300);
    try { await assert.rejects(cancelled, { code: 'SEAT_CAPTURE_CHANGED' }); }
    finally { clearTimeout(change); }
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(fs.existsSync(marker), false, 'a descendant must not outlive either request');
});

test('invalid state prevents launch and a failing grabber reports unavailable', async t => {
    const { filename, fd, launch } = setup(t, 'process.exit(1);');
    let calls = 0;
    await assert.rejects(requestSeatFrame(filename, fd, () => false, () => { calls++; }), { code: 'SEAT_CAPTURE_CHANGED' });
    assert.equal(calls, 0);
    await assert.rejects(requestSeatFrame(filename, fd, () => true, launch), { code: 'SEAT_CAPTURE_UNAVAILABLE' });
});

test('setup distinguishes an unavailable capture account from an absent BMW grabber', async t => {
    const { filename, fd, launch } = setup(t, 'process.exit(67);');
    await assert.rejects(requestSeatFrame(filename, fd, () => true, launch), { code: 'SEAT_CAPTURE_IDENTITY' });
    const absent = path.join(path.dirname(filename), 'no-such-grabber');
    await assert.rejects(requestSeatFrame(filename, fd, () => true, file => startGrabber(file, absent, true)),
        { code: 'SEAT_CAPTURE_TOOL_MISSING' });
});
