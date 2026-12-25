'use strict';

// Keep native setup and TASU calls out of both promise continuations and
// native callbacks. The binding can deadlock on re-entry. One slot per
// link plus retirement headroom, with no replay of stale requests.
function createNativeInvoker(clock = Date.now) {
    const queue = [];
    let running = false;
    function pump() {
        if (running || !queue.length) return;
        running = true;
        setImmediate(() => {
            running = false;
            const job = queue.shift();
            if (!job) return;
            const age = clock() - job.at;
            if (age < 0 || age >= job.maxAge) {
                job.reject(new Error('Native operation expired'));
                pump();
                return;
            }
            // A passive getter may wait for a remote timeout. It already
            // has a one-in-flight guard per link, so only serialize dispatch.
            running = !job.getter;
            const finish = (notify, value) => {
                if (!job.getter) { running = false; pump(); }
                notify(value);
            };
            guarded(job.operation).then(value => finish(job.resolve, value), error => finish(job.reject, error));
            if (job.getter) pump();
        });
    }
    function enqueue(operation, getter) {
        return new Promise((resolve, reject) => {
            if (queue.length >= 12) return reject(new Error('Native queue full'));
            queue.push({ operation, getter, resolve, reject, at: clock(), maxAge: getter ? 500 : 1000 });
            pump();
        });
    }
    const invoke = operation => enqueue(operation, false);
    invoke.getter = operation => enqueue(operation, true);
    invoke.discard = () => {
        for (const job of queue.splice(0)) job.reject(new Error('Widget closing'));
    };
    return invoke;
}

async function guarded(operation, timeout = 3000) {
    const deadline = setTimeout(() => process.exit(1), timeout);
    try { return await operation(); }
    finally { clearTimeout(deadline); }
}

module.exports = { createNativeInvoker, guarded };
