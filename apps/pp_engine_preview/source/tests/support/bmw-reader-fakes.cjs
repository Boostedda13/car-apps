'use strict';

// Preload for the real diagnostic-reader process. Replaces only BMW's files:
// the interface database, MainApp's generator bundle and the native binding.
// PP_GENERATOR_MS blocks the event loop the way loading the real bundle can.
// The value "missing" leaves the firmware without a generator.
const fs = require('fs');
const Module = require('module');

const NAME = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const readFile = fs.readFile;
fs.readFile = function (file, options, callback) {
    const name = String(file).replace(/\\/g, '/');
    if (name === '/etc/oap/someip/someip-interfaces.json') return setImmediate(callback, null, '{}');
    if (name.startsWith('/usr/lib/oap-mainapp21/')) {
        if (!name.endsWith('/AppManagement.bundle.js') || process.env.PP_GENERATOR_MS === 'missing') return setImmediate(callback, new Error('missing'));
        return setImmediate(callback, null, `(function () { return function () {
            const end = Date.now() + ${Number(process.env.PP_GENERATOR_MS) || 0};
            while (Date.now() < end);
            return { generate: () => ({ '${NAME}': { serviceId: 0xf8a6, methods: { sendTasuRequest: {} } } }) };
        }; })({"someip-interfaces-generator/IFConfigGenerator":1},{},[1])`);
    }
    return readFile.apply(fs, arguments);
};

const load = Module._load;
Module._load = function (request) {
    if (request !== '/usr/lib/someip.node') return load.apply(this, arguments);
    let receive;
    return { buildProxy: async () => ({
        async init() {}, shutdown() {}, isAvailable: () => true,
        subscribeToAvailability(callback) { callback(true); },
        subscribe(listener) { receive = listener.onReceive; },
        callMethod(name, request) {
            const reply = [request.serviceID + 0x40];
            const data = request.udsData;
            if (request.serviceID === 1) reply.push(data[0], 13, 72);
            else for (let i = 0; i < data.length; i += 2) reply.push(data[i], data[i + 1], ...(data[i] === 0x55 ? [2] : [100, 0]));
            setTimeout(() => receive({ errorCode: 0,
                udsResponse: Buffer.from([0xf0, 0xf2, 0x71, 1, 15, 11, 0x12, 0, reply.length].concat(reply)) }), 10);
            return 0;
        },
    }) };
};
