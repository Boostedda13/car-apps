'use strict';

const fs = require('fs');
const path = require('path');
const { gunzipSync } = require('zlib');
const { makeImage, dropImage } = require('./kit/record');

const SIZE = 384;
// In order from 6,000 RPM to the saved Engine speed Alarm.
const FRAME_FILES = [
    '1.rgba.gz', '2.rgba.gz', '3.rgba.gz', '4.rgba.gz',
    '5.rgba.gz', '6.rgba.gz', '7.rgba.gz', '8.rgba.gz',
];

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
            if (!Number.isInteger(index) || index < 0 || index >= FRAME_FILES.length) return null;
            current = index;
            try {
                const filename = path.join(__dirname, 'shift-artwork', FRAME_FILES[index]);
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

module.exports = { createShiftArtwork, FRAME_FILES };
