'use strict';

const fs = require('fs');
const path = require('path');
const { gunzipSync } = require('zlib');
const { makeImage, dropImage } = require('./kit/record');

const SIZE = 384;
const FRAME_COUNT = 8;

function createShiftArtwork() {
    let current = -1;
    let picture = null;

    function close(client) {
        if (picture) {
            if (client && typeof client.dropImage === 'function') client.dropImage(picture);
            dropImage(picture);
            picture = null;
        }
        current = -1;
    }

    return {
        frame(index, client) {
            if (index === current) return picture;
            close(client);
            if (!Number.isInteger(index) || index < 0 || index >= FRAME_COUNT) return null;
            current = index;
            try {
                const filename = path.join(__dirname, 'shift-artwork', (index + 1) + '.rgba.gz');
                const pixels = gunzipSync(fs.readFileSync(filename));
                picture = makeImage(SIZE, SIZE, pixels);
            } catch (error) {
                console.warn('PP DATA shift point frame ' + (index + 1) + ': ' + error.message);
            }
            return picture;
        },
        close,
    };
}

module.exports = { createShiftArtwork };
