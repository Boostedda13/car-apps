'use strict';

const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const DATABASE = '/etc/oap/someip/someip-interfaces.json';
const MAIN = '/usr/lib/oap-mainapp21/';
const INTERFACES = {
    control: { name: 'HMIControl2', service: 0xb0a5, major: 1, method: 4, instance: 1 },
    context: { name: 'HMIContext2', service: 0xb0a4, major: 1, getter: 3, instance: 1 },
    start: { name: 'AppStart', service: 0xf9ca, major: 0, method: 1, instance: 128 },
};
const paths = [
    'src/AppManagement/AppManagement',
    'src-gen/AppManagement/AppManagement',
    'src-gen/AppManagement',
    'src/AppManagement',
];
const manifestPaths = ['src-gen/someip', 'src/someip'];
const read = promisify(fs.readFile);

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const keyOf = (name) => name.replace(/[^a-z0-9]/gi, '').toLowerCase();
const pair = (value) => {
    const result = Object.create(null);
    if (object(value)) Object.keys(value).forEach((key) => { result[keyOf(key)] = value[key]; });
    return result;
};
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const id = (value) => Number.isInteger(value) && value >= 0 && value <= 0x7fffffff;
const appId = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value);

function tick(fn) {
    return new Promise((resolve, reject) => setImmediate(() => Promise.resolve().then(fn).then(resolve, reject)));
}

function currentAddress(value) {
    const record = pair(value);
    const wrapped = pair(record.value);
    const context = pair(record.graphicalcontext || wrapped.graphicalcontext || record.value || value);
    const visual = pair(context.visualcontext || context.visiblecontext || context);
    if (!id(visual.stateid) || !id(visual.appletid)) throw new Error('Unsupported graphical context');
    return { state: visual.stateid, applet: visual.appletid };
}

function members(definition, types, depth) {
    if (depth > 12 || !definition) throw new Error('Missing HMI method input schema');
    if (typeof definition === 'string') {
        const type = types[definition];
        if (type && type.extends) {
            return members(type.extends, types, depth + 1).concat(members(type.members, types, depth + 1));
        }
        return members(type, types, depth + 1);
    }
    if (Array.isArray(definition)) return definition.map((param) => [param && (param.name || param.n), param]);
    if (object(definition)) {
        const nested = definition.members || definition.dataRef || definition.parameters || definition.arguments ||
            (definition.t === 'Struct' && definition.e) || (definition.type && own(types, definition.type) && definition.type);
        if (nested) return members(nested, types, depth + 1);
        return Object.keys(definition).map((name) => [name, definition[name]]);
    }
    throw new Error('Unsupported HMI method input schema');
}

function checkName(name) {
    if (typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) ||
        ['constructor', 'prototype'].includes(name.toLowerCase())) throw new Error('Invalid HMI parameter');
}

function scalar(definition, types, value) {
    const descriptor = typeof definition === 'string' ? types[definition] : definition;
    if (descriptor && descriptor.t === 'UInt32' && value === -1) return 0xffffffff;
    if (!descriptor || descriptor.t !== 'Enum') return value;
    const name = Object.keys(descriptor.e || {}).find((item) => descriptor.e[item] === value);
    if (!name) throw new Error('iDrive method has no enum value for ' + value);
    return name;
}

function wireArguments(schema, target, builder) {
    const open = builder === openArguments;
    if (open ? (!target || !id(target.state) || !id(target.applet)) : !appId(target)) throw new Error('Invalid destination');
    const values = open ? [3, target.state, target.applet, 0, 0, -1] : [target, 0];
    // Only map unnamed fields when the generated layout matches the native method's wire order and widths.
    const expected = open ? [1, 4, 4, 4, 4, 4] : ['utf8', 4];
    let next = 0;
    function walk(struct) {
        if (!struct || struct.t !== 'Struct' || !Array.isArray(struct.e)) throw new Error('Unsupported native HMI schema');
        const result = {};
        for (const field of struct.e) {
            checkName(field.n);
            if (field.t === 'Struct') result[field.n] = walk(field);
            else {
                const width = field.t === 'Enum' ? (field.w || 4) :
                    /^(?:U?Int)8$/.test(field.t) ? 1 : /^(?:U?Int)32$/.test(field.t) ? 4 : field.t === 'Utf8D' ? 'utf8' : null;
                if (width !== expected[next] || (field.bw !== undefined && field.bw !== width * 8)) {
                    throw new Error('Unexpected native HMI field width');
                }
                result[field.n] = scalar(field, {}, values[next++]);
            }
        }
        return result;
    }
    const result = walk(schema);
    if (next !== values.length) throw new Error('Incomplete native HMI layout');
    return result;
}

