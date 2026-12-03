'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { createHash } = require('node:crypto');

function validate(deployFile, output) {
    const entryPoint = /\nprocess\.exit\(main\(\)\);\s*$/;
    const original = fs.readFileSync(deployFile, 'utf8');
    const source = original.replace(entryPoint, '\nmodule.exports = validateArtifact;\n');
    assert.notEqual(source, original, 'mgu-deploy entry point changed; review its validation API');

    // Run the upstream archive validator without invoking the deploy CLI or preparing an install.
    const upstream = new Module(deployFile, module);
    upstream.filename = deployFile;
    upstream.paths = Module._nodeModulePaths(path.dirname(deployFile));
    upstream._compile(source, deployFile);
    assert.equal(typeof upstream.exports, 'function');

    const { components } = JSON.parse(fs.readFileSync(path.join(output, 'catalog.json'), 'utf8'));
    assert.deepEqual(components.map(({ id, kind }) => [id, kind]), [
        ['pp_engine_preview', 'app'],
        ['pp-data-overlays', 'tool'],
    ]);
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-data-archive-check-'));
    try {
        for (const { id, kind, version, artifact } of components) {
            assert.equal(artifact.name, id + '@' + version + '.tgz');
            const file = path.join(output, artifact.name);
            const bytes = fs.readFileSync(file);
            assert.equal(bytes.length, artifact.size);
            assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
            const result = upstream.exports(file, stage);
            assert.deepEqual([result.id, result.kind, result.version], [id, kind, version]);
            console.log('Validated ' + id + ' ' + version);
        }
    } finally {
        fs.rmSync(stage, { recursive: true, force: true });
    }
}

if (process.argv.length !== 4) {
    console.error('Usage: node tools/dev/validate-deploy.cjs <mgu-deploy.js> <artifact-directory>');
    process.exitCode = 2;
} else {
    validate(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
}
