"""Bake the second fish's UV pigment and extract the original linear normal map."""
import json
import struct
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

assets = Path(__file__).resolve().parent / 'assets'
glb = (assets / 'goldfish_variety_3.glb').read_bytes()
end = 20 + struct.unpack_from('<I', glb, 12)[0]
doc = json.loads(glb[20:end]); mat = doc['materials'][0]
tex = doc['textures'][mat['normalTexture']['index']]['source']
bv = doc['bufferViews'][doc['images'][tex]['bufferView']]
a = end + 8 + bv.get('byteOffset', 0)
(assets / 'fish-normal.png').write_bytes(glb[a:a + bv['byteLength']])

im = Image.open(assets / 'fish-color.png').convert('RGBA')
raw = np.asarray(im); rgb = raw[:, :, :3].astype(float)
x,y = np.meshgrid(np.arange(im.width),np.arange(im.height))
def fade(lo, hi, v):
    t = np.clip((v-lo)/(hi-lo),0,1); return t*t*(3-2*t)
def spot(cx,cy,rx,ry):
    return np.exp(-((x-cx)/rx)**2-((y-cy)/ry)**2)
# Keep the original scarlet cheeks, orange/gold scales, eye, fins and silhouette.
# Expand pigment only onto pale scales inside the main flank UV island.
chroma = rgb.max(2)-rgb.min(2)
line = 355+40*np.sin((x-280)/91)+23*np.sin(x/33)-65*spot(542,374,96,170)
zone = fade(line-18,line+18,y)*fade(260,369,x)*(1-fade(650,727,x))
mask = zone*(1-fade(35,99,chroma))*(1-fade(800,863,y))*(raw[:,:,3]/255.)
# The original pale scales already have individual rims. Use those exact contours,
# not generic noise: warm gold on reflective lips, rich carmine between scales.
lum=np.asarray(im.convert('L'),dtype=float)
blur=np.asarray(im.convert('L').filter(ImageFilter.GaussianBlur(11)),dtype=float)
relief=lum-blur
norm=np.asarray(Image.open(assets/'fish-normal.png').convert('RGB'),float)/127.5-1
ridge=relief*.025+(.74*norm[:,:,0]-.32*norm[:,:,1])
clusters=.75*spot(477,437,78,64)+.88*spot(397,603,75,88)+.78*spot(598,508,49,99)
gold=fade(.17,.88,clusters*.68+ridge*1.25)
shade=np.clip(.90+relief*.004+(lum-184)*.0015,.64,1.07)
red=np.stack([212+19*clusters,31+29*clusters,17+3*clusters],axis=2)
paint=(red*(1-gold[:,:,None])+np.array([255,188,30])*gold[:,:,None])*shade[:,:,None]
res=raw.copy();res[:,:,:3]=np.uint8(np.clip(np.rint(rgb*(1-mask[:,:,None])+paint*mask[:,:,None]),0,255))
Image.fromarray(res).save(assets/'fish-sarasa.png')
