'use strict';

const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const gunzip = promisify(require('zlib').gunzip);
const { makeImage, dropImage } = require('./kit/record');

const { FRAME_FILES } = require('../data/shift-encouragement');

function artworkSource(files, width, height, optional) {
    // A previous Engine visit may still have a read or inflate finishing in libuv.
    let pendingRead;
    return () => {
        const pictures = new Map();
        let closed = false;

        async function read(index) {
            try {
                const file = path.join(__dirname, files[index]);
                const compressed = await promisify(fs.readFile)(file);
                if (closed) return;
                const pixels = await gunzip(compressed);
                if (!closed) pictures.set(index, makeImage(width, height, pixels));
            } catch (error) {
                if (!closed) {
                    pictures.set(index, null);
                    if (!(optional && error.code === 'ENOENT')) console.warn('PP DATA ' + files[index] + ': ' + error.message);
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
                return closed || !Number.isInteger(index) || index < 0 || index >= files.length ? null : pictures.get(index);
            },
            load(index) {
                // The next paint requests the latest picture if a previous read is still pending.
                if (!pendingRead && this.picture(index) === undefined) pendingRead = read(index);
                return pendingRead;
            },
            loadNext() {
                for (let index = 0; index < files.length && !pendingRead; index++) this.load(index);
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
    };
}

const createShiftArtwork = artworkSource(FRAME_FILES.map((file) => path.join('shift-artwork', file)), 384, 384);
const createTitleArtwork = artworkSource(['jomars-g80.rgba.gz'], 224, 104, true);

module.exports = { createShiftArtwork, createTitleArtwork, FRAME_FILES };