function openArguments(signature, types, target) {
    if (!target || !id(target.state) || !id(target.applet)) throw new Error('Invalid destination');
    const fields = {
        initiator: [3, 'initiator'], requestinitiator: [3, 'initiator'],
        listindex: [-1, 'list'], focusapplet: [0, 'focusApplet'], focusedapplet: [0, 'focusApplet'],
        focusappletid: [0, 'focusApplet'], focusedappletid: [0, 'focusApplet'],
        state: [target.state, 'state'], stateid: [target.state, 'state'],
        applet: [target.applet, 'applet'], appletid: [target.applet, 'applet'],
    };
    const used = new Set();
    function build(schema, parent, depth) {
        if (depth > 6) throw new Error('Nested HMI method input schema');
        const result = {};
        for (const [name, definition] of members(schema, types, 0)) {
            checkName(name);
            const key = keyOf(name);
            let field = own(fields, key) ? fields[key] : null;
            if (parent === 'focusindex' || parent === 'focuscontext') {
                if (key === 'applet' || key === 'appletid') field = [0, 'focusApplet'];
                if (key === 'focusindex' || key === 'index' || key === 'focusid') field = [0, 'focusIndex'];
            }
            if (field) {
                result[name] = scalar(definition, types, field[0]);
                used.add(field[1]);
            } else if (['context', 'graphicalcontext', 'visualcontext', 'visiblecontext', 'focuscontext'].includes(key)) {
                result[name] = build(definition, key, depth + 1);
            } else if (key === 'focusindex') {
                // Some firmware represents the focus index and its applet as a nested pair.
                const ref = definition && (definition.dataRef || definition.type || definition);
                const type = typeof ref === 'string' ? types[ref] : ref;
                if (object(type) && (type.members || type.extends || type.t === 'Struct')) {
                    result[name] = build(definition, key, depth + 1);
                }
                else {
                    result[name] = scalar(definition, types, 0);
                    used.add('focusIndex');
                }
            } else throw new Error('Unsupported HMI parameter ' + name);
        }
        return result;
    }
    const result = build(signature, '', 0);
    if (!['state', 'applet', 'initiator', 'focusIndex', 'focusApplet', 'list'].every((field) => used.has(field))) {
        throw new Error('Incomplete HMI method input schema');
    }
    return result;
}

function startArguments(signature, types, name) {
    if (!appId(name)) throw new Error('Invalid installed app ID');
    const argumentsByName = {};
    let hasId = false;
    for (const [param, definition] of members(signature, types, 0)) {
        checkName(param);
        const key = keyOf(param);
        if (['appid', 'appname', 'applicationid', 'applicationname'].includes(key) && !hasId) {
            argumentsByName[param] = name;
            hasId = true;
        } else if (['flags', 'flag', 'reason', 'startmode', 'startreason', 'options', 'launchmode'].includes(key)) {
            const ref = definition && (definition.dataRef || definition.type || definition);
            const type = typeof ref === 'string' ? types[ref] : ref;
            if (type && (type.members || type.extends || type.t === 'Struct')) throw new Error('Unsupported AppStart option');
            argumentsByName[param] = scalar(definition, types, 0);
        } else throw new Error('Unsupported AppStart parameter ' + param);
    }
    if (!hasId) throw new Error('Missing AppStart app ID');
    return argumentsByName;
}

