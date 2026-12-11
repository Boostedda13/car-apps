'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const GRABBER = '/usr/bin/winston-grabber';
const CAPTURE_MS = 8000;
const FRAME_BYTES = 2880 * 960 * 4;
const STOCK_USER = 'os_7011';
const STOCK_GROUP = 'mgu_wayland';

// Winston's file plugin opens a named destination. The system shell sets a hard
// file limit before exec. POSIX ulimit -f uses units of 512 bytes.
function startGrabber(filename, program = GRABBER, detached = false) {
    const blocks = String(FRAME_BYTES / 512);
    return spawn('/bin/sh', ['-c', 'ulimit -c 0 && ulimit -f "$1" || exit 74\nshift\nexec "$@"',
        'pp-seat-frame', blocks, program, '--screen=center', '--num-frames=1', '--pipeline=rgb,file', filename], {
        detached, stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/wayland', WAYLAND_DISPLAY: 'wayland-0', POSIXLY_CORRECT: '1' },
    });
}

function prepareWriter(filename, uid) {
    const directory = path.dirname(filename);
    const file = fs.fstatSync(3);
    const named = fs.lstatSync(filename);
    const parent = fs.lstatSync(directory);
    if (!named.isFile() || named.dev !== file.dev || named.ino !== file.ino || file.nlink !== 1 ||
        file.uid !== 0 || (file.mode & 0o077) || !parent.isDirectory() || parent.uid !== 0 ||
        (parent.mode & 0o077)) throw new Error('Invalid capture destination');
    // Give only the factory identity access. It can reopen the exact regular
    // file by name. PP retains its own descriptor and owns the enclosing /run directory.
    fs.fchownSync(3, uid, process.getgid());
    fs.fchmodSync(3, 0o600);
    fs.chownSync(directory, uid, process.getgid());
    fs.chmodSync(directory, 0o500);
}

// Run in a short-lived child so both BMW vehicle IPC and PP's main service keep
// their existing identity. The writer receives the same groups as BMW's grabber.
function runStock(filename) {
    let uid;
    try {
        process.initgroups(STOCK_USER, STOCK_GROUP);
        process.setgid(STOCK_GROUP);
        process.seteuid(STOCK_USER);
        uid = process.geteuid();
        process.seteuid(0);
    } catch (error) { process.exitCode = 67; return; }
    try { prepareWriter(filename, uid); }
    catch (error) { process.exitCode = 74; return; }
    try { process.setuid(STOCK_USER); }
    catch (error) { process.exitCode = 67; return; }
    fs.closeSync(3);
    const grabber = startGrabber(filename);
    grabber.on('error', () => { process.exitCode = 69; });
    grabber.on('exit', (code, signal) => {
        if (signal === 'SIGXFSZ') process.exitCode = 65;
        else if (code === 127 || code === 74) process.exitCode = code;
        else process.exitCode = code || signal ? 69 : 0;
    });
}

function launchStock(filename, fd) {
    // A separate process group allows a cancelled or timed-out capture to stop
    // the helper and the native grabber together, including before exec.
    return spawn(process.execPath, [__filename, filename], {
        detached: true, stdio: ['ignore', 'ignore', 'ignore', fd],
    });
}

function failure(code, message) {
    return Object.assign(new Error(message), { code });
}

function requestSeatFrame(filename, fd, stillValid, launch = launchStock, timeoutMs = CAPTURE_MS) {
    return new Promise((resolve, reject) => {
        const changed = () => failure('SEAT_CAPTURE_CHANGED', 'Seat display changed');
        const unavailable = () => failure('SEAT_CAPTURE_UNAVAILABLE', 'Center display capture is unavailable');
        if (!stillValid()) { reject(changed()); return; }
        let child;
        try { child = launch(filename, fd); } catch (error) { reject(unavailable()); return; }
        let finished = false;
        const timer = setTimeout(() => finish(failure('SEAT_CAPTURE_TIMEOUT', 'Center display capture timed out')), timeoutMs);
        const guard = setInterval(() => { if (!stillValid()) finish(changed()); }, 80);
        function finish(error) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            clearInterval(guard);
            if (error && child.pid) {
                try { process.kill(-child.pid, 'SIGKILL'); } catch (ignored) { /* Already exited. */ }
            }
            if (error) reject(error);
            else resolve();
        }
        child.once('error', () => finish(unavailable()));
        child.once('exit', (code, signal) => {
            if (!stillValid()) finish(changed());
            else if (code === 67) finish(failure('SEAT_CAPTURE_IDENTITY', 'BMW display capture account is unavailable'));
            else if (code === 127) finish(failure('SEAT_CAPTURE_TOOL_MISSING', 'BMW screen capture tool is missing'));
            else if (code === 65 || signal === 'SIGXFSZ') finish(failure('SEAT_CAPTURE_LAYOUT', 'Center display layout is unsupported'));
            else if (code === 74) finish(failure('SEAT_CAPTURE_STORAGE', 'Temporary display storage is unavailable'));
            else if (code || signal) finish(unavailable());
            else finish();
        });
    });
}

if (require.main === module) {
    try { runStock(process.argv[2]); }
    catch (error) { process.exitCode = 69; }
}

module.exports = { requestSeatFrame, startGrabber };
