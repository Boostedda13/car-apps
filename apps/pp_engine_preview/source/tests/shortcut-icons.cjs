'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { PP_DATA_ICON, iconSource, loadIcon, createAppIcons } = require('../tools/pp-data-overlays/app-icons');
const { createController, createPreviewQueue, encodePreview } = require('../tools/pp-data-overlays/service');
const Overlays = require('../package/data/overlays');
const { ContentGrid } = require('../package/renderer/pages');
const { defaults, readInstalledApp } = require('../tools/pp-data-overlays/config');
const { hitAreas, paint } = require('../tools/pp-data-overlays/strip');
const { Recorder, dropImage, imageById } = require('../package/renderer/kit/record');
const { application } = require('../package/rhmiData/application.json');
const { containers } = require('../package/rhmiData/uiDescriptions/ID8/uiDescription.json');
const ppLogo = path.join(__dirname, '../package/rhmiData/variantGroups/Common/images/PP.png');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const installed = {
    id: 'pp_engine_preview', title: 'PP DATA', state: 3000, applet: 20200, offset: 0,
    iconSource: iconSource(application, 12227),
};

test('discovers installed apps and reads their actual art from flattened RHMI directories', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-shortcut-icon-'));
    let picture;
    try {
        const home = path.join(root, 'oap_12227');
        const pathOnUnit = path.join(home, 'rhmiData/resources/PP.png');
        await fs.mkdir(path.dirname(pathOnUnit), { recursive: true });
        await fs.mkdir(path.join(home, 'rhmiData/uiDescription'));
        await fs.copyFile(ppLogo, pathOnUnit);
        const manifest = path.join(home, 'rhmiData/application.json');
        const metadata = { ...application, appletId: installed.applet, name: 'another_app' };
        await fs.writeFile(manifest, JSON.stringify({ application: metadata }));
        await fs.writeFile(path.join(home, 'rhmiData/uiDescription/uiDescription.json'), JSON.stringify({ containers }));
        const entry = await readInstalledApp(metadata.name, 12227, home);
        assert.equal(entry.applet, installed.applet);
        assert.equal(containers[entry.state].name, 'ENGINE');
        picture = await loadIcon(entry.iconSource, root);
        assert.equal(picture.w, 84);
        assert.equal(picture.h, 84);
        await fs.unlink(pathOnUnit);
        await fs.symlink(ppLogo, pathOnUnit);
        assert.equal(await loadIcon(entry.iconSource, root), null);
        await fs.rm(path.join(home, 'rhmiData/uiDescription'), { recursive: true });
        const packageRhmi = path.join(home, 'source/rhmiData');
        await fs.mkdir(packageRhmi, { recursive: true });
        await fs.rename(manifest, path.join(packageRhmi, 'application.json'));
        await fs.writeFile(path.join(packageRhmi, 'application.json'), JSON.stringify({ application: { ...metadata, name: installed.id } }));
        const pp = await readInstalledApp(installed.id, 12227, home);
        assert.equal(pp.applet, installed.applet);
        assert.equal(containers[pp.state].name, 'ENGINE');
    } finally {
        if (picture) dropImage(picture);
        await fs.rm(root, { recursive: true, force: true });
    }
});

test('renders the bundled PP logo before installed assets or the catalog are available', async () => {
    const controller = createController(defaults(), async () => {}, async () => [], {}, () => {});
    controller.start();
    const view = controller.view();
    assert.equal(view.slots[0].missing, true);
    assert.equal(view.slots[0].previewId, installed.id);
    const picture = await loadIcon(controller.iconSource(installed.id), '/missing-app-root');
    try {
        assert.equal(picture.w, 84);
        assert.equal(picture.h, 84);
        assert.ok(picture.data.some((red, i, pixels) => i % 4 === 0 && red > 50 &&
            pixels[i + 2] > pixels[i + 1] + 45 && pixels[i + 3] > 200), 'the PP logo keeps its violet color');

        const rec = new Recorder(2880, 120);
        paint(rec, view.slots, hitAreas(1), null, {}, {}, [picture]);
        assert.deepEqual([...rec.images], [picture.imageId]);
        assert.equal(rec.atlases.size, 0);
    } finally {
        if (picture) dropImage(picture);
        controller.close();
    }
});