function buildArguments(descriptors, types, target, builder) {
    for (const method of descriptors.filter(Boolean)) {
        const fields = pair(method);
        const signatures = [
            fields.schema, fields.inargs, fields.in, fields.inputs, fields.input, fields.inputparams, fields.inputparameters,
            fields.inparameters, fields.inparams, fields.request, fields.indataref, fields.inputdataref,
            fields.requestdataref, fields.requestschema, fields.inputschema, fields.inschema, fields.argschema,
            fields.arguments, fields.parameters,
        ];
        for (const signature of signatures.filter(Boolean)) {
            try { return builder(signature, types, target); }
            catch (error) {
                if (signature === fields.schema) {
                    try { return wireArguments(signature, target, builder); }
                    catch (layoutError) { /* Try the next input descriptor, if present. */ }
                }
            }
        }
    }
    throw new Error('Firmware method input types unavailable or incompatible');
}

function resolveService(database, kind) {
    const expected = INTERFACES[kind];
    const descriptions = database.interfaces || {};
    const name = Object.keys(descriptions).find((key) => {
        const entry = descriptions[key];
        const major = entry && entry.version && Number(entry.version.major);
        return object(entry) && Number(entry.serviceId) === expected.service &&
            (!Number.isInteger(major) || major === expected.major) && key.split('.').pop() === expected.name;
    });
    if (!name) return null;
    const entry = descriptions[name];
    const instances = (database.instanceIDs || {})[name];
    let instance = String(expected.instance);
    if (object(instances)) {
        instance = Object.keys(instances).find((key) => Number(instances[key]) === expected.instance ||
            (object(instances[key]) && Number(instances[key].id || instances[key].instanceId) === expected.instance)) || instance;
    }
    if (expected.method) {
        const method = Object.keys(entry.methods || {}).find((key) => {
            const meta = entry.methods[key];
            return Number(meta && (meta.id !== undefined ? meta.id : meta.methodId)) === expected.method;
        });
        return method ? { name, method, instance, signature: entry.methods[method] } : null;
    }
    const field = Object.keys(entry.fields || {}).find((key) => {
        const getter = entry.fields[key] && entry.fields[key].getter;
        return getter && Number(getter.id) === expected.getter;
    });
    return field ? { name, field, instance } : null;
}

let firmwareGenerator;

async function generator() {
    if (firmwareGenerator) return firmwareGenerator;
    for (const base of paths) {
        for (const suffix of ['.bundle.js', '.js']) {
            const source = await read(MAIN + base + suffix, 'utf8').catch(() => '');
            const module = /["']someip-interfaces-generator\/IFConfigGenerator(?:\.js)?["']\s*:\s*(\d+)/.exec(source);
            const entry = /,\{\},\[\d+\]\)\s*;?\s*$/;
            if (!module || !entry.test(source)) continue;
            // Load the platform's generator from its own file with MainApp's entry point disabled.
            try {
                const load = new Function('require', 'return ' + source.replace(entry, ',{},[])'))(require);
                const result = typeof load === 'function' ? load(Number(module[1])) : null;
                if (result && typeof result.generate === 'function') {
                    firmwareGenerator = result;
                    return result;
                }
            } catch (error) { /* Another firmware slot may contain the generator. */ }
        }
    }
    throw new Error('Firmware interface generator unavailable');
}

async function loadDatabase() {
    return JSON.parse(await read(DATABASE, 'utf8'));
}

async function generateConfigs(database, proxies) {
    const built = await generator();
    return built.generate(database, { proxies, services: {} });
}

async function configFor(database, service) {
    if (!service) throw new Error('Firmware HMI interface unavailable');
    const file = service.name.replace(/\./g, '_') + '.json';
    for (const dir of manifestPaths) {
        const existing = await read(path.join(MAIN, dir, file), 'utf8').then(JSON.parse).catch(() => null);
        if (existing && ((service.method && existing.methods && existing.methods[service.method]) ||
            (service.field && existing.fields && existing.fields[service.field] && existing.fields[service.field].getter))) {
            return existing;
        }
    }
    const rule = { instances: [service.instance] };
    if (service.field) rule.attributes = { [service.field]: 'r' };
    else rule.methods = [service.method];
    const output = await generateConfigs(database, { [service.name]: rule });
    const config = output && output[service.name];
    if (!config) throw new Error('Firmware generated no HMI configuration');
    return config;
}

