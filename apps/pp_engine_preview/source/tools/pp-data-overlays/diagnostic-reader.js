'use strict';

// On-demand process. IPC carries only passive samples and a short lease.
// No socket listener, user-supplied request bytes or persistent service.
const { createIntake, TASU, TASU_SPEC } = require('./widget-intake');
const { READS } = require('../../package/data/cluster-signals');
const { generateConfigs, loadDatabase } = require('./navigation-worker');
const { guarded, createNativeInvoker } = require('./native-invoke');

const STARTUP_MS = 15000;

// Finish the slow firmware work before the lease watchdog starts. Loading
// BMW's generator blocks this process, sometimes longer than a whole lease.
async function tasuConfig(installed) {
    console.info('PP DATA Diagnostics: ' + (installed ? 'using installed' : 'generating') + ' TASU schema');
    if (installed) return installed;
    const configs = await generateConfigs(await loadDatabase(), { [TASU]: TASU_SPEC });
    return configs && configs[TASU] || null;
}

function run(channel, intake, clock, finish) {
    let ended = false, sending = false, last = clock(), checked = last, lease;
    const timer = setInterval(() => {
        const now = clock(), gap = now - checked;
        checked = now;
        // After a native stall or a clock step, timers run before the queued
        // leases. Read those first. Expired leases still block every request.
        if (gap < 0 || gap > 1000) last = now;
        else if (now - last > 1500) close('lease stopped');
    }, 500);
    function close(reason) {
        if (ended) return;
        ended = true;
        if (reason) console.warn('PP DATA Diagnostics closed: ' + reason);
        clearInterval(timer);
        intake.allow(0);
        finish();
    }
    channel.once('disconnect', () => close());
    channel.once('SIGTERM', () => close());
    channel.on('message', m => {
        const now = clock();
        if (ended || !m || !Object.prototype.hasOwnProperty.call(READS, m.view) || !Number.isFinite(m.until) ||
            m.until <= now || m.until - now > 1000 || !channel.connected) return;
        last = now;
        lease = m;
        intake.setView(m.view);
        intake.allow(m.until);
        answer(now);
    });
    // Pass a new reading on at once instead of holding it for the owner's next message.
    intake.onReading = () => {
        const now = clock();
        if (!ended && lease && now < lease.until && lease.until - now <= 1000 && channel.connected) answer(now, true);
    };
    function answer(now, fresh) {
        const data = { at: now, view: lease.view, rpm: lease.rpm, rpmAt: lease.rpmAt, outside: lease.outside };
        if (fresh) data.fresh = true;
        intake.sample(data);
        if (sending) return;
        sending = true;
        channel.send(data, error => { sending = false; if (error) close('IPC failed'); });
    }
}

if (require.main === module) {
    if (!process.connected) process.exit(1);
    const invoke = createNativeInvoker();
    const installed = new Promise(resolve => {
        const timeout = setTimeout(() => finish(null), 1500);
        function finish(config) {
            clearTimeout(timeout);
            process.removeListener('message', receive);
            resolve(config);
        }
        function receive(message) {
            if (message && Object.prototype.hasOwnProperty.call(message, 'installedTasu')) finish(message.installedTasu);
        }
        process.on('message', receive);
    });
    guarded(async () => {
        return tasuConfig(await installed).catch(error => {
            console.warn('PP DATA Diagnostics TASU schema: ' + error.message);
            return null;
        });
    }, STARTUP_MS).then(config => {
        if (!process.connected) return process.exit(0);
        // Stay up to explain a missing schema, then let the owner start afresh.
        if (!config) setTimeout(() => process.exit(1), 60000);
        const intake = createIntake(config, require('/usr/lib/someip.node'), Date.now, invoke);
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