test('uses the new destination’s default icon after a shortcut is reassigned', async () => {
    const published = [];
    const controller = createController(defaults(), async () => {}, async () => [installed], {}, (view, icons) => published.push(icons));
    controller.start();
    await controller.command({ op: 'count', count: 1 });
    await controller.command({ op: 'icon', i: 0, icon: 'phone' });
    await controller.command({ op: 'slot', i: 0, target: { app: installed.id, state: installed.state, offset: 0 } });
    assert.equal(controller.view().slots[0].iconName, '');
    assert.deepEqual(published.at(-1), [PP_DATA_ICON]);
    await controller.command({ op: 'icon', i: 0, icon: 'phone' });
    assert.deepEqual(published.at(-1), [null]);
    await controller.command({ op: 'icon', i: 0, icon: null });
    assert.deepEqual(published.at(-1), [PP_DATA_ICON]);
});

test('superseded icon loads never update the strip and free both texture allocations', async () => {
    const loads = [];
    const changes = [];
    const releases = [];
    const manager = createAppIcons((source) => new Promise((resolve) => loads.push({ source, resolve })),
        (pictures) => changes.push(pictures), (picture) => releases.push(picture));
    assert.deepEqual(manager.replace([{ uid: 12227 }]), [null]);
    await settle();
    assert.deepEqual(manager.replace([{ uid: 12228 }]), [null]);
    assert.equal(loads.length, 1, 'a second load waits');
    loads[0].resolve('stale');
    await settle();
    assert.deepEqual(changes, []);
    assert.deepEqual(releases, ['stale']);
    loads[1].resolve('current');
    await settle();
    assert.deepEqual(changes, [['current']]);
    assert.deepEqual(manager.replace([null, { uid: 12228 }]), [null, 'current']);
    assert.equal(loads.length, 2, 'moving an icon keeps its existing texture');
    manager.close();
    assert.deepEqual(releases, ['stale', 'current']);
    assert.equal(imageById.size, 0);
});

test('the PP DATA settings thumbnail and lower-bar icon use the same companion artwork', async () => {
    const socket = new EventEmitter();
    socket.setEncoding = () => {};
    socket.destroy = () => { socket.destroyed = true; };
    const sent = [];
    socket.write = (message) => sent.push(JSON.parse(message));
    const receive = (reply) => socket.emit('data', JSON.stringify(reply) + '\n');
    const overlays = new Overlays(() => socket);
    let picture;
    try {
        const configured = defaults();
        configured.count = 1;
        configured.slots[0] = { target: { app: installed.id, state: installed.state, offset: 0 }, icon: null };
        const controller = createController(configured, async () => {}, async () => [installed], {}, () => {});
        await controller.catalog();
        picture = await loadIcon(controller.iconSource(installed.id), '/missing-app-root');
        const preview = encodePreview(picture);
        overlays.enter();
        receive({ state: controller.view() });
        assert.deepEqual(sent.pop(), { op: 'previews', seq: 1, ids: [installed.id] });
        overlays.action('overlay:slot:0');
        assert.equal(sent.pop().op, 'targets', 'a pending thumbnail never blocks choosing a slot');

        const response = await controller.command({ op: 'targets' });
        receive(response);
        assert.equal(overlays.view().items[0].symbol, 'music');
        receive({ preview: { seq: 0, id: installed.id, image: preview } });
        assert.equal(overlays.view().previews.size, 0);
        receive({ preview: { seq: 1, id: installed.id, image: preview } });
        const grid = new ContentGrid(1);
        const view = overlays.view();
        assert.equal(view.items.find((item) => item.label === 'PP DATA').previewId, installed.id);
        const uiPicture = view.previews.get(installed.id);
        assert.equal(uiPicture.w, 36);
        assert.deepEqual(uiPicture.data, Buffer.from(preview.rgba, 'base64'));
        grid.update({ page: 'settings', pages: [], content: { overlays: view } });
        assert.deepEqual([...grid.recording.images], [uiPicture.imageId]);
        assert.equal(view.busy, false);
        overlays.leave();
        assert.equal(imageById.has(uiPicture.imageId), false);
    } finally {
        overlays.leave();
        if (picture) dropImage(picture);
    }
});

test('an old picker page cannot publish thumbnails over a newer page', async () => {
    const events = [];
    const work = [];
    const queue = createPreviewQueue((id) => new Promise((resolve) => work.push({ id, resolve })),
        (event) => events.push(event));
    queue.replace({ seq: 1, ids: ['visible', 'abandoned'] });
    await settle();
    queue.replace({ seq: 2, ids: ['new', 'new'] });
    work[0].resolve('old result');
    await settle();
    assert.deepEqual(work.map(({ id }) => id), ['visible', 'new']);
    work[1].resolve('new result');
    await settle();
    assert.deepEqual(events, [{ preview: { seq: 2, id: 'new', image: 'new result' } }]);
    queue.replace({ seq: 3, ids: ['closed'] });
    await settle();
    queue.close();
    work[2].resolve('late');
    await settle();
    assert.equal(events.length, 1);
});
