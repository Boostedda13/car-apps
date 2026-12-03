'use strict';

const fs = require('fs');
const path = require('path');

function readDocument(file) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object');
    return data;
}

function read(file) {
    try { return readDocument(file); }
    catch (error) { return {}; } // Optional app data may be missing or invalid.
}

function syncFile(file) {
    const fd = fs.openSync(file, 'r');
    try { fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
}

function write(file, value, durable = false) {
    const temporary = file + '.tmp';
    try {
        fs.writeFileSync(temporary, JSON.stringify(value), durable ? { mode: 0o600 } : undefined);
        if (durable) syncFile(temporary);
        fs.renameSync(temporary, file);
        if (durable) syncFile(path.dirname(file));
        return true;
    } catch (error) {
        try { fs.unlinkSync(temporary); } catch (cleanupError) { /* Nothing removable. */ }
        console.warn('PP DATA storage:', error.message);
        return false;
    }
}

module.exports = { read, readDocument, write };
