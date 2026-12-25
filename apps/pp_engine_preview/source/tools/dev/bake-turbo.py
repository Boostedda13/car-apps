"""Bake the cluster turbo once with CairoSVG and Pillow from the source root."""
import gzip
import io
from pathlib import Path

import cairosvg
from PIL import Image

blades = ''.join(f'<path transform="rotate({i * 40} 44 46)" d="M41 43 Q30 33 41 24 Q34 35 47 41Z" fill="url(#blade)"/>' for i in range(9))
svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="116" height="88">
<defs>
<linearGradient id="case" x2="0%" y2="100%">
<stop stop-color="white"/><stop offset=".15" stop-color="#b1bbef"/>
<stop offset=".31" stop-color="#574099"/><stop offset=".48" stop-color="#27125c"/>
<stop offset=".73" stop-color="#7532e5"/><stop offset=".94" stop-color="#bb9cff"/><stop offset="1" stop-color="#4c20b3"/>
</linearGradient>
<linearGradient id="blade" x2="100%" y2="30%">
<stop stop-color="#743cff"/><stop offset=".55" stop-color="#7aeaff"/><stop offset="1" stop-color="white"/>
</linearGradient>
</defs>
<path d="M44 3 H108 V29 H81 C96 65 71 85 44 85 A41 41 0 1 1 44 3Z" fill="url(#case)" stroke="#c6baff" stroke-width="2"/>
<rect x="105" y="1" width="9" height="30" rx="2" fill="url(#case)" stroke="white" stroke-width="2"/>
<path d="M10 38 Q16 7 46 7 H100" stroke="white" fill="none" stroke-width="2"/>
<circle cx="44" cy="46" r="31" fill="url(#case)" stroke="#201045" stroke-width="2"/>
<circle cx="44" cy="46" r="25" fill="#09041e" stroke="white" stroke-width="2"/>
{blades}
<circle cx="44" cy="46" r="6" fill="url(#case)" stroke="white" stroke-width="2"/>
</svg>'''
image = Image.open(io.BytesIO(cairosvg.svg2png(bytestring=svg.encode(), scale=4)))
icon = image.convert('RGBA').resize((116, 88), Image.Resampling.LANCZOS)
Path('package/renderer/turbo.gz').write_bytes(gzip.compress(icon.tobytes(), mtime=0))
