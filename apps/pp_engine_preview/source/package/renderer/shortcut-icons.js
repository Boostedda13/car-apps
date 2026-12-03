'use strict';

function drawShortcutIcon(record, symbol, x, y, color, scale = 1) {
    const line = (points) => record.polyline(points.map(([dx, dy]) => [x + dx * scale, y + dy * scale]), 4 * scale, color);
    const circle = (dx, dy, r) => record.circle(x + dx * scale, y + dy * scale, r * scale, color);
    switch (symbol) {
        case 'music':
            line([[-7, 13], [-7, -14], [15, -20], [15, 6]]);
            circle(-12, 13, 6);
            circle(10, 6, 6);
            break;
        case 'navigation':
            line([[-15, 15], [0, -19], [15, 15], [0, 7], [-15, 15]]);
            break;
        case 'phone':
            line([[-15, -12], [-10, -18], [-3, -10], [-7, -4], [4, 7], [10, 3],
                [18, 10], [12, 16], [5, 16], [-14, -3], [-15, -12]]);
            break;
        case 'apps':
            for (const dx of [-15, 3]) {
                for (const dy of [-15, 3]) {
                    record.roundRect(x + dx * scale, y + dy * scale, 12 * scale, 12 * scale, 3 * scale, color);
                }
            }
            break;
        case 'home':
            line([[-18, 0], [0, -17], [18, 0]]);
            line([[-13, -1], [-13, 15], [13, 15], [13, -1]]);
            break;
        case 'climate':
            circle(0, 0, 3);
            for (let turn = 0; turn < 3; turn++) {
                const angle = turn * 2 * Math.PI / 3;
                line([[4 * Math.cos(angle), 4 * Math.sin(angle)], [13 * Math.cos(angle + 0.65),
                    13 * Math.sin(angle + 0.65)], [19 * Math.cos(angle), 19 * Math.sin(angle)]]);
            }
            break;
        case 'add':
            line([[-11, 0], [11, 0]]);
            line([[0, -11], [0, 11]]);
            break;
        default:
            record.strokeRoundRect(x - 18 * scale, y - 13 * scale, 36 * scale, 25 * scale, 3 * scale, 4 * scale, color);
            line([[-7, 18], [7, 18]]);
            break;
    }
}

module.exports = { drawShortcutIcon };
