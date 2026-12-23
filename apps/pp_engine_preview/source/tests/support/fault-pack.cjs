'use strict';

const { deflateRawSync } = require('node:zlib');

function pack(files, split = {}) {
    let offset = 0;
    const index = { files: {}, split };
    const sections = Object.entries(files).map(([name, value]) => {
        const section = deflateRawSync(JSON.stringify(value));
        index.files[name] = [offset, section.length];
        offset += section.length;
        return section;
    });
    const directory = deflateRawSync(JSON.stringify(index));
    const header = Buffer.alloc(12);
    header.write('MGUPACK1');
    header.writeUInt32LE(directory.length, 8);
    return Buffer.concat([header, directory, ...sections]);
}

module.exports = pack;
