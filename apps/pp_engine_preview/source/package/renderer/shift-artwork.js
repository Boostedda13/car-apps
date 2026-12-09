'use strict';

const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const gunzip = promisify(require('zlib').gunzip);
const { makeImage, dropImage } = require('./kit/record');

const SIZE = 384;
// In ascending order from the configured start to the optimal shift RPM.
const FRAME_FILES = [
    '1.rgba.gz', '2.rgba.gz', '3.rgba.gz', '4.rgba.gz', '5.rgba.gz',
    '6.rgba.gz', '7.rgba.gz', '8.rgba.gz', '9.rgba.gz', '10.rgba.gz',
];
// A previous Engine visit may still have a read or inflate finishing in libuv.
let pendingRead;

function createShiftArtwork() {
    const pictures = new Map();
    let closed = false;

    async function read(index) {
        try {
            const file = path.join(__dirname, 'shift-artwork', FRAME_FILES[index]);
            const compressed = await promisify(fs.readFile)(file);
            if (closed) return;
            const pixels = await gunzip(compressed);
            if (!closed) pictures.set(index, makeImage(SIZE, SIZE, pixels));
        } catch (error) {
            if (!closed) {
                pictures.set(index, null);
                console.warn('PP DATA shift point frame ' + (index + 1) + ': ' + error.message);
            }
        } finally { pendingRead = null; }
    }

    function close(client) {
        closed = true;
        for (const picture of pictures.values()) {
            if (!picture) continue;
            if (client && typeof client.dropImage === 'function') client.dropImage(picture);
            dropImage(picture);
        }
        pictures.clear();
    }

    return {
        picture(index) {
            return closed || !Number.isInteger(index) || index < 0 || index >= FRAME_FILES.length ? null : pictures.get(index);
        },
        load(index) {
            // A changing RPM cannot queue disk reads. The next paint requests the latest band.
            if (!pendingRead && this.picture(index) === undefined) pendingRead = read(index);
            return pendingRead;
        },
        refused(id, client) {
            for (const picture of pictures.values()) {
                if (picture && (id === null ? client.sent.image.has(picture.imageId) : picture.imageId === id)) {
                    close(client);
                    return true;
                }
            }
            return false;
        },
        close,
    };
}

module.exports = { createShiftArtwork, FRAME_FILES };
