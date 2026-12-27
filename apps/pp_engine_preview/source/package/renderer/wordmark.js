'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { rgba } = require('./kit/canvas');
const { COLOR } = require('./theme');

// wordmark.gz holds an opacity and a violet share for each pixel of the PP TUNED logo.
const WIDTH = 230, HEIGHT = 49;
const MARK_WIDTH = 80; // the two letters, without TUNED

function decode(width) {
    const masks = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'wordmark.gz')));
    const violet = rgba(COLOR.shortcutViolet);
    const data = Buffer.alloc(width * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < width; x++) {
        const from = (y * WIDTH + x) * 2, to = (y * width + x) * 4;
        const mix = masks[from + 1] / 255;
        for (let channel = 0; channel < 3; channel++)
            data[to + channel] = Math.round(255 + mix * (violet[channel] - 255));
        data[to + 3] = masks[from];
    }
    return { w: width, h: HEIGHT, data };
}

module.exports = { logo: () => decode(WIDTH), mark: () => decode(MARK_WIDTH) };
