// Compile the original PP.Tuned Review Studio brand PNG to two glyph masks.
// Usage: node tools/dev/bake-wordmark.cjs /path/to/pp-tuned-logo.png
const {execFileSync} = require('child_process');
const fs = require('fs');
const zlib = require('zlib');
const src = execFileSync('convert', [process.argv[2], '-depth', '8', 'rgba:-'], { maxBuffer: 4000000 });
if (src.length !== 1840 * 392 * 4) throw Error('Expected 1840x392 logo');
const masks = Buffer.alloc(230 * 49 * 2);
for (let y=0;y<49;y++) for(let x=0;x<230;x++) {
    let alpha=0, accent=0;
    for(let j=0;j<8;j++) for(let i=0;i<8;i++) {
        const k=((8*y+j)*1840+8*x+i)*4;
        alpha+=src[k+3];
        if(src[k]>src[k+1]+45) accent+=src[k+3];
    }
    const offset=(y*230+x)*2;
    masks[offset]=alpha >= 250*64 ? 255 : Math.round(alpha/64);
    masks[offset+1]=alpha ? Math.round(255*accent/alpha) : 0;
}
fs.writeFileSync('package/renderer/wordmark.gz',zlib.gzipSync(masks,{level:9}));
