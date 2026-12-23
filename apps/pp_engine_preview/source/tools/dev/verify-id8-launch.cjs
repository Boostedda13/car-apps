'use strict';

// Link and install only in a temporary directory. The test SDK implements the
// lifecycle contract, while the app, runner and ID8 repack are the actual build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { deployApi } = require('./validate-deploy.cjs');

function sdkDonor(deploy, destination) {
    const example = require(path.join(deploy, 'tools/test/synthetic_donor.js'));
    const { tgz } = require(path.join(deploy, 'tools/oap_pack.js'));
    // Reuse upstream's test bundle envelope. Supply the actual CommonJS export
    // shapes used by head-unit apps and no vendor SDK implementation.
    const source = example.bundle();
    const start = source.indexOf('({1:[function(require,module,exports)');
    assert(start > 0, 'upstream test donor bundle layout changed');
    const sdk = {
        'oap-sdk/src/core/OnlineApp.js': 2,
        'oap-sdk/src/someip/someipBuilders': 3,
        'oap-sdk/src/logging/logging': 4,
    };
    const modules = [
        [1, Object.keys(sdk).map((name) => 'require(' + JSON.stringify(name) + ');').join('\n'), sdk],
        [2, 'module.exports = global.ppLaunchSdk.OnlineApp;', {}],
        [3, 'module.exports = global.ppLaunchSdk.someip;', {}],
        [4, 'exports.getLogger = function () { return console; };', {}],
    ];
    const bodies = modules.map(([id, body, deps]) =>
        id + ':[function(require,module,exports){\n' + body + '\n},' + JSON.stringify(deps) + ']');
    const bundle = source.slice(0, start) + '({' + bodies.join(',') + '},{},[1]);\n';
    const metadata = { name: 'pp_sdk_fixture', version: '1.0.0', main: 'javascript/entry.js',
        dependencies: { 'oap-sdk': '9.8.7' } };
    const files = { 'javascript/app.js': bundle, 'javascript/entry.js': example.ENTRY,
        'package.json': JSON.stringify(metadata) };
    const entries = Object.entries(files).map(([name, data]) => ({ name, data: Buffer.from(data), mode: 0o644 }));
    fs.writeFileSync(destination, tgz(entries, 1700000000));
}

function verify(deploy, archive, executable) {
    const version = execFileSync(executable, ['-p', 'process.version'], { encoding: 'utf8' }).trim();
    assert.match(version, /^v8\./, 'release gate needs the head-unit Node 8 runtime');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-id8-launch-'));
    function directory(name) {
        const result = path.join(root, name);
        fs.mkdirSync(result, { recursive: true });
        return result;
    }
    try {
        for (const name of ['MAINAPP21', 'VAR_OPT', 'OAP', 'ROOTFS', 'ETC', 'RUN', 'HMI8_DATA', 'HMI8_APPLETS', 'PROV', 'SYSTEMD']) {
            process.env['MGU_DEPLOY_' + name] = directory(name);
        }
        process.env.MGU_DEPLOY_MAINAPP = path.join(root, 'absent-id7');
        process.env.MGU_DEPLOY_FAKE_ROOT = '1';
        sdkDonor(deploy, path.join(directory('MAINAPP21/preinstalled_apps'), 'sdk-fixture.tgz'));
        const api = deployApi(path.join(deploy, 'deploy/unit/mgu-deploy.js'),
            ['unitInfo', 'validateArtifact', 'prepareApp', 'id8Package']);
        assert.equal(api.unitInfo().hmi, 'ID8');
        const stage = directory('stage');
        const input = api.validateArtifact(archive, stage);
        assert.equal(input.id, 'pp_engine_preview');
        const linked = api.prepareApp(input, stage);
        const repacked = api.id8Package(linked, stage);
        const installed = api.validateArtifact(repacked.file, stage);
        assert.equal(path.basename(installed.pkgDir), 'package', 'expected repacked ID8 npm layout');
        const home = directory('oap_12677');
        const source = path.join(home, 'source');
        fs.renameSync(installed.pkgDir, source);
        fs.mkdirSync(path.join(home, 'data'));
        fs.writeFileSync(path.join(home, 'data/pp-settings.json'), JSON.stringify({ mhdStrip: true }));
        const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json')));
        const runner = path.join(source, pkg.main);
        assert.equal(pkg.main, 'javascript/runner.js');
        const failures = [];
        for (const scenario of ['slow-editor', 'duplicate-tap', 'early-tap', 'late-uuid', 'foreground', 'visibility-reason', 'warm-taps',
            'background', 'foreign-entry', 'no-rhmi', 'expired-entry', 'rejected-entry', 'dismissed-entry', 'fault-retry']) {
            const result = spawnSync(executable, ['--require', path.join(__dirname, 'id8-launch-sdk.js'), runner], {
                env: { ...process.env, PP_LAUNCH_SCENARIO: scenario }, cwd: source, timeout: scenario === 'fault-retry' ? 20000 : 8000, encoding: 'utf8',
            });
            if (result.error || result.status !== 0 || !result.stdout.split('\n').includes('PASS ' + scenario)) {
                failures.push(scenario);
                console.error(scenario + ' failed: ' + (result.error || result.stderr.trim() || 'runner never completed the scenario'));
            } else console.log('Passed ' + scenario);
        }
        assert.deepEqual(failures, [], 'installed runner failed launch scenarios');
        console.log('Verified ' + input.id + '@' + input.version + ' linked ID8 runner under ' + version);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

if (process.argv.length !== 5) {
    console.error('Usage: node tools/dev/verify-id8-launch.cjs <mgu-store-root> <PP-DATA-source.tgz> <node8-executable>');
    process.exitCode = 2;
} else {
    verify(...process.argv.slice(2).map((p) => path.resolve(p)));
}