function checkResult(result, kind, retSchema) {
    const values = pair(result);
    let code = ['boolean', 'number', 'string'].includes(typeof result) ? result :
        values.errorcode === undefined ? values.result : values.errorcode;
    const fields = retSchema && retSchema.t === 'Struct' && retSchema.e;
    const field = Array.isArray(fields) && fields.length === 1 ? fields[0] : null;
    if (field && typeof field.n === 'string' && code === undefined) {
        code = values[keyOf(field.n)];
        if (code === undefined) throw new Error('iDrive omitted the ' + kind + ' response status');
    }
    if (field && field.t === 'Enum' && field.e && typeof code === 'string' && own(field.e, code)) code = field.e[code];
    const name = typeof code === 'string' ? keyOf(code) : '';
    if (kind === 'start' && (code === 2 || ['2', 'alreadyrunning', 'appalreadyrunning', 'errorcodeappalreadyrunning'].includes(name))) return;
    if (code === undefined || code === 0 || code === true || ['0', 'ok', 'noerror', 'success', 'errorcodeok', 'errorcodenone'].includes(name)) return;
    throw new Error('iDrive rejected the ' + (kind === 'start' ? 'app start' : 'screen request') + ' (' + String(code) + ')');
}

function createHmi(database, native, loadConfig = configFor) {
    const endpoints = Object.create(null);
    async function endpoint(kind) {
        if (endpoints[kind]) return endpoints[kind];
        const service = resolveService(database, kind);
        const cfg = await loadConfig(database, service);
        const proxy = await tick(() => native.buildProxy(cfg, service.instance));
        try {
            await tick(() => proxy.init());
            if (typeof proxy.waitUntilAvailable === 'function' && typeof proxy.subscribeToAvailability === 'function') {
                await tick(() => proxy.subscribeToAvailability(() => {}));
            }
        }
        catch (error) {
            if (typeof proxy.shutdown === 'function') await tick(() => proxy.shutdown()).catch(() => {});
            throw error;
        }
        endpoints[kind] = { service, cfg, proxy };
        return endpoints[kind];
    }
    function waitForProvider(proxy) {
        if (typeof proxy.waitUntilAvailable === 'function') return tick(() => proxy.waitUntilAvailable(1500));
    }
    async function method(kind, target, builder) {
        const { service, cfg, proxy } = await endpoint(kind);
        const signature = cfg.methods && cfg.methods[service.method];
        const types = Object.assign({}, database.datatypes, cfg.datatypes);
        const args = buildArguments([signature, service.signature], types, target, builder);
        await waitForProvider(proxy);
        const result = await tick(() => proxy.callMethod(service.method, args, 3000));
        checkResult(result, kind, signature && signature.retSchema);
    }
    return {
        async open(target) {
            await method('control', target, openArguments);
            return true;
        },
        async start(name) {
            await method('start', name, startArguments);
            return true;
        },
        async current() {
            const { service, proxy } = await endpoint('context');
            await waitForProvider(proxy);
            return currentAddress(await tick(() => proxy.getValue(service.field, 3000)));
        },
    };
}

async function setup() {
    const database = await loadDatabase();
    return createHmi(database, require('/usr/lib/someip.node'));
}

if (require.main === module) {
    let hmi;
    let busy = false;
    const send = (reply) => {
        if (process.connected) process.send(reply, () => {});
    };
    process.on('disconnect', () => process.exit(0));
    process.on('message', async (message) => {
        if (busy || !message || !Number.isSafeInteger(message.id)) return;
        busy = true;
        try {
            if (!hmi) hmi = await setup();
            let value;
            if (message.op === 'open') value = await hmi.open(message.target);
            else if (message.op === 'current') value = await hmi.current();
            else if (message.op === 'start') value = await hmi.start(message.app);
            else throw new Error('Invalid HMI operation');
            send({ id: message.id, value });
        } catch (error) {
            send({ id: message.id, error: String(error.message).slice(0, 180) });
        } finally { busy = false; }
    });
}

module.exports = { currentAddress, openArguments, startArguments, resolveService, createHmi, loadDatabase, generateConfigs };
