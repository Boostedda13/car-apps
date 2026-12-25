'use strict';

// On-demand process. IPC carries only passive samples and a short lease.
// No socket listener, user-supplied request bytes or persistent service.
const { createIntake } = require('./widget-intake');
const { generateConfigs, loadDatabase } = require('./navigation-worker');
const { guarded, createNativeInvoker } = require('./native-invoke');

function run(channel, intake, clock, finish) {
    let ended = false, sending = false, last = clock();
    const timer = setInterval(() => {
        const age = clock() - last;
        if (age < 0 || age > 1500) close();
    }, 500);
    function close() {
        if (ended) return;
        ended = true;
        clearInterval(timer);
        intake.allow(0);
        finish();
    }
    channel.once('disconnect', close);
    channel.once('SIGTERM', close);
    channel.on('message', m => {
        const now = clock();
        if (ended || !m || typeof m.fuel !== 'boolean' || !Number.isFinite(m.until) ||
            m.until <= now || m.until - now > 1000 || !channel.connected) return;
        last = now;
        intake.setFuel(m.fuel);
        intake.allow(m.until);
        const data = { at: now, fuel: m.fuel, rpm: m.rpm, rpmAt: m.rpmAt, outside: m.outside };
        intake.sample(data);
        if (sending) return;
        sending = true;
        channel.send(data, error => { sending = false; if (error) close(); });
    });
}

if (require.main === module) {
    if (!process.connected) process.exit(1);
    const invoke = createNativeInvoker();
    guarded(loadDatabase, 10000).then(db => {
        if (!process.connected) return process.exit(0);
        const intake = createIntake(db, require('/usr/lib/someip.node'), generateConfigs, Date.now, invoke);
        run(process, intake, Date.now, () => {
            invoke.discard();
            guarded(() => intake.close(), 1000).then(() => process.exit(0), () => process.exit(1));
        });
    }).catch(error => {
        console.warn('PP DATA Diagnostics startup:', error.message);
        process.exit(1);
    });
}
module.exports = { run };
