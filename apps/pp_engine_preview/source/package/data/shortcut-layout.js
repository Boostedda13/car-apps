'use strict';

const validCount = (count) => Number.isInteger(count) && count >= 0 && count <= 4;
const PREVIEW_SIZE = 36;
const PREVIEW_LIMIT = 16;

function positions(full, count) {
    const [left, leftInner, rightInner, right] = full;
    const leftCenter = Math.round((left + leftInner) / 2);
    const rightCenter = Math.round((rightInner + right) / 2);
    return [[], [leftCenter], [leftCenter, rightCenter], [left, leftInner, rightCenter], full.slice()][count];
}

module.exports = { validCount, positions, PREVIEW_SIZE, PREVIEW_LIMIT };
