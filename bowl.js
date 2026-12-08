/* Adapted from Glasslight by Aurelien / Lumaris (MIT), see LICENSE. */
(function(){
'use strict';
// ---------------------------------------------------------------- constants
// Ellipsoids cut by three planes: foot, inner floor and open rim (cm).
const G = {R:7.8, V:8.65, Y:6.9, H:13.25, T:0.22, B:0.72, W:9.45};
function radius(y, inner = false){
  const t = inner ? G.T : 0;
  return (G.R-t)*Math.sqrt(Math.max(0, 1-((y-G.Y)/(G.V-t))**2));
}
const SIM_N = 128, WET_SLOTS = 48, MAX_FALLS = 12, MAX_RINGS = 4;
let LIGHT_N = 1024;
const canvas = document.getElementById('c');
const query = new URLSearchParams(location.search);
const inspect = query.has('inspect');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let paused = reduceMotion.matches, needsDraw = true, ready = false;
let fishData;
const FISH_SCALE=[4.51,3.82], FISH_CLEARANCE=.24, FISH_LOOKAHEAD=1.9;
const fishUniforms = {uFishA:[0,0,0,1],uFishB:[0,0,0,1],uPoseA:[1,0,0,0],uPoseB:[1,0,0,0]};
let gl, FLOAT_OK = false, progs = {}, T = {}, VAO, idxBuf, idxCount = 0, photonN = 0;
let W = 1, H = 1, renderScale = 1, dpr = 1;
let lost = false, raf = 0, fence = null, softwareGL = false;

// ---------------------------------------------------------------- state
const ENTRY={yaw:4.20,pitch:.538,right:-3.88,toward:-2.40,swimPhase:57.3};
const S = {
  glass:[0,0], prevGlass:[0,0], vel:[0,0], prevVel:[0,0], acc:[0,0],
  tilt:[0,0], tiltV:[0,0], rot:0, rotV:0, dragRotV:0,
  sunAz: 0.50, sunEl: 0.43,             // radians; az measured from +x toward +z
  time:0, yaw:ENTRY.yaw, pitch:ENTRY.pitch, drops:[], force:[0,0],
  rings:[], bend:[0,0], bendV:[0,0], stir:[0,0],
  cam:{}, dom:[0,0,30], win:[0,0], simFlip:0
};
const ringData=new Float32Array(MAX_RINGS*4), wallData=new Float32Array(WET_SLOTS*8), fallData=new Float32Array(MAX_FALLS*4);
const wet=Array.from({length:WET_SLOTS},()=>({top:G.W, film:0, y:0, r:0, speed:0, offset:0, release:0}));
const falls=[];
const surface=new BowlSurface(simR());
let wetActivity=0, wetEndTime=0, crestLaunches=0, simClock=0, impacts=0;
function sunDir(){ const ce=Math.cos(S.sunEl); return [ce*Math.cos(S.sunAz), Math.sin(S.sunEl), ce*Math.sin(S.sunAz)]; }

// ---------------------------------------------------------------- GLSL
const HDR = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
`;
const VS_QUAD = HDR + `out vec2 vUv;
void main(){ vec2 p = vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2)); vUv = p; gl_Position = vec4(p*2.0-1.0,0.0,1.0); }`;

const COMMON = `
uniform vec4 uG;   // horizontal radius, vertical radius, rim height, thickness
uniform vec4 uG2;  // floor, water, center Y, foot radius
uniform sampler2D uSlosh;
uniform vec2 uTilt;
uniform sampler2D uSim;
uniform float uSimR;

uniform float uTime;
uniform vec3 uL;
uniform vec4 uWin;
uniform float uWavy;
uniform float uRot;
uniform vec4 uRings[4]; // x, z, start time, amplitude
uniform int uRingCount;
uniform vec2 uBend;
#define M_AIR 0
#define M_GLASS 1
#define M_WATER 2
#define M_CAV 3
#define TEPS 1e-4
float radiusAt(float y, float wall){
  float e = (y-uG2.z)/(uG.y-wall);
  return (uG.x-wall)*sqrt(max(0.0,1.0-e*e));
}
float rOut(float y){ return radiusAt(y,0.0); }
float rIn(float y){ return radiusAt(y,uG.w); }
vec3 bowlNormal(vec3 p, float wall){
  vec2 a = uG.xy-wall;
  return normalize((p-vec3(0,uG2.z,0))/(a.xyx*a.xyx));
}
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3, p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
vec2 hash22(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*vec3(.1031,.1030,.0973)); p3 += dot(p3, p3.yzx+33.33); return fract((p3.xx+p3.yz)*p3.zy); }

vec3 waterS(vec2 xz){
  vec4 s = texture(uSim, xz/(2.0*uSimR)+0.5);
  vec2 p=xz/uSimR;
  float h = 0.68*s.r+dot(uTilt,xz)+dot(uBend,vec2(p.x*p.x-p.y*p.y,2.0*p.x*p.y));
  vec2 g = 0.68*s.ba+uTilt+2.0*vec2(uBend.x*p.x+uBend.y*p.y,uBend.y*p.x-uBend.x*p.y)/uSimR;
  vec3 slosh=textureLod(uSlosh,clamp(.5+.5*p,0.,1.),0.).rgb;
  h+=slosh.r; g+=slosh.gb;
  for(int i=0;i<uRingCount;i++){
    vec4 ring=uRings[i];
    float age=uTime-ring.z;
    vec2 d=xz-ring.xy;
    float r=sqrt(dot(d,d)+0.013), a=atan(d.y,d.x);
    float velocity=6.05+0.42*sin(3.0*a+ring.z)+0.25*sin(5.0*a+1.3);
    float front=r-velocity*age;
    if(abs(front)>2.65 || age<0.0)continue;
    float envelope=ring.w*exp(-front*front*1.22-age*1.14)/sqrt(1.0+r*.49);
    float cycle=6.3*front+0.28*sin(a*4.0+ring.z);
    h+=envelope*cos(cycle);
    g+=d/r*envelope*((-2.44*front-0.245/(1.0+.49*r))*cos(cycle)-6.3*sin(cycle));
  }
  float rho=length(xz), ri=rIn(uG2.y+h);
  float e=exp(-max(ri-rho,0.0)/0.105);
  h+=0.075*e; g+=xz/max(rho,1e-3)*(0.075/0.105)*e;
  return vec3(uG2.y+h,g);
}

// Scale into a unit sphere without normalizing the direction, so t remains in cm.
float hitBowl(vec3 o, vec3 d, float wall, float y0, float y1, float sgn){
  vec2 a = uG.xy-wall;
  vec3 q = (o-vec3(0,uG2.z,0))/a.xyx, v = d/a.xyx;
  float A = dot(v,v), Bq = dot(q,v), C = dot(q,q)-1.0;
  float disc = Bq*Bq - A*C;
  if (disc < 1e-10) return 1e9;
  float t = (-Bq+sgn*sqrt(disc))/A;
  float y = o.y+d.y*t;
  return (t>TEPS && y>=y0 && y<=y1) ? t : 1e9;
}
float hitWater(vec3 o, vec3 d, int m, float limit){
  if(abs(d.y)<0.001) return 1e9;
  // Start at the mean plane; solve the same height field used for surface shading.
  float start=(uG2.y-o.y)/d.y;
  float reach=min(3.5/abs(d.y),24.0);
  if(start < -reach || start>limit+reach) return 1e9;
  float t=clamp(start,TEPS,limit);
  vec3 p,w;
  for(int i=0;i<4;i++){
    p=o+d*t; w=waterS(p.xz);
    float derivative=d.y-dot(w.yz,d.xz);
    t=clamp(t-(p.y-w.x)/(abs(derivative)>0.12?derivative:(d.y<0.0?-.12:.12)),TEPS,limit);
  }
  p=o+d*t; w=waterS(p.xz);
  float crossing=d.y-dot(w.yz,d.xz);
  if(t<=TEPS || t>=limit || abs(p.y-w.x)>0.028 || length(p.xz)>rIn(p.y))return 1e9;
  if((m==M_WATER && crossing<=0.0)||(m==M_CAV && crossing>=0.0))return 1e9;
  return t;
}
// next event: 0 none, 1 outer wall, 2 inner wall, 3 table plane, 4 cavity floor, 5 rim plane, 6 water
int nextEvent(vec3 o, vec3 d, int m, out float tb){
  float H = uG.z, B = uG2.x;
  tb = 1e9; int sid = 0; float t;
  if (m == M_AIR){
    t = hitBowl(o,d,0.0,0.0,H,-1.0); if (t<tb){tb=t;sid=1;}
    if (d.y < 0.0){
      t = (H-o.y)/d.y; if (t>TEPS && t<tb){ vec3 p=o+d*t; if (length(p.xz)<rOut(H)){tb=t;sid=5;} }
      t = -o.y/d.y; if (t>TEPS && t<tb){tb=t;sid=3;}
    }
  } else if (m == M_GLASS){
    t = hitBowl(o,d,0.0,0.0,H,1.0); if (t<tb){tb=t;sid=1;}
    t = hitBowl(o,d,uG.w,B,H,-1.0); if (t<tb){tb=t;sid=2;}
    if (d.y < 0.0){ t = -o.y/d.y; if (t>TEPS && t<tb){tb=t;sid=3;} }
    else if (d.y > 0.0){
      t = (B-o.y)/d.y; if (t>TEPS && t<tb){ vec3 p=o+d*t; if (length(p.xz)<rIn(B)){tb=t;sid=4;} }
      t = (H-o.y)/d.y; if (t>TEPS && t<tb){tb=t;sid=5;}
    }
  } else {
    t = hitBowl(o,d,uG.w,B,H,1.0); if (t<tb){tb=t;sid=2;}
    if (m==M_WATER && d.y<0.0){ t=(B-o.y)/d.y; if (t>TEPS && t<tb){tb=t;sid=4;} }
    if (m==M_CAV && d.y>0.0){ t=(H-o.y)/d.y; if (t>TEPS && t<tb){tb=t;sid=5;} }
    t = hitWater(o,d,m,tb); if (t<tb){tb=t;sid=6;}
  }
  return sid;
}
// pressed-glass irregularities: tiny azimuthal waviness of the walls
vec3 wavy(vec3 p, vec3 n, float ph){
  float a = atan(p.x, p.z) + uRot, y = p.y;
  // low-frequency, obliquely running thickness waves: filaments curve and cross instead of forming straight rays
  float lo = 0.026*sin(5.0*a + 0.55*y + 1.3 + ph) + 0.020*sin(8.0*a - 0.85*y + 4.1 + ph*2.0) + 0.012*sin(13.0*a + 1.35*y + 2.2 - ph);
  float env = 0.55 + 0.45*sin(4.0*a + 0.9*y + 0.4 + ph)*sin(7.0*a - 0.6*y + 2.0);
  float hi = 0.0105*sin(19.0*a + 0.7*y + 0.6 + ph) + 0.0090*sin(31.0*a - 1.1*y + 3.3 - ph) + 0.0070*sin(47.0*a + 1.6*y + 5.0 + ph*2.0)
           + 0.0045*sin(67.0*a - 2.2*y + 1.1) + 0.0030*sin(89.0*a + 2.9*y + 4.2);
  float d = lo + hi*env*1.25;
  float dv = 0.016*sin(3.0*a + 1.7*y + ph) + 0.011*sin(7.0*a - 2.6*y + 1.0) + 0.006*sin(12.0*a + 3.4*y + 2.0);
  float above = smoothstep(uG2.y + 0.2, uG2.y + 1.5, p.y);
  d *= uWavy*(1.0 - 0.45*above); dv *= uWavy;
  vec3 t1 = normalize(vec3(p.z, 0.0, -p.x));
  return normalize(n + t1*d + vec3(0,1,0)*dv);
}
// 0 refract, 1 pass-through, 2 land
int iface(vec3 p, int sid, int m, out vec3 n, out int m2){
  float H = uG.z; n = vec3(0,1,0); m2 = m;
  if (sid==1){ n = bowlNormal(p,0.0); n = wavy(p, n, 0.0); m2 = (m==M_AIR)?M_GLASS:M_AIR; return 0; }
  if (sid==2){
    n = bowlNormal(p,uG.w);
    n = wavy(p, n, 1.7)*0.35 + n*0.65; n = normalize(n);
    float wy = waterS(p.xz).x;
    if (m==M_GLASS) m2 = (p.y < wy) ? M_WATER : M_CAV; else m2 = M_GLASS;
    return 0;
  }
  if (sid==4){ m2 = (m==M_GLASS)?M_WATER:M_GLASS; return 0; }
  if (sid==5){
    float rho = length(p.xz);
    if (m==M_CAV){ m2 = M_AIR; return 1; }
    if (m==M_AIR && rho < rIn(H)){ m2 = M_CAV; return 1; }
    float ri = rIn(H), ro = rOut(H);
    float s = clamp((rho-(ri+ro)*0.5)/((ro-ri)*0.5), -1.0, 1.0);
    vec3 rad = vec3(p.x,0.0,p.z)/max(rho,1e-4);
    n = normalize(vec3(0,1,0)*sqrt(max(1.0-s*s,0.03)) + rad*s);
    m2 = (m==M_AIR)?M_GLASS:M_AIR; return 0;
  }
  if (sid==6){ vec3 w = waterS(p.xz); n = normalize(vec3(-w.y,1.0,-w.z)); m2 = (m==M_WATER)?M_CAV:M_WATER; return 0; }
  return 2;
}
float fresnelU(float ci, float eta){
  float st2 = eta*eta*(1.0-ci*ci);
  if (st2 >= 1.0) return 1.0;
  float ct = sqrt(1.0-st2);
  float rs = (eta*ci-ct)/(eta*ci+ct), rp = (ci-eta*ct)/(ci+eta*ct);
  return 0.5*(rs*rs+rp*rp);
}
float windowMask(vec3 P){
  vec3 Wn = vec3(0.8,0.0,0.6), Wt = vec3(-0.6,0.0,0.8);
  float dl = dot(uL, Wn); if (dl < 0.05) return 1.0;
  float t = (120.0 - dot(P,Wn))/dl;
  vec3 Q = P + uL*t;
  float s = dot(Q,Wt) - uWin.x, h = Q.y - uWin.y;
  float soft = 0.15 + t*0.0047;
  float sp = mod(s - 26.0 + 45.0, 90.0) - 45.0;
  float post = smoothstep(3.0-soft, 3.0+soft, abs(sp));
  float tr = smoothstep(2.6-soft, 2.6+soft, abs(h - 17.0));
  return 1.0;
}
`;

// ---- water simulation
const FS_SIM = HDR + `in vec2 vUv; out vec4 o;
uniform sampler2D uPrev; uniform vec2 uTexel; uniform vec4 uDrop; uniform vec2 uForce; uniform float uDamp; uniform float uCell; uniform float uDisc;
float nb(vec2 uv, float hc){ vec2 p = (uv-0.5)*2.0; return dot(p,p) > uDisc*uDisc ? hc : texture(uPrev, uv).r; }
void main(){
  vec2 p = (vUv-0.5)*2.0;
  if (dot(p,p) > uDisc*uDisc){ o = vec4(0); return; }
  vec4 s = texture(uPrev, vUv);
  float hc = s.r;
  float hl = nb(vUv-vec2(uTexel.x,0.0),hc), hr = nb(vUv+vec2(uTexel.x,0.0),hc);
  float hd = nb(vUv-vec2(0.0,uTexel.y),hc), hu = nb(vUv+vec2(0.0,uTexel.y),hc);
  float avg = (hl+hr+hd+hu)*0.25;
  float v = s.g + (avg - hc)*1.9;
  v *= uDamp;
  float rr = length(p);
  v += dot(uForce, p) * (0.35 + 0.65*smoothstep(0.5, 1.0, rr/uDisc));
  float h = mix(hc, avg, 0.022) + v;
  if (uDrop.w != 0.0){
    float dd = max(0.0, 1.0 - length(vUv - uDrop.xy)/uDrop.z);
    dd = 0.5 - cos(dd*3.14159265)*0.5;
    h += dd*uDrop.w;
  }
  h *= 0.9997;
  float hl2 = nb(vUv-vec2(2.0*uTexel.x,0.0),hc), hr2 = nb(vUv+vec2(2.0*uTexel.x,0.0),hc);
  float hd2 = nb(vUv-vec2(0.0,2.0*uTexel.y),hc), hu2 = nb(vUv+vec2(0.0,2.0*uTexel.y),hc);
  float gx = 0.5*(hr-hl)/(2.0*uCell) + 0.5*(hr2-hl2)/(4.0*uCell);
  float gz = 0.5*(hu-hd)/(2.0*uCell) + 0.5*(hu2-hd2)/(4.0*uCell);
  o = vec4(h, v, gx, gz);
}`;

// ---- direct sunlight into light domain (4x supersampled)
const FS_DIRECT = HDR + COMMON + `in vec2 vUv; out vec4 o;
uniform vec4 uDom; // local cx cz size, lscale
uniform vec2 uGlassW; uniform float uSinEl; uniform float uTexelCm;
float lit(vec2 pl){
  if (length(pl) < uG2.w) return 0.0;
  vec3 p = vec3(pl.x, 0.0, pl.y);
  return hitBowl(p, uL, 0.0, 0.0, uG.z, -1.0) < 1e8 ? 0.0 : 1.0;
}
void main(){
  vec2 pl = uDom.xy + (vUv-0.5)*uDom.z;
  float e = 0.3*uTexelCm + max(length(pl) - uG2.w, 0.0)*0.011;
  float m = 0.125*(lit(pl+e*vec2(-0.94,-0.34))+lit(pl+e*vec2(0.94,0.34))+lit(pl+e*vec2(-0.34,0.94))+lit(pl+e*vec2(0.34,-0.94))
                  +lit(pl+e*vec2(-0.45,-0.45))+lit(pl+e*vec2(0.45,0.45))+lit(pl+e*vec2(-0.2,0.5))+lit(pl+e*vec2(0.2,-0.5)));
  float wm = windowMask(vec3(pl.x+uGlassW.x, 0.0, pl.y+uGlassW.y));
  o = vec4(vec3(m*wm*uSinEl*uDom.w), 1.0);
}`;

// ---- photon (caustic) mesh
const VS_PHOTON = HDR + COMMON + `
uniform int uN; uniform vec3 uSu; uniform vec3 uSv; uniform vec4 uSrc; uniform vec4 uDom;
uniform float uNg; uniform float uNw; uniform int uMode; uniform vec2 uGlassW;
out vec2 vSrc; out float vPid; flat out float vPidF; out float vW;
void main(){
  int i = gl_VertexID % uN, j = gl_VertexID / uN;
  vec2 f = vec2(float(i), float(j))/float(uN-1);
  vec2 s = mix(uSrc.xy, uSrc.zw, f);
  vec3 o = uSu*s.x + uSv*s.y + uL*60.0;
  vec3 d = -uL;
  int m = M_AIR; float thr = 1.0; float pid = 0.0; bool touched = false;
  vec2 land = vec2(0.0); float w = 0.0; bool done = false;
  for (int k=0;k<12;k++){
    float t; int sid = nextEvent(o,d,m,t);
    if (sid == 0){ land = o.xz; pid = -1.0; done = true; break; }
    vec3 p = o + d*t;
    if (sid == 3 && m == M_GLASS){
      float ci0 = -d.y; float F0 = fresnelU(ci0, uNg);
      if (F0 >= 1.0){ d = reflect(d, vec3(0,1,0)); o = p + vec3(0,2e-3,0); pid = mod(pid*8.0 + 7.0, 65521.0); continue; }
      thr *= 1.0 - F0;
    }
    if (sid == 3){ land = p.xz; if (touched){ w = thr; } else pid = -1.0; done = true; break; }
    vec3 n; int m2; int kind = iface(p, sid, m, n, m2);
    if (kind == 1){ m = m2; o = p + d*2e-3; pid = mod(pid*8.0 + float(sid), 65521.0); continue; }
    if (uMode == 1 && touched){ land = p.xz; pid = -1.0; done = true; break; }
    touched = true;
    float n1 = (m==M_GLASS)?uNg:((m==M_WATER)?uNw:1.0);
    float n2 = (m2==M_GLASS)?uNg:((m2==M_WATER)?uNw:1.0);
    vec3 nn = dot(d,n) < 0.0 ? n : -n;
    float ci = -dot(d,nn), eta = n1/n2;
    float F = fresnelU(ci, eta);
    if (uMode == 1){
      if (sid != 1){ land = p.xz; pid = -1.0; done = true; break; }
      d = reflect(d, nn); o = p + nn*2e-3; thr = F; pid = 1.0; continue;
    }
    vec3 td = refract(d, nn, eta);
    if (dot(td,td) < 0.5){ d = reflect(d, nn); o = p + nn*2e-3; pid = mod(pid*8.0 + 7.0, 65521.0); continue; }
    thr *= (1.0 - F);
    if (m == M_GLASS) thr *= exp(-t*0.012);
    d = td; o = p - nn*2e-3; m = m2;
    pid = mod(pid*8.0 + float(sid), 65521.0);
  }
  if (!done){ land = o.xz; pid = -1.0; }
  vSrc = s; vPid = pid; vPidF = pid; vW = w;
  vec2 c = (land - uDom.xy)/uDom.z*2.0;
  gl_Position = vec4(c, pid < 0.0 ? 2.0 : 0.0, 1.0);
}`;
const FS_PHOTON = HDR + `in vec2 vSrc; in float vPid; flat in float vPidF; in float vW; out vec4 o;
uniform float uTexelArea; uniform float uScale;
void main(){
  if (vPid < 0.0 || vW <= 0.0 || abs(vPid - vPidF) > 0.01) discard;
  vec2 dx = dFdx(vSrc), dy = dFdy(vSrc);
  float a = abs(dx.x*dy.y - dx.y*dy.x);
  float E = min(vW * a / uTexelArea, 160.0);
  o = vec4(vec3(E*uScale), 1.0);
}`;

// ---- variable blur (sun angular size)
const FS_BLUR = HDR + `in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform vec2 uDir; uniform vec4 uDom; uniform float uTexelCm; uniform float uR0; uniform float uChroma;
void main(){
  vec2 pl = uDom.xy + (vUv-0.5)*uDom.z;
  float dist = max(length(pl) - uR0, 0.0);
  float rad = clamp(0.9 + dist*0.0055/uTexelCm, 0.9, 7.0);
  vec4 acc = vec4(0); float ws = 0.0;
  for (int k=-4;k<=4;k++){
    float x = float(k)*0.5;
    float w = exp(-x*x*0.5);
    acc += texture(uTex, vUv + uDir*x*rad)*w; ws += w;
  }
  vec3 c = acc.rgb/ws;
  float l = (c.r + c.g + c.b)/3.0;
  c = l + (c - l)*uChroma;
  o = vec4(max(c, vec3(0.0)), 1.0);
}`;

// ---- main scene
const FS_SCENE = HDR + COMMON + `in vec2 vUv; out vec4 o;
uniform vec3 uCamPos, uCamR, uCamU, uCamF; uniform vec2 uTan;
uniform vec2 uGlassW; uniform vec3 uSunCol; uniform float uSunI; uniform float uSinEl;
uniform sampler2D uLight; uniform vec4 uDomW; uniform vec2 uJit; uniform vec2 uRes;
uniform int uFallback;

float vnoise(vec2 p){ vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.0-2.0*f);
  return mix(mix(hash12(i),hash12(i+vec2(1,0)),u.x), mix(hash12(i+vec2(0,1)),hash12(i+vec2(1,1)),u.x), u.y); }
float fbm(vec2 p){ float s=0.0, a=0.5; for(int i=0;i<4;i++){ s+=a*vnoise(p); p=p*2.03+vec2(17.1,3.7); a*=0.5; } return s; }

vec3 lightAt(vec2 xz){
  vec2 uv = (xz - uDomW.xy)/uDomW.z + 0.5;
  if (uv.x<0.0||uv.y<0.0||uv.x>1.0||uv.y>1.0) return vec3(uSinEl*windowMask(vec3(xz.x,0.0,xz.y)));
  return texture(uLight, uv).rgb / uDomW.w;
}
// wood albedo; returns albedo, outputs bump gradient
vec3 wood(vec2 wp, out vec2 bump, out float spec){
  float ca = 0.83, sa = 0.56;
  vec2 q = vec2(ca*wp.x - sa*wp.y, sa*wp.x + ca*wp.y);
  float pw = 5.6;
  float pidx = floor(q.y/pw), pv = q.y - pidx*pw;
  float r1 = hash12(vec2(pidx,3.7)), r2 = hash12(vec2(pidx,9.1)), r3 = hash12(vec2(pidx,1.3));
  float segL = 60.0 + 60.0*r3;
  float sx = q.x + r1*97.0;
  float seg = floor(sx/segL), su = sx - seg*segL;
  float r4 = hash12(vec2(pidx, seg+4.0));
  float warp = fbm(vec2(sx*0.028, (pv + r4*20.0)*0.22))*3.2 + 0.5*sin(sx*0.05 + r4*6.0);
  float ring = (pv + r4*17.0)*0.5 + warp + 0.5*fbm(vec2(sx*0.11, pv*0.45));
  float f = fract(ring);
  float late = smoothstep(0.45, 0.85, f)*(1.0 - smoothstep(0.88, 1.0, f));
  float fine = vnoise(vec2(sx*0.35, pv*16.0 + r4*40.0));
  float fine2 = vnoise(vec2(sx*0.9, pv*45.0));
  float pores = smoothstep(0.74, 0.93, vnoise(vec2(sx*3.2, pv*52.0)));
  float flecks = smoothstep(0.86, 0.97, vnoise(vec2(sx*1.6 + pv*0.3, pv*9.0 + sx*0.02)));
  vec3 base = vec3(0.64, 0.33, 0.185);
  base *= 0.78 + 0.34*r4; base.g *= 0.9 + 0.18*r1; base.b *= 0.85 + 0.3*r2;
  base.r *= 0.97 + 0.07*r2; base.b *= 0.9 + 0.2*r3;
  float gc = 0.5 + 0.9*vnoise(vec2(sx*0.02, pidx*3.1 + pv*0.3));
  float lines = (1.0 - smoothstep(0.0, 0.035, abs(fract(ring*2.0 + 0.3*fine) - 0.5)));
  base *= 1.0 - (0.10*late + 0.10*lines)*gc - 0.03*fine - 0.02*fine2 - 0.06*pores - 0.07*flecks;
  // a few soft stains
  float st = smoothstep(0.62, 0.8, fbm(wp*0.22 + 11.0)) * smoothstep(0.55, 0.75, vnoise(wp*0.05 + 3.0));
  base = mix(base, base*vec3(0.88, 0.72, 0.6), st*0.6);
  base *= 0.84 + 0.3*fbm(wp*0.09 + 3.0);
  float seam = min(pv, pw - pv), seam2 = min(su, segL - su);
  float sm = smoothstep(0.0, 0.03, seam) * mix(0.7, 1.0, smoothstep(0.0, 0.03, seam2));
  base *= mix(0.86, 1.0, sm);
  // dents / small pits
  vec2 dc = floor(wp/2.6), df = fract(wp/2.6);
  vec2 hd = hash22(dc);
  float dent = 0.0; vec2 dg = vec2(0);
  if (hd.x < 0.22){
    vec2 cp = 0.2 + 0.6*hash22(dc+5.3);
    vec2 dv = (df - cp)*2.6;
    float r = 0.035 + 0.075*hd.y;
    float dd = length(dv);
    dent = 1.0 - smoothstep(r*0.5, r, dd);
    dg = dv/max(dd,1e-3) * (1.0-smoothstep(0.0, r, abs(dd-r*0.8)))*0.6;
  }
  // scratches
  vec2 sc = floor(wp/9.0); vec2 hs = hash22(sc+11.0);
  float scr = 0.0;
  if (hs.x < 0.45){
    float an = hs.y*6.283; vec2 dir = vec2(cos(an), sin(an));
    vec2 lp = wp - (sc + 0.5)*9.0;
    float along = dot(lp, dir), across = dot(lp, vec2(-dir.y, dir.x));
    scr = (1.0 - smoothstep(0.004, 0.02, abs(across))) * (1.0 - smoothstep(1.0, 3.5, abs(along)));
  }
  base *= 1.0 - 0.5*dent;
  base = mix(base, base*vec3(1.08,1.12,1.15), scr*0.6);
  bump = dg + vec2(fine2-0.5, fine-0.5)*0.03;
  spec = (0.55 + 0.45*fine) * (1.0 - 0.6*pores) * mix(1.0, 0.4, 1.0-sm) + scr*0.6;
  return base;
}
vec3 envMap(vec3 d){
  float up = d.y;
  vec3 col = mix(vec3(0.3,0.2,0.12), vec3(1.0,0.78,0.55), smoothstep(-0.3, 0.25, up));
  col = mix(col, vec3(0.75,0.66,0.56), smoothstep(0.45, 0.95, up));
  vec3 Lh = normalize(vec3(uL.x, 0.0, uL.z));
  vec2 dh = normalize(d.xz + 1e-5);
  float ca = dot(dh, Lh.xz);
  float sa = dh.x*Lh.z - dh.y*Lh.x;
  float a = atan(sa, ca);
  float el = asin(clamp(d.y,-1.0,1.0));
  float win = (1.0-smoothstep(0.84,0.9,abs(a))) * smoothstep(0.02,0.06,el) * (1.0-smoothstep(0.98,1.05,el));
  float mull = smoothstep(0.012, 0.02, abs(fract(a*1.6+0.5)-0.5)) * smoothstep(0.01, 0.018, abs(el - 0.55));
  vec3 sky = mix(vec3(2.6,2.3,1.9), vec3(1.6,1.9,2.4), smoothstep(0.1, 0.9, el));
  col = mix(col, sky*mull, win);
  float sd = max(dot(d, uL), 0.0);
  col += uSunCol * (min(3000.0*pow(sd, 8000.0), 300.0) + 10.0*pow(sd, 90.0) + 1.2*pow(sd, 8.0));
  return col;
}
vec3 shadeTable(vec3 P, vec3 rd, bool full){
  vec2 gl = P.xz - uGlassW;
  float rho = length(gl);
  vec3 Lt = lightAt(P.xz);
  vec2 bump = vec2(0); float spec = 0.5;
  vec3 alb = full ? wood(P.xz, bump, spec) : vec3(0.56,0.31,0.13);
  // ambient occlusion near / under the glass
  float ao = 1.0 - 0.3*exp(-max(rho - uG2.w, 0.0)/0.5) - 0.15*exp(-max(rho-uG2.w,0.0)/3.0);
  if (rho < uG2.w) ao = 0.8;
  vec3 amb = vec3(0.235, 0.135, 0.078) * ao;
  if (rho < uG2.w) Lt += vec3(0.6, 0.55, 0.45) * uSinEl * (1.0-smoothstep(uG2.w-0.6,uG2.w,rho));
  vec3 col = alb * uSunI * (uSunCol * Lt + amb);
  if (full){
    vec3 n = normalize(vec3(-bump.x, 1.0, -bump.y));
    vec3 r = reflect(rd, n);
    float F = 0.04 + 0.96*pow(1.0 - max(dot(-rd, n), 0.0), 5.0);
    vec3 e = envMap(r);
    e = min(e, vec3(30.0));
    col += e * F * 0.45 * spec * vec3(1.0,0.93,0.85);
    // sun glint on varnish
    vec3 hv = normalize(uL - rd);
    float nh = max(dot(n, hv), 0.0);
    col += uSunCol * uSunI * Lt * (0.05*pow(nh, 60.0) + 0.25*pow(nh, 900.0)) * spec;
  }
  return col;
}
vec3 envOrTable(vec3 pl, vec3 d){
  if (d.y < -0.01){
    float t = -pl.y/d.y;
    vec3 P = pl + d*t; P.xz += uGlassW;
    return shadeTable(P, d, false);
  }
  return envMap(d);
}
// Pose atlas: each animated vertex uses two RGBA texels (position+U, normal+V).
// A preorder BVH uses a skip pointer for stackless traversal. Bounds cover all poses.
uniform sampler2D uFishMotion, uFishTree, uFishAlbedo, uSarasaAlbedo, uFishNormal;
uniform ivec4 uFishMeta; // width, frame count, vertices, BVH nodes
uniform vec4 uFishA, uFishB, uPoseA, uPoseB;
vec4 fishFetch(sampler2D tex, int ptr){
  return texelFetch(tex,ivec2(ptr%uFishMeta.x,ptr/uFishMeta.x),0);
}
vec3 fishLocal(vec3 p, vec2 axis){
  return vec3(dot(p.xz,axis),p.y,dot(p.xz,vec2(-axis.y,axis.x)));
}
bool fishBox(vec3 o,vec3 inv,vec3 lo,vec3 hi,float limit){
  vec3 a=(lo-o)*inv,b=(hi-o)*inv;
  vec3 l=min(a,b),h=max(a,b);
  return max(max(l.x,l.y),max(l.z,0.0))<=min(min(h.x,h.y),min(h.z,limit));
}
vec4 fishVertex(int i, int off0, int off1, float w){
  return mix(fishFetch(uFishMotion,off0+i),fishFetch(uFishMotion,off1+i),w);
}
bool meshFish(vec3 org, vec3 dir, vec4 fish, vec4 pose, inout float best, out vec3 col){
  vec3 o=fishLocal(org-fish.xyz,pose.xy)/fish.w;
  vec3 d=fishLocal(dir,pose.xy)/fish.w;
  vec3 inv=1.0/(d+vec3(1e-9));
  int f=int(pose.z), off0=f*uFishMeta.z*2, off1=((f+1)%uFishMeta.y)*uFishMeta.z*2;
  float blend=fract(pose.z), tBest=best;
  ivec3 hit=ivec3(-1); vec2 bary=vec2(0.0);
  int j=0;
  for(int step=0;step<800 && j<uFishMeta.w;step++){
    vec4 lo=fishFetch(uFishTree,j*2), hi=fishFetch(uFishTree,j*2+1);
    if(!fishBox(o,inv,lo.xyz,hi.xyz,tBest)){j=int(hi.w);continue;}
    j++;
    if(lo.w<0.0) continue;
    int tri=int(lo.w)+uFishMeta.w*2;
    for(int k=0;k<4;k++){
      vec4 packedTri=fishFetch(uFishTree,tri+k);
      ivec3 ix=ivec3(packedTri.xyz)*2;
      vec3 a=fishVertex(ix.x,off0,off1,blend).xyz;
      vec3 e=fishVertex(ix.y,off0,off1,blend).xyz-a;
      vec3 g=fishVertex(ix.z,off0,off1,blend).xyz-a;
      vec3 p=cross(d,g), r=o-a, q=cross(r,e);
      float det=dot(e,p);
      if(abs(det)>1e-7){
        vec2 uv=vec2(dot(r,p),dot(d,q))/det;
        float t=dot(g,q)/det;
        if(uv.x>=0.0 && uv.y>=0.0 && uv.x+uv.y<=1.0 && t>0.001 && t<tBest){tBest=t;hit=ix;bary=uv;}
      }
      if(packedTri.w>0.5)break;
    }
  }
  if(hit.x<0)return false;
  best=tBest;
  vec3 w=vec3(1.0-bary.x-bary.y,bary);
  vec4 na=fishVertex(hit.x+1,off0,off1,blend), nb=fishVertex(hit.y+1,off0,off1,blend), nc=fishVertex(hit.z+1,off0,off1,blend);
  vec4 pa=fishVertex(hit.x,off0,off1,blend), pb=fishVertex(hit.y,off0,off1,blend), pc=fishVertex(hit.z,off0,off1,blend);
  vec2 ua=vec2(pa.w,na.w), ub=vec2(pb.w,nb.w), uc=vec2(pc.w,nc.w);
  vec2 uv=ua*w.x+ub*w.y+uc*w.z;
  vec3 n=normalize(na.xyz*w.x+nb.xyz*w.y+nc.xyz*w.z);
  vec3 base;
  if(pose.w>.5){
    base=textureLod(uSarasaAlbedo,uv,.9).rgb;
    // The posed triangle's UV frame keeps the original scale relief attached as it swims.
    vec2 du=ub-ua,dv=uc-ua; float det=du.x*dv.y-du.y*dv.x;
    vec3 e1=pb.xyz-pa.xyz,e2=pc.xyz-pa.xyz;
    vec3 tangent=(e1*dv.y-e2*du.y)*sign(det);
    tangent-=n*dot(n,tangent);
    if(abs(det)>1e-9 && dot(tangent,tangent)>1e-14){
      tangent=normalize(tangent);
      vec3 bitangent=cross(n,tangent)*sign(dot(cross(e1,e2),n)*det);
      vec3 map=textureLod(uFishNormal,uv,1.0).xyz*2.0-1.0;
      n=normalize(n*map.z+.433*(tangent*map.x+bitangent*map.y));
    }
  }else{base=textureLod(uFishAlbedo,uv,.9).rgb;}
  n=normalize(vec3(n.x*pose.x-n.z*pose.y,n.y,n.x*pose.y+n.z*pose.x));
  if(dot(n,dir)>0.0)n=-n;
  vec3 litDir=normalize(vec3(uL.x*0.78,uL.y+0.46,uL.z*0.78));
  float lambert=max(dot(n,litDir),0.0);
  float spec=pow(max(dot(n,normalize(litDir-dir)),0.0),36.0);
  vec3 at=org+dir*tBest;
  vec3 wave=waterS(at.xz);
  float glitter=clamp(0.9-2.6*dot(wave.yz,wave.yz)+0.4*wave.y,0.6,1.12);
  col=base*((.34+.22*max(n.y,0.0))*vec3(.97,1.0,1.06)+lambert*1.58*glitter*uSunCol);
  col+=vec3(1.0,.87,.65)*spec*.24;
  return true;
}
uniform sampler2D uWetWall;
uniform vec4 uFalling[${MAX_FALLS}];
uniform int uFallCount;
uniform float uWet;
struct WallDetail { vec3 normal; float wetness; float bead; };
WallDetail wetWallAt(vec3 p,vec3 n){
  float u=fract((atan(p.x,p.z)+uRot)/6.2831853);
  float slot=u*48.0;
  int i=int(slot);
  vec4 l=texelFetch(uWetWall,ivec2(i,0),0), r=texelFetch(uWetWall,ivec2((i+1)%48,0),0);
  vec4 film=mix(l,r,fract(slot));
  float speck=vnoise(vec2(u*456.0,p.y*31.0));
  float trace=1.0-smoothstep(-.055,.11,p.y-film.x+(speck-.45)*.19);
  float wet=trace*film.y*(.30+.70*speck)*smoothstep(uG2.y-.05,uG2.y+.25,p.y);
  vec2 warp=vec2(0); float edge=0.0;
  for(int j=-1;j<=1;j++){
    int ix=(i+j+48)%48;
    vec4 b=texelFetch(uWetWall,ivec2(ix,1),0);
    if(b.y<0.015)continue;
    float delta=slot-(float(i+j)+b.z);
    vec2 q=vec2(delta*6.2831853*rIn(p.y)/48.0,(p.y-b.x)*.75)/b.y;
    float rr=dot(q,q);
    if(rr>1.12)continue;
    float mask=1.0-smoothstep(.83,1.12,rr);
    warp+=vec2(q.x,-q.y)*mask*.53;
    edge=max(edge,mask*(.27+.73*smoothstep(.18,.91,rr)));
  }
  vec3 tang=normalize(vec3(p.z,0,-p.x));
  vec3 v=normalize(cross(tang,n));
  warp+=wet*.11*vec2(speck-.5,sin(u*714.0+p.y*3.0));
  return WallDetail(normalize(n+warp.x*tang+warp.y*v),wet,edge);
}
vec4 fallingDrop(vec3 o,vec3 d,float limit){
  vec4 color=vec4(0);
  for(int i=0;i<uFallCount;i++){
    vec4 b=uFalling[i]; vec3 delta=b.xyz-o;
    float along=dot(delta,d), rr=b.w*b.w-dot(delta,delta)+along*along;
    if(rr<0.0 || along<0.0)continue;
    float t=along-sqrt(rr);
    if(t<=.002||t>=limit)continue;
    vec3 n=normalize(o+d*t-b.xyz);
    vec3 ref=reflect(d,n);
    float shine=pow(max(dot(ref,uL),0.0),30.0);
    float edge=pow(1.0-abs(dot(d,n)),2.2);
    color=vec4(envMap(ref)*(.14+.38*edge)+shine*uSunCol*1.75,.23+.45*edge+.29*shine);
    limit=t;
  }
  return color;
}
vec3 traceCam(vec3 o, vec3 d){
  int m = M_AIR; vec3 thr = vec3(1.0), acc = vec3(0.0);
  for (int k=0;k<11;k++){
    float t; int sid = nextEvent(o,d,m,t);
    if(m==M_CAV && uFallCount>0){
      vec4 bead=fallingDrop(o,d,t);
      acc+=thr*bead.rgb*bead.a; thr*=1.0-bead.a;
    }
    if (m == M_WATER && uFishMeta.x>0){
      float tf=t; vec3 a,b;
      bool ha=meshFish(o,d,uFishA,uPoseA,tf,a);
      bool hb=meshFish(o,d,uFishB,uPoseB,tf,b);
      if(ha || hb) return acc+thr*exp(-tf*vec3(.015,.005,.003))*(hb?b:a);
    }
    if (sid == 0){
      if (m == M_AIR){ acc += thr*envMap(d); }
      else acc += thr*envOrTable(o, d)*0.6;
      return acc;
    }
    vec3 p = o + d*t;
    if (m == M_GLASS) thr *= exp(-t*vec3(0.05,0.018,0.03));
    if (m == M_WATER) thr *= exp(-t*vec3(0.012,0.004,0.003));
    if (sid == 3 && m == M_GLASS){
      thr *= 1.0 - 0.6*fresnelU(-d.y, 1.517);
    }
    if (sid == 3){
      vec3 P = p; P.xz += uGlassW;
      acc += thr*shadeTable(P, d, m == M_AIR || k < 6);
      return acc;
    }
    vec3 n; int m2; int kind = iface(p, sid, m, n, m2);
    if (kind == 1){ m = m2; o = p + d*2e-3; continue; }
    WallDetail detail=WallDetail(n,0.0,0.0);
    if(sid==2 && uWet>.01 && (m==M_CAV || m2==M_CAV) && p.y>uG2.y-.08){
      detail=wetWallAt(p,n); n=detail.normal;
    }
    float n1 = (m==M_GLASS)?1.517:((m==M_WATER)?1.333:1.0);
    float n2 = (m2==M_GLASS)?1.517:((m2==M_WATER)?1.333:1.0);
    vec3 nn = dot(d,n) < 0.0 ? n : -n;
    float ci = -dot(d,nn), eta = n1/n2;
    float F = fresnelU(ci, eta);
    vec3 rd = reflect(d, nn);
    vec3 td = refract(d, nn, eta);
    if(sid==6){
      // Stronger, broad window reflection makes the actual rippling surface readable.
      // All of the highlight bending is driven by the same normal as the caustics.
      vec3 skyDir=normalize(vec3(-.36,.78,.51));
      float sky=pow(max(dot(rd,skyDir),0.0),5.0);
      float glint=pow(max(dot(rd,skyDir),0.0),42.0);
      float slope=length(n.xz+uTilt);
      float moving=smoothstep(.032,.29,slope)*(1.0-smoothstep(uSimR-.6,uSimR,length(p.xz)));
      float surface=(.60*sky+.72*glint)*(.12+.74*moving);
      acc+=thr*(vec3(.72,.88,1.0)*surface+vec3(.40,.60,.73)*moving*.075);
    }
    if(detail.wetness+detail.bead>.002){
      float sparkle=pow(max(dot(rd,uL),0.0),21.0);
      vec3 cool=vec3(.62,.75,.82);
      acc+=thr*(cool*detail.wetness*.12+detail.bead*(cool*.17+uSunCol*sparkle*.95));
      thr*=1.0-detail.bead*.17-detail.wetness*.055;
    }
    if (dot(td,td) < 0.5){ d = rd; o = p + nn*2e-3; continue; }
    vec3 rc = (m == M_AIR) ? envOrTable(p, rd) : envOrTable(p, rd)*0.85;
    acc += thr * F * rc;
    thr *= (1.0 - F);
    d = td; o = p - nn*2e-3; m = m2;
  }
  acc += thr*envOrTable(o, d)*0.7;
  return acc;
}
void main(){
  vec2 ndc = vUv*2.0 - 1.0 + uJit;
  vec3 rd = normalize(uCamF + uCamR*ndc.x*uTan.x + uCamU*ndc.y*uTan.y);
  vec3 lo = uCamPos - vec3(uGlassW.x, 0.0, uGlassW.y);
  vec3 c = traceCam(lo, rd);
  c = min(c, vec3(4000.0));
  if (uFallback == 1) c = c/(1.0+c);
  o = vec4(c, 1.0);
}`;

const FS_BRIGHT = HDR + `in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform vec2 uTexel; uniform int uFallback;
vec3 dec(vec3 c){ return uFallback==1 ? c/max(1.0-c, 1e-3) : c; }
void main(){
  vec3 c = vec3(0);
  c += dec(texture(uTex, vUv + uTexel*vec2(-1,-1)).rgb);
  c += dec(texture(uTex, vUv + uTexel*vec2( 1,-1)).rgb);
  c += dec(texture(uTex, vUv + uTexel*vec2(-1, 1)).rgb);
  c += dec(texture(uTex, vUv + uTexel*vec2( 1, 1)).rgb);
  c *= 0.25;
  float l = dot(c, vec3(0.2126,0.7152,0.0722));
  c *= max(l - 1.3, 0.0)/max(l, 1e-4);
  o = vec4(min(c, vec3(200.0)), 1.0);
}`;
const FS_DOWN = HDR + `in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform vec2 uTexel;
void main(){
  vec3 c = texture(uTex, vUv).rgb*0.5;
  c += texture(uTex, vUv + uTexel*vec2(-1,-1)).rgb*0.125;
  c += texture(uTex, vUv + uTexel*vec2( 1,-1)).rgb*0.125;
  c += texture(uTex, vUv + uTexel*vec2(-1, 1)).rgb*0.125;
  c += texture(uTex, vUv + uTexel*vec2( 1, 1)).rgb*0.125;
  o = vec4(c, 1.0);
}`;
const FS_UP = HDR + `in vec2 vUv; out vec4 o; uniform sampler2D uTex; uniform vec2 uTexel; uniform float uK;
void main(){
  vec3 c = vec3(0);
  c += texture(uTex, vUv + uTexel*vec2(-1,-1)).rgb;
  c += texture(uTex, vUv + uTexel*vec2( 1,-1)).rgb;
  c += texture(uTex, vUv + uTexel*vec2(-1, 1)).rgb;
  c += texture(uTex, vUv + uTexel*vec2( 1, 1)).rgb;
  o = vec4(c*0.25*uK, 1.0);
}`;
const FS_FINAL = HDR + `in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform sampler2D uBloom; uniform float uTime; uniform vec2 uRes; uniform int uFallback; uniform float uExpo;
vec3 aces(vec3 x){ return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14), 0.0, 1.0); }
float h(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*.1031); p3 += dot(p3, p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
vec3 tm(vec2 uv){
  vec3 c = texture(uTex, uv).rgb;
  if (uFallback == 1) c = c/max(1.0-c, 1e-3);
  c += texture(uBloom, uv).rgb*0.45;
  c *= uExpo;
  c *= vec3(1.04, 0.99, 0.90);
  vec3 t = aces(c);
  t = pow(t, vec3(1.0/2.2));
  t = mix(t, t*t*(3.0-2.0*t), 0.18);
  t += vec3(0.012, 0.004, -0.006)*(1.0-t);
  return t;
}
float lu(vec3 c){ return dot(c, vec3(0.299,0.587,0.114)); }
void main(){
  vec2 px = 1.0/uRes;
  vec3 cM = tm(vUv);
  vec3 cNW = tm(vUv + px*vec2(-0.5,-0.5)), cNE = tm(vUv + px*vec2(0.5,-0.5));
  vec3 cSW = tm(vUv + px*vec2(-0.5,0.5)), cSE = tm(vUv + px*vec2(0.5,0.5));
  float lM = lu(cM), lNW = lu(cNW), lNE = lu(cNE), lSW = lu(cSW), lSE = lu(cSE);
  float lMin = min(lM, min(min(lNW,lNE), min(lSW,lSE))), lMax = max(lM, max(max(lNW,lNE), max(lSW,lSE)));
  vec3 t = cM;
  if (lMax - lMin > max(0.03, lMax*0.1)){
    vec2 dir = vec2(-((lNW+lNE)-(lSW+lSE)), (lNW+lSW)-(lNE+lSE));
    float rmin = 1.0/(min(abs(dir.x),abs(dir.y)) + max((lNW+lNE+lSW+lSE)*0.03125, 0.0078));
    dir = clamp(dir*rmin, vec2(-6.0), vec2(6.0))*px;
    vec3 A = 0.5*(tm(vUv + dir*(-1.0/6.0)) + tm(vUv + dir*(1.0/6.0)));
    vec3 B = A*0.5 + 0.25*(tm(vUv - dir*0.5) + tm(vUv + dir*0.5));
    float lB = lu(B);
    t = (lB < lMin || lB > lMax) ? A : B;
  }
  float g = h(vUv*uRes + fract(uTime*7.31)*vec2(311.0, 173.0)) - 0.5;
  t += g*0.022;
  o = vec4(clamp(t, 0.0, 1.0), 1.0);
}`;

// ---------------------------------------------------------------- GL helpers
function compile(type, src, name){
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()){
    const log = gl.getShaderInfoLog(s);
    console.error('Shader compile error ['+name+']:\n'+log);
    throw new Error('shader '+name);
  }
  return s;
}
function program(vs, fs, name){
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs, name+'.vs'));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs, name+'.fs'));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()){
    console.error('Link error ['+name+']: '+gl.getProgramInfoLog(p)); throw new Error('link '+name);
  }
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  let unit = 0;
  for (let i=0;i<n;i++){
    const info = gl.getActiveUniform(p, i); const nm = info.name.replace(/\[0\]$/,'');
    u[nm] = {loc: gl.getUniformLocation(p, info.name), type: info.type, size:info.size};
    if (info.type === gl.SAMPLER_2D) u[nm].unit = unit++;
  }
  return {p, u};
}
function use(pr, vals){
  gl.useProgram(pr.p);
  for (const k in vals){
    const e = pr.u[k]; if (!e) continue; const v = vals[k];
    switch(e.type){
      case gl.FLOAT: gl.uniform1f(e.loc, v); break;
      case gl.FLOAT_VEC2: gl.uniform2fv(e.loc, v); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(e.loc, v); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(e.loc, v, 0, 4*e.size); break;
      case gl.INT: gl.uniform1i(e.loc, v); break;
      case gl.INT_VEC4: gl.uniform4iv(e.loc, v); break;
      case gl.SAMPLER_2D: gl.activeTexture(gl.TEXTURE0+e.unit); gl.bindTexture(gl.TEXTURE_2D, v); gl.uniform1i(e.loc, e.unit); break;
    }
  }
}
function makeTarget(w, h, hdr, filter){
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  if (hdr && FLOAT_OK) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
  else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const f = filter || gl.LINEAR;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return {tex, fb, w, h};
}
function freeTarget(t){ if (!t) return; gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
function bindTarget(t){ gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null); gl.viewport(0,0, t ? t.w : canvas.width, t ? t.h : canvas.height); }
function quad(){ gl.drawArrays(gl.TRIANGLES, 0, 3); }

// ---------------------------------------------------------------- fish assets
async function readFish(){
  const response=await fetch('assets/fish-motion.bin');
  if(!response.ok) throw Error('Animated fish asset missing');
  const bin=await response.arrayBuffer();
  const [width,frames,vertices,nodes,poseSize,treeSize]=new Uint32Array(bin,0,6);
  if(bin.byteLength!==24+4*(poseSize+treeSize))throw Error('Invalid fish atlas');
  const load=async name=>{const img=new Image();img.src='assets/'+name+'.png';await img.decode();return img;};
  const [image,sarasa,normal]=await Promise.all(['fish-color','fish-sarasa','fish-normal'].map(load));
  const poses=new Float32Array(bin,24,poseSize);
  const tailTrack=bakeTailTrack(poses,frames,vertices);
  return {width,frames,vertices,nodes,poses,tailTrack,tree:new Float32Array(bin,24+4*poseSize,treeSize),envelope:fishEnvelope(poses,frames*vertices),image,sarasa,normal};
}
function uploadFish(){
  const dataTex = pixels=>{
    const t=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,t);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,fishData.width,pixels.length/4/fishData.width,0,gl.RGBA,gl.FLOAT,pixels);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
    return t;
  };
  T.fishMotion=dataTex(fishData.poses); T.fishTree=dataTex(fishData.tree);
  for(const [key,img,format] of [['fishAlbedo',fishData.image,gl.SRGB8_ALPHA8],['sarasaAlbedo',fishData.sarasa,gl.SRGB8_ALPHA8],['fishNormal',fishData.normal,gl.RGBA8]]){
    T[key]=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,T[key]);
    gl.texImage2D(gl.TEXTURE_2D,0,format,gl.RGBA,gl.UNSIGNED_BYTE,img);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
  }
}
// Follow the same tail vertices across the baked Swim_Slow clip, including its loop seam.
function bakeTailTrack(poses,frames,vertices){
  let min=Infinity;for(let i=0;i<vertices;i++)min=Math.min(min,poses[i*8]);
  const tips=[];for(let i=0;i<vertices;i++)if(poses[i*8]<min+.07)tips.push(i);
  return Array.from({length:frames},(_,f)=>{const v=[0,0,0];for(const i of tips){const p=(f*vertices+i)*8;for(let k=0;k<3;k++)v[k]+=poses[p+k]/tips.length;}return v;});
}
const previousTails=[null,null];
function driveFishWakes(dt){
  updateFish();
  for(let i=0;i<2;i++){
    const [x,y,z,scale]=fishUniforms[i?'uFishB':'uFishA'],[dx,dz,phase]=fishUniforms[i?'uPoseB':'uPoseA'];
    const j=Math.floor(phase),w=phase-j,a=fishData.tailTrack[j],b=fishData.tailTrack[(j+1)%fishData.frames];
    const tail=a.map((p,k)=>scale*(p+(b[k]-p)*w));
    const tx=x+dx*tail[0]-dz*tail[2],tz=z+dz*tail[0]+dx*tail[2],ty=y+tail[1];
    const old=previousTails[i];previousTails[i]={x,z,side:tail[2]};if(!old)continue;
    const beat=clamp((tail[2]-old.side)/dt,-12,12),swim=((x-old.x)*dx+(z-old.z)*dz)/dt;
    const atten=Math.exp(-Math.max(0,G.W+surface.at(tx,tz)-ty)/3.4);
    surface.wake(tx,tz,atten*(-42*dz*beat-13*dx*swim),atten*(42*dx*beat-13*dz*swim),.56+.05*scale,dt);
  }
}
function fishPosition(t,i){
  t+=ENTRY.swimPhase;
  const q=i ? 2.35-t*.51 : .81+t*.48;
  const r=(i?2.77:3.18)+.77*Math.sin(t*.37+i*2.9);
  return [Math.cos(q)*r, (i?5.75:4.52)+.62*Math.sin(t*.73+i*.8), Math.sin(q)*r*.94];
}
function fishEnvelope(poses,count){
  let xz=0, bottom=Infinity, top=-Infinity;
  for(let vertex=0;vertex<count;vertex++){
    const j=vertex*8;
    xz=Math.max(xz,Math.hypot(poses[j],poses[j+2]));
    bottom=Math.min(bottom,poses[j+1]);
    top=Math.max(top,poses[j+1]);
  }
  return {xz,bottom,top};
}
function separatedFish(t,envelope){
  const a=fishPosition(t,0), b=fishPosition(t,1);
  // All baked poses (including fins and tails) fit inside these cylindrical envelopes.
  // When the cylinders approach in XZ, separate them in height instead.
  const horizontalGap=Math.hypot(b[0]-a[0],b[2]-a[2])-envelope.xz*(FISH_SCALE[0]+FISH_SCALE[1]);
  const k=clamp((horizontalGap-FISH_CLEARANCE)/FISH_LOOKAHEAD,0,1);
  const anticipation=1-k*k*(3-2*k);
  const safeGap=envelope.top*FISH_SCALE[0]-envelope.bottom*FISH_SCALE[1]+FISH_CLEARANCE;
  const adjust=Math.max(0,safeGap-(b[1]-a[1]))*.5*anticipation;
  a[1]-=adjust; b[1]+=adjust;
  return [a,b];
}
function updateFish(){
  const t=S.time, centers=separatedFish(t,fishData.envelope);
  for(let i=0;i<2;i++){
    const a=centers[i], b=fishPosition(t+.01,i);
    const d=Math.hypot(b[0]-a[0],b[2]-a[2]);
    const phase=(((t+ENTRY.swimPhase)*(i?.23:.20)+(i?.58:.19))%1)*fishData.frames;
    // The imported mesh faces +X (dense head at +X, forked tail at -X).
    fishUniforms[i?'uFishB':'uFishA']=[...a,FISH_SCALE[i]];
    fishUniforms[i?'uPoseB':'uPoseA']=[(b[0]-a[0])/d,(b[2]-a[2])/d,phase,i?1:0];
  }
}

// ---------------------------------------------------------------- init
function initGL(){
  gl = canvas.getContext('webgl2', {antialias:false, alpha:false, depth:false, stencil:false, premultipliedAlpha:false, preserveDrawingBuffer:false, powerPreference:'high-performance'});
  if (!gl){ document.getElementById('err').style.display='flex'; return false; }
  const debug=gl.getExtension('WEBGL_debug_renderer_info');
  softwareGL=!!debug && /swiftshader|llvmpipe|software|basic render/i.test(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL));
  if(softwareGL && !inspect) renderScale=Math.min(renderScale,.52);
  FLOAT_OK = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
  if (FLOAT_OK){
    // verify a half-float target is actually renderable
    const t = makeTarget(4,4,true); gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    FLOAT_OK = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); freeTarget(t);
  }
  progs.sim = program(VS_QUAD, FS_SIM, 'sim');
  progs.direct = program(VS_QUAD, FS_DIRECT, 'direct');
  progs.photon = program(VS_PHOTON, FS_PHOTON, 'photon');
  progs.blur = program(VS_QUAD, FS_BLUR, 'blur');
  progs.scene = program(VS_QUAD, FS_SCENE, 'scene');
  progs.bright = program(VS_QUAD, FS_BRIGHT, 'bright');
  progs.down = program(VS_QUAD, FS_DOWN, 'down');
  progs.up = program(VS_QUAD, FS_UP, 'up');
  progs.fin = program(VS_QUAD, FS_FINAL, 'final');
  VAO = gl.createVertexArray(); gl.bindVertexArray(VAO);
  if (FLOAT_OK){
    T.simA = makeTarget(SIM_N, SIM_N, true); T.simB = makeTarget(SIM_N, SIM_N, true);
    for (const t of [T.simA, T.simB]){ bindTarget(t); gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT); }
  } else {
    T.simA = makeTarget(1,1,false); bindTarget(T.simA); gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT); T.simB = T.simA;
  }
  LIGHT_N = softwareGL&&!inspect ? 512 : isMobile() ? 768 : 1280;
  T.lightA = makeTarget(LIGHT_N, LIGHT_N, true); T.lightB = makeTarget(LIGHT_N, LIGHT_N, true);
  buildPhotonMesh(softwareGL&&!inspect ? 136 : isMobile() ? 176 : 288);
  uploadFish();
  T.slosh=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,T.slosh);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA16F,surface.n,surface.n,0,gl.RGBA,gl.FLOAT,surface.pixels);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  T.wetWall=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,T.wetWall);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA32F,WET_SLOTS,2,0,gl.RGBA,gl.FLOAT,wallData);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  resize(true);
  return true;
}
function isMobile(){ return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints>1 && Math.min(screen.width,screen.height)<900); }
function buildPhotonMesh(N){
  photonN = N;
  const idx = new Uint32Array((N-1)*(N-1)*6); let k = 0;
  for (let j=0;j<N-1;j++) for (let i=0;i<N-1;i++){
    const a = j*N+i, b = a+1, c = a+N, d = c+1;
    idx[k++]=a; idx[k++]=b; idx[k++]=d; idx[k++]=a; idx[k++]=d; idx[k++]=c;
  }
  if (idxBuf) gl.deleteBuffer(idxBuf);
  idxBuf = gl.createBuffer(); gl.bindVertexArray(VAO);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  idxCount = idx.length;
}
function resize(force){
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = Math.max(1, Math.round(canvas.clientWidth * dpr * renderScale));
  const ch = Math.max(1, Math.round(canvas.clientHeight * dpr * renderScale));
  if (!force && cw === canvas.width && ch === canvas.height) return;
  canvas.width = cw; canvas.height = ch; W = cw; H = ch;
  freeTarget(T.hdr); T.hdr = makeTarget(W, H, true);
  if (T.bloom) T.bloom.forEach(freeTarget);
  T.bloom = []; let bw = W>>1, bh = H>>1;
  for (let i=0;i<5;i++){ T.bloom.push(makeTarget(Math.max(bw,1), Math.max(bh,1), true)); bw >>= 1; bh >>= 1; }
  setupCamera();
}

// ---------------------------------------------------------------- camera
function norm(v){ const l = Math.hypot(v[0],v[1],v[2]); return [v[0]/l,v[1]/l,v[2]/l]; }
function setupCamera(){
  const box=canvas.getBoundingClientRect(), aspect=box.width/box.height, portrait=aspect<.86;
  if(S.tgtP!==portrait || !S.tgt){
    S.tgtP=portrait;
    if(viewIndex===0){
      const r=portrait?-.4:ENTRY.right, z=portrait?-1.7:ENTRY.toward;
      const c=Math.cos(S.yaw),s=Math.sin(S.yaw);
      S.tgt=[S.glass[0]+r*c+z*s,5.3,S.glass[1]-r*s+z*c];
    }else{
      // Aim at the midpoint of the projected rim-to-foot silhouette, not the waterline or shadow.
      S.tgt=[S.glass[0],views[viewIndex][2],S.glass[1]];
    }
  }
  const pitch=S.pitch, yaw=S.yaw, dist=39;
  const target=S.tgt;
  const pos=[target[0]+dist*Math.cos(pitch)*Math.sin(yaw),target[1]+dist*Math.sin(pitch),target[2]+dist*Math.cos(pitch)*Math.cos(yaw)];
  const f=norm(target.map((v,i)=>v-pos[i]));
  const r=[Math.cos(yaw),0,-Math.sin(yaw)];
  const u=[r[1]*f[2]-r[2]*f[1],r[2]*f[0]-r[0]*f[2],r[0]*f[1]-r[1]*f[0]];
  const ty=portrait?0.263/Math.max(aspect,.38):.39;
  S.cam={pos,f,r,u,tan:[ty*aspect,ty]};
  needsDraw=true;
}
function camRay(cx, cy){
  const b=canvas.getBoundingClientRect();
  const x=((cx-b.left)/b.width)*2-1, y=1-((cy-b.top)/b.height)*2;
  const c = S.cam;
  const d = norm([c.f[0]+c.r[0]*x*c.tan[0]+c.u[0]*y*c.tan[1], c.f[1]+c.r[1]*x*c.tan[0]+c.u[1]*y*c.tan[1], c.f[2]+c.r[2]*x*c.tan[0]+c.u[2]*y*c.tan[1]]);
  return {o:c.pos, d};
}
function pickGlass(ray){
  const a = [G.R,G.V,G.R], d = ray.d.map((v,i)=>v/a[i]);
  const o = [ray.o[0]-S.glass[0],ray.o[1]-G.Y,ray.o[2]-S.glass[1]].map((v,i)=>v/a[i]);
  const dot3 = (x,y)=>x[0]*y[0]+x[1]*y[1]+x[2]*y[2];
  const A = dot3(d,d), B = dot3(o,d), C = dot3(o,o)-1;
  const disc = B*B-A*C;
  let best = null;
  if (disc>=0) for (const t of [(-B-Math.sqrt(disc))/A,(-B+Math.sqrt(disc))/A]){
    const y = ray.o[1]+ray.d[1]*t;
    if(t>0 && y>=0 && y<=G.H && !best) best={t,y};
  }
  if(ray.d[1]<0){
    const t=(G.H-ray.o[1])/ray.d[1], p=planeHit(ray,G.H);
    if(p && t>0 && Math.hypot(p[0]-S.glass[0],p[1]-S.glass[1]) < radius(G.H) && (!best || t<best.t)) best={t,y:G.H};
  }
  return best;
}
function planeHit(ray,y){ const t=(y-ray.o[1])/ray.d[1]; return t>0 && t<175 ? [ray.o[0]+ray.d[0]*t,ray.o[2]+ray.d[2]*t] : null; }

// ---------------------------------------------------------------- interaction
const P={mode:null,id:-1,moved:0};
const pts=new Map();
const TAU=2*Math.PI;
const clamp=(x,lo,hi)=>Math.max(lo,Math.min(hi,x));
const fract=x=>x-Math.floor(x);
function twistAngle(){const a=Array.from(pts.values());return Math.atan2(a[1].y-a[0].y,a[1].x-a[0].x);}
function wakeMotion(){if(paused)setPaused(false);}
const spinPerPixel=.003, STOP_DELAY=.16;
const afterDrag={angle:0,wheel:0,due:Infinity};
function clearAfterDrag(){afterDrag.angle=afterDrag.wheel=0;afterDrag.due=Infinity;}
function wheelSpin(angle){S.rot+=angle;S.rotV=angle*60;needsDraw=true;}
function dragSpin(angle,dt){
  S.rot+=angle;
  const gain=1-Math.exp(-dt*22);
  S.dragRotV+=(clamp(angle/dt,-5,5)-S.dragRotV)*gain;
}
function queueAfterDrag(dx,dy){
  // While translating, only the original position-driven water solver responds.
  S.rotV=S.dragRotV=0;
  const pixels=Math.abs(dx)>=Math.abs(dy)?dx:dy;
  afterDrag.angle=clamp(afterDrag.angle+pixels*spinPerPixel*.52,-.105,.105);
  afterDrag.due=S.time+STOP_DELAY;
}
canvas.addEventListener('wheel',e=>{
  if(!ready || e.ctrlKey || !e.deltaY)return;
  e.preventDefault();
  // Original GlassLight wheel response: immediate angular displacement, then coast.
  const angle=e.deltaY*spinPerPixel;
  if(P.mode==='glass' && Number.isFinite(afterDrag.due)){
    afterDrag.wheel=angle;
  }else{
    clearAfterDrag(); wheelSpin(angle);
  }
},{passive:false});
canvas.addEventListener('pointerdown',e=>{
  if(!ready || e.button!==0)return;
  const ray=camRay(e.clientX,e.clientY);
  const hit=pickGlass(ray);
  pts.set(e.pointerId,{x:e.clientX,y:e.clientY});
  canvas.setPointerCapture(e.pointerId);
  if(pts.size===2){clearAfterDrag();P.mode='twist';P.ang=twistAngle();return;}
  if(P.mode)return;
  clearAfterDrag();
  Object.assign(P,{id:e.pointerId,sx:e.clientX,sy:e.clientY,lx:e.clientX,ly:e.clientY,moved:0,threshold:e.pointerType==='mouse'?2:4,grabY:hit?.y??0,mode:hit?'glass':'orbit'});
  if(!hit){
    const cy=Math.cos(S.yaw),sy=Math.sin(S.yaw),ox=S.tgt[0]-S.glass[0],oz=S.tgt[2]-S.glass[1];
    P.oa=ox*cy-oz*sy; P.ob=-ox*sy-oz*cy;
  }
  canvas.classList.add('grabbing');
});
canvas.addEventListener('pointermove',e=>{
  if(pts.has(e.pointerId))pts.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(P.mode==='twist' && pts.size===2){
    const a=twistAngle(),change=Math.atan2(Math.sin(a-P.ang),Math.cos(a-P.ang));
    P.ang=a;
    if(Math.abs(change)>.002){wakeMotion();dragSpin(change,.016);}
    return;
  }
  if(!P.mode || P.mode==='twist' || e.pointerId!==P.id)return;
  const dx=e.clientX-P.lx,dy=e.clientY-P.ly;
  if(P.mode==='glass' && P.moved<P.threshold && Math.hypot(e.clientX-P.sx,e.clientY-P.sy)<P.threshold)return;
  P.moved=Math.max(P.moved,Math.hypot(e.clientX-P.sx,e.clientY-P.sy));
  if(P.mode==='glass'){
    const a=planeHit(camRay(P.lx,P.ly),P.grabY),b=planeHit(camRay(e.clientX,e.clientY),P.grabY);
    const worldPerPixel=78*S.cam.tan[1]/canvas.clientHeight;
    const overHorizon=!a||!b||Math.hypot(b[0]-a[0],b[1]-a[1])>worldPerPixel*Math.hypot(dx,dy)*3.2;
    const wx=overHorizon?worldPerPixel*(dx*S.cam.r[0]+dy*Math.sin(S.yaw)):b[0]-a[0];
    const wz=overHorizon?worldPerPixel*(dx*S.cam.r[2]+dy*Math.cos(S.yaw)):b[1]-a[1];
    const power=Math.hypot(dx,dy);
    if(power>0){
      wakeMotion();
      moveGlass(S.glass[0]+wx,S.glass[1]+wz);
      queueAfterDrag(dx,dy);
    }
  }else{
    const k=3.6/Math.min(canvas.clientWidth,canvas.clientHeight);
    S.yaw-=dx*k; S.pitch=clamp(S.pitch+dy*k*.5,.22,1.38);
    const cy=Math.cos(S.yaw),sy=Math.sin(S.yaw);
    S.tgt=[S.glass[0]+P.oa*cy-P.ob*sy,S.tgt[1],S.glass[1]-P.oa*sy-P.ob*cy];
    setupCamera();
  }
  P.lx=e.clientX;P.ly=e.clientY;
});
function endPointer(e){
  pts.delete(e.pointerId);
  if(P.mode==='twist'){if(pts.size<2){P.mode=null; P.id=-1; pts.clear();canvas.classList.remove('grabbing');}return;}
  if(!P.mode || e.pointerId!==P.id)return;
  if(e.type!=='pointerup')clearAfterDrag();
  if(e.type==='pointerup' && P.mode==='glass' && P.moved<P.threshold){
    const p=planeHit(camRay(e.clientX,e.clientY),G.W);
    const x=p?p[0]-S.glass[0]:0,z=p?p[1]-S.glass[1]:0;
    const k=Math.min(1,(radius(G.W,true)-.56)/Math.max(.001,Math.hypot(x,z)));
    wakeMotion(); drop(x*k,z*k,1.1,.19);
  }
  P.mode=null;P.id=-1;canvas.classList.remove('grabbing');
}
canvas.addEventListener('pointerup',endPointer);
canvas.addEventListener('pointercancel',endPointer);
canvas.addEventListener('lostpointercapture',endPointer);
canvas.addEventListener('contextmenu',e=>e.preventDefault());

function moveGlass(x,z){
  S.glass[0]=x; S.glass[1]=z;
  needsDraw=true;
}
const sunEl = document.getElementById('sun'), clockEl = document.getElementById('clock');
function setDay(t){
  S.day=t;
  S.sunAz=0.80+(0.89-t)*2.1;
  S.sunEl=0.27+0.68*Math.sin(Math.PI*t);
  const m=Math.round((450+t*720)/5)*5;
  clockEl.value=Math.floor(m/60)+':'+String(m%60).padStart(2,'0');
  needsDraw=true;
}
sunEl.addEventListener('input',()=>setDay(Number(sunEl.value)));
function simR(){ return radius(G.W,true) + 0.04; }
function drop(x,z,spread,strength,visible=true){
  const R=simR();
  if(visible){
    if(S.rings.length>=MAX_RINGS)S.rings.shift();
    S.rings.push([x,z,S.time,strength]);
  }
  S.drops.push([x/(2*R)+.5,z/(2*R)+.5,spread/(2*R),visible?strength*.22:strength]);
  if(S.drops.length>12)S.drops.shift();
  needsDraw=true;
}

// An angular map of the contact line plus independent beads that the glass carries around.
function sampleWall(i,dt){
  const w=wet[i], salt=fract(Math.sin(i*42.91+17)*481.99);
  w.offset=.16+.68*salt;
  const a=(i+w.offset)*TAU/WET_SLOTS-S.rot,sx=Math.sin(a),cz=Math.cos(a);
  const r=radius(G.W,true)-.12, level=G.W+surface.at(sx*r,cz*r),rise=(level-(w.level??G.W))/dt;
  w.level=level;
  if(level>G.W+.09){
    const fresh=Math.max(0,level-Math.max(w.top,G.W+.09));
    w.reserve=Math.min(1.2,(w.reserve??0)+fresh*(.16+.84*salt*salt));
    w.top=Math.max(w.top,level);w.film=Math.max(w.film,clamp((level-G.W)*.78,0,.92));wetEndTime=S.time+5;}
  // A receding contact line leaves a bead only where a film actually drained.
  const retreat=w.top-level,pin=.19+.29*salt;
  if((w.reserve??0)>.24 && w.r<.015 && rise<-.3 && retreat>pin && w.film>.17 && S.time>=(w.rewet??0)){
    w.r=clamp(.038+.07*w.film+.018*salt,.04,.13);w.y=w.top-.04;w.speed=0;
    w.reserve=0;w.release=S.time+.18+salt*.75;w.rewet=S.time+1.65;w.film*=.78;
  }
  // A fast upward crest can eject a small parcel; its flight ends on this same surface.
  if(level>G.W+.52 && rise>8+salt*9 && S.time>=(w.eject??0) && falls.length<MAX_FALLS){
    const v=Math.min(27,rise*.8), rr=radius(level,true)-.14;
    if(queueMovingDrop(sx*rr,level+.1,cz*rr,.055+.03*salt,-v,-sx*v*.24,-cz*v*.24))w.eject=S.time+.35;
  }
  return level;
}
function launchCrest(c){
  const headroom=G.H-.24-G.W-c.h, speed=Math.min(c.up*1.25,Math.sqrt(1962*Math.max(0,headroom)));
  if(speed<11 || falls.length>=MAX_FALLS)return;
  const count=Math.min(3,1+Math.floor(speed/22));
  for(let j=0;j<count;j++){
    const r=(j===0?.132:.078)*Math.min(1.4,.62+speed/75),volume=4*Math.PI*r*r*r/3;
    const a=(c.x*1.9+c.z*.7)+j*2.4,walk=j*r,v=speed*(1-.13*j);
    const x=c.x+walk*Math.cos(a),z=c.z+walk*Math.sin(a);
    if(queueMovingDrop(x,G.W+surface.at(x,z)+r,z,r,-v,c.vx*.45+Math.cos(a)*3*j,c.vz*.45+Math.sin(a)*3*j,volume)){
      surface.volumeAt(x,z,-volume);crestLaunches++;
    }
  }
}
function queueMovingDrop(x,y,z,r,vy=0,vx=0,vz=0,volume=0){
  if(falls.length>=MAX_FALLS)return false;
  falls.push({x,y,z,r,vy,vx,vz,volume});
  return true;
}
function updateWet(dt){
  wetActivity=0;
  for(let i=0;i<WET_SLOTS;i++){
    const w=wet[i];
    const level=sampleWall(i,dt);
    w.top=G.W+(w.top-G.W)*Math.exp(-dt*.22);
    w.film*=Math.exp(-dt*.37);
    wetActivity=Math.max(wetActivity,w.film,w.r*4.5);
    if(w.r>.015 && w.y<level-.03){w.r=0;}
    if(w.r<.015 || S.time<w.release)continue;
    w.speed=Math.min(1.3,w.speed+dt*(.78+w.r*3.2));
    w.y-=dt*w.speed;
    const a=(i+w.offset)/WET_SLOTS*TAU-S.rot;
    const rad=radius(w.y,true),sx=Math.sin(a),cz=Math.cos(a);
    w.top=Math.max(w.top,w.y+.09); w.film=Math.max(w.film,.23);
    const detach=level+.18+(i%4)*.087;
    if(w.y<=detach){
      if(queueMovingDrop(sx*(rad-.16),w.y,cz*(rad-.16),w.r,w.speed))w.r=0;
    }
  }
  for(let i=falls.length-1;i>=0;i--){
    const b=falls[i];
    b.x+=dt*b.vx;b.z+=dt*b.vz;b.y-=dt*(b.vy+dt*981*.5);b.vy+=dt*981;
    const rad=radius(Math.min(b.y,G.H),true)-b.r,dist=Math.hypot(b.x,b.z);
    if(dist>rad && rad>0){const nx=b.x/dist,nz=b.z/dist,out=Math.max(0,b.vx*nx+b.vz*nz);b.x=rad*nx;b.z=rad*nz;b.vx-=out*nx;b.vz-=out*nz;}
    const level=G.W+surface.at(b.x,b.z);
    if(b.y-b.r<=level && b.vy>=0){
      const k=Math.min(1,(radius(G.W,true)-.26)/Math.max(.01,Math.hypot(b.x,b.z)));
      if(b.volume)surface.volumeAt(b.x,b.z,b.volume);
      drop(b.x*k,b.z*k,.72,b.r>.14?.19:.078);
      impacts++;
      falls.splice(i,1);
    }
  }
}
function resetMotion(){
  S.dragRotV=0;clearAfterDrag(); S.prevGlass=[...S.glass]; S.vel.fill(0); S.prevVel.fill(0); S.acc.fill(0);
  S.tilt.fill(0); S.tiltV.fill(0); S.bend.fill(0); S.bendV.fill(0); S.stir.fill(0); S.force.fill(0);
  S.drops.length=S.rings.length=falls.length=0;
  surface.reset(); wet.forEach(w=>{w.level=w.top=G.W;w.film=w.r=w.rewet=w.eject=w.reserve=0;});
  wetActivity=0; wetEndTime=0; impacts=0; crestLaunches=0; previousTails.fill(null); simClock=0;
  if(FLOAT_OK)for(const target of [T.simA,T.simB]){bindTarget(target);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);}
}
function update(dt){
  S.time+=dt;
  for(let i=S.rings.length-1;i>=0;i--)if(S.time-S.rings[i][2]>2.65)S.rings.splice(i,1);
  if(S.time>=afterDrag.due){
    wheelSpin(afterDrag.wheel || afterDrag.angle);
    clearAfterDrag();
  }
  S.rot+=(S.rotV+(P.mode?0:S.dragRotV))*dt;
  S.rotV*=Math.exp(-dt*4);
  S.dragRotV*=Math.exp(-dt*(P.mode?7:4));
  // kinematics from the (pointer driven) glass position
  const vx = (S.glass[0]-S.prevGlass[0])/dt, vz = (S.glass[1]-S.prevGlass[1])/dt;
  S.prevGlass = [S.glass[0], S.glass[1]];
  const kv=1-Math.exp(-dt*38),ka=1-Math.exp(-dt*30);
  for(let c=0;c<2;c++){
    const before=S.vel[c]; S.vel[c]+=((c?vz:vx)-before)*kv;
    S.acc[c]+=((S.vel[c]-before)/dt-S.acc[c])*ka;
  }
  // Limit the acceleration of a handheld bowl even on discontinuous pointer input.
  const m=Math.hypot(...S.acc),gain=m?245*Math.tanh(m/470)/m:0;
  driveFishWakes(dt);
  surface.step(dt,S.acc[0]*gain,S.acc[1]*gain);
  S.force[0]=S.stir[0]*.00086;S.force[1]=S.stir[1]*.00086;
  const decay=Math.exp(-dt*6.2); S.stir[0]*=decay; S.stir[1]*=decay;
  updateWet(dt);
  const crest=surface.breakingCrest(dt);if(crest)launchCrest(crest);
}

// ---------------------------------------------------------------- render
function domain(){
  const L = sunDir();
  const lh = Math.hypot(L[0], L[2]);
  const sd = [-L[0]/lh, -L[2]/lh];
  const slen = G.H / Math.tan(S.sunEl);
  const size = Math.max(28, slen*1.3 + 2*G.R + 8);
  const c = slen*0.4;
  return [sd[0]*c, sd[1]*c, size];
}
function commonU(){
  S.rings.forEach((r,i)=>ringData.set(r,i*4));
  return {
    uG:[G.R, G.V, G.H, G.T], uG2:[G.B, G.W, G.Y, radius(0)], uSlosh:T.slosh, uTilt:S.tilt, uSim:T.simA.tex, uSimR:simR(),
    uRot:S.rot, uRings:ringData, uRingCount:S.rings.length, uBend:S.bend, uTime:S.time, uL:sunDir(), uWin:[S.win[0], S.win[1], 0, 0]
  };
}
function computeWindowOrigin(){
  // window pattern anchored so that the glass' start position is in full sun
  const L = sunDir(), Wn = [0.8,0,0.6], Wt = [-0.6,0,0.8];
  const P = [0, G.H*0.5, 0];
  const dl = L[0]*Wn[0]+L[2]*Wn[2];
  const t = (120 - (P[0]*Wn[0]+P[2]*Wn[2]))/dl;
  const Q = [P[0]+L[0]*t, P[1]+L[1]*t, P[2]+L[2]*t];
  S.win = [Q[0]*Wt[0]+Q[2]*Wt[2], Q[1]-0];
}
function simulate(dt){
  if (!FLOAT_OK){ S.drops.length = 0; return; }
  gl.disable(gl.BLEND);
  const R = simR(), cell = 2*R/SIM_N;
  const disc = (R-0.04)/R;
  simClock+=dt*172;
  const steps=Math.min(12,Math.floor(simClock)); simClock-=steps;
  for(let i=0;i<steps;i++){
    const d=S.drops.length?S.drops.shift():[0,0,1,0];
    use(progs.sim, {uPrev:T.simA.tex, uTexel:[1/SIM_N,1/SIM_N], uDrop:d, uForce:S.force, uDamp:0.9912, uCell:cell, uDisc:disc});
    bindTarget(T.simB); quad();
    const t = T.simA; T.simA = T.simB; T.simB = t;
  }
  // flush remaining drops (bounded) next frame
  if (S.drops.length > 6) S.drops.splice(0, S.drops.length-6);
}
function renderLight(){
  const L = sunDir();
  const dom = domain(); S.dom = dom;
  const lscale = FLOAT_OK ? 1 : 1/12;
  const texelCm = dom[2]/LIGHT_N;
  const cu = commonU();
  gl.disable(gl.BLEND);
  use(progs.direct, Object.assign({}, cu, {uDom:[dom[0],dom[1],dom[2],lscale], uGlassW:S.glass, uSinEl:Math.sin(S.sunEl), uTexelCm:texelCm}));
  bindTarget(T.lightA); quad();
  // photon basis
  const up = [0,1,0];
  const su = norm([L[1]*up[2]-L[2]*up[1], L[2]*up[0]-L[0]*up[2], L[0]*up[1]-L[1]*up[0]]);
  const sv = [su[1]*L[2]-su[2]*L[1], su[2]*L[0]-su[0]*L[2], su[0]*L[1]-su[1]*L[0]];
  const svh = Math.hypot(sv[0], sv[2]);
  const support = Math.hypot(G.R*svh, G.V*sv[1]);
  const vmin = G.Y*sv[1]-support-0.05, vmax = G.Y*sv[1]+support+0.05;
  const umax = G.R + 0.05;
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.blendEquation(gl.FUNC_ADD);
  gl.bindVertexArray(VAO);
  const base = Object.assign({}, cu, {uN:photonN, uSu:su, uSv:sv, uSrc:[-umax, vmin, umax, vmax], uDom:[dom[0],dom[1],dom[2],lscale], uGlassW:S.glass, 
    uTexelArea:texelCm*texelCm, uScale:lscale*1.6});
  const ior = [[1.5135,1.3315],[1.517,1.3335],[1.5225,1.3368]];
  for (let c=0;c<3;c++){
    gl.colorMask(c===0, c===1, c===2, false);
    use(progs.photon, Object.assign(base, {uNg:ior[c][0], uNw:ior[c][1], uMode:0, uWavy:1.0}));
    gl.drawElements(gl.TRIANGLES, idxCount, gl.UNSIGNED_INT, 0);
  }
  gl.colorMask(true, true, true, false);
  use(progs.photon, Object.assign(base, {uNg:1.518, uNw:1.3335, uMode:1, uWavy:0.25}));
  gl.drawElements(gl.TRIANGLES, idxCount, gl.UNSIGNED_INT, 0);
  gl.colorMask(true, true, true, true);
  gl.disable(gl.BLEND);
  // sun-size blur
  use(progs.blur, {uTex:T.lightA.tex, uDir:[1/LIGHT_N,0], uDom:[dom[0],dom[1],dom[2],0], uTexelCm:texelCm, uR0:radius(0), uChroma:1.0});
  bindTarget(T.lightB); quad();
  use(progs.blur, {uTex:T.lightB.tex, uDir:[0,1/LIGHT_N], uDom:[dom[0],dom[1],dom[2],0], uTexelCm:texelCm, uR0:radius(0), uChroma:0.45});
  bindTarget(T.lightA); quad();
}
let frameNo = 0;
function renderScene(){
  if(wetActivity>.01 || S.time<wetEndTime){
    wet.forEach((w,i)=>{
      wallData.set([w.top,w.film,0,0],i*4);
      wallData.set([w.y,w.r,w.offset,0],(i+WET_SLOTS)*4);
    });
    gl.bindTexture(gl.TEXTURE_2D,T.wetWall);
    gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,WET_SLOTS,2,gl.RGBA,gl.FLOAT,wallData);
  }
  falls.forEach((b,i)=>fallData.set([b.x,b.y,b.z,b.r],i*4));
  const c = S.cam, dom = S.dom;
  const lscale = FLOAT_OK ? 1 : 1/12;
  use(progs.scene, Object.assign(commonU(), {
    ...fishUniforms, uWetWall:T.wetWall, uWet:wetActivity, uFalling:fallData, uFallCount:falls.length, uFishMotion:T.fishMotion, uFishTree:T.fishTree, uFishAlbedo:T.fishAlbedo, uSarasaAlbedo:T.sarasaAlbedo, uFishNormal:T.fishNormal,
    uFishMeta:[fishData.width,fishData.frames,fishData.vertices,fishData.nodes],
    uCamPos:c.pos, uCamR:c.r, uCamU:c.u, uCamF:c.f, uTan:c.tan,
    uGlassW:S.glass, uSunCol:[1.0, 0.82 + 0.10*(S.sunEl-0.27)/0.68, 0.6 + 0.22*(S.sunEl-0.27)/0.68], uSunI:2.25, uSinEl:Math.sin(S.sunEl),
    uWavy:0.45, uLight:T.lightA.tex, uDomW:[S.glass[0]+dom[0], S.glass[1]+dom[1], dom[2], lscale], uJit:[0,0], uFallback: FLOAT_OK?0:1, uRes:[W,H]
  }));
  bindTarget(T.hdr); quad();
  // bloom
  const b = T.bloom;
  use(progs.bright, {uTex:T.hdr.tex, uTexel:[0.5/W, 0.5/H], uFallback: FLOAT_OK?0:1});
  bindTarget(b[0]); quad();
  for (let i=1;i<b.length;i++){ use(progs.down, {uTex:b[i-1].tex, uTexel:[1/b[i-1].w, 1/b[i-1].h]}); bindTarget(b[i]); quad(); }
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
  for (let i=b.length-1;i>0;i--){ use(progs.up, {uTex:b[i].tex, uTexel:[0.5/b[i].w, 0.5/b[i].h], uK:1.0}); bindTarget(b[i-1]); quad(); }
  gl.disable(gl.BLEND);
  use(progs.fin, {uTex:T.hdr.tex, uBloom:b[0].tex, uTime:S.time, uRes:[W,H], uFallback: FLOAT_OK?0:1, uExpo:1.0 - 0.30*(S.sunEl-0.27)/0.68});
  bindTarget(null); quad();
  frameNo++;
}
function frame(dt){
  if(dt>0){update(dt); simulate(dt);}
  gl.bindTexture(gl.TEXTURE_2D,T.slosh);gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,surface.n,surface.n,gl.RGBA,gl.FLOAT,surface.pixels);
  updateFish();
  // Camera motion alone never moves the physical caustic pattern on the table.
  if(dt>0 || lightKey!==S.day || lightX!==S.glass[0] || lightZ!==S.glass[1] || lightRot!==S.rot){
    renderLight();
    lightKey=S.day; lightX=S.glass[0]; lightZ=S.glass[1]; lightRot=S.rot;
  }
  renderScene();
  needsDraw=false;
  if(frameNo===1) document.getElementById('loading').hidden=true;
}
let lightKey, lightX, lightZ, lightRot;
// ---------------------------------------------------------------- loop & adaptive quality
let last = 0, ema = 16, slowFor = 0, fastFor = 0;
function loop(ts){
  raf = requestAnimationFrame(loop);
  if(lost || document.hidden)return;
  // Keep at most one live frame on the GPU so it cannot queue in front of pointer input.
  if(fence){
    if(gl.clientWaitSync(fence,0,0)===gl.TIMEOUT_EXPIRED)return;
    gl.deleteSync(fence); fence=null;
  }
  if(paused && !needsDraw){last=ts;return;}
  const dt=last?Math.min((ts-last)/1000,1/15):1/60;
  const ft = last ? ts-last : 16; last = ts;
  frame(paused ? 0 : Math.max(dt,1/240));
  fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0); gl.flush();
  if(paused || softwareGL)return;
  ema += (ft - ema)*0.05;
  {
    if (ema > 21){ slowFor++; fastFor = 0; } else if (ema < 14.5){ fastFor++; slowFor = 0; } else { slowFor = 0; fastFor = 0; }
    if (slowFor > 40){
      if (renderScale > 0.62){ renderScale = Math.max(0.62, renderScale*0.88); resize(true); }
      else if (photonN > 144){ buildPhotonMesh(isMobile()?136:photonN<=192?144:192); }
      slowFor = 0; ema = 16;
    }
    else if (fastFor > 240 && renderScale < 1){ renderScale = Math.min(1, renderScale*1.1); resize(true); fastFor = 0; }
  }
}
canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); lost = true; cancelAnimationFrame(raf); }, false);
canvas.addEventListener('webglcontextrestored', () => {
  lost = false; fence=null; T = {}; progs = {}; idxBuf = null;
  try { initGL(); } catch(err){ console.error(err); return; }
  last=0; lightKey=undefined; needsDraw=true; raf=requestAnimationFrame(loop);
}, false);
let rzT = 0;
window.addEventListener('resize', () => { clearTimeout(rzT); rzT = setTimeout(() => { if (gl && !lost) resize(false); setupCamera(); }, 60); });

// ---------------------------------------------------------------- controls & boot
const errorNode=document.getElementById('err');
const loadingNode=document.getElementById('loading');
const pauseNode=document.getElementById('pause');
function setPaused(value){
  paused=value;
  pauseNode.setAttribute('aria-pressed',String(paused));
  pauseNode.textContent=paused?'Resume':'Pause';
  needsDraw=true;
}
setPaused(paused || inspect);
pauseNode.addEventListener('click',()=>setPaused(!paused));
reduceMotion.addEventListener('change',e=>setPaused(e.matches));
const views=[[ENTRY.yaw,ENTRY.pitch],[.59,.99,7.197],[1.7,.30,6.128]];
let viewIndex=0;
function chooseView(index){
  viewIndex=index;
  [S.yaw,S.pitch]=views[index];
  S.tgt=null;
  setupCamera();
}
document.getElementById('view').addEventListener('click',()=>chooseView((viewIndex+1)%views.length));
document.getElementById('ripple').addEventListener('click',()=>{
  if(!ready)return;
  setPaused(false);
  queueMovingDrop(.42,G.W+2.25,.75,.185);
});
async function boot(){
  try{
    if(!canvas.getContext('webgl2',{antialias:false,alpha:false,depth:false,stencil:false,powerPreference:'high-performance'})){
      loadingNode.hidden=true; errorNode.style.display='flex'; return;
    }
    fishData=await readFish();
    renderScale=inspect?.95:(isMobile()?.77:.86);
    if(!initGL())return;
    sunEl.value=sunEl.defaultValue;
    setDay(Number(sunEl.value));
    computeWindowOrigin();
    if(inspect){
      window.bowlPreview={
        draw({time=0,view=0,sun=Number(sunEl.defaultValue)}={}){
          setPaused(true); S.time=time; S.rot=S.rotV=0; S.glass.fill(0); resetMotion();
          chooseView(view); sunEl.value=sun; setDay(sun); lightKey=undefined; frame(0);
        },
        step(n=1){
          setPaused(true);
          for(let i=0;i<n;i++){update(1/60); simulate(1/60);}
          lightKey=undefined; frame(0);
        },
        get frame(){return frameNo;},
        get diagnostics(){return {
          size:[W,H],fish:fishData.vertices,float:FLOAT_OK,software:softwareGL,error:gl.getError(),
          glass:[...S.glass],rot:S.rot,rotV:S.rotV,stir:[...S.stir],tilt:[...S.tilt],bend:[...S.bend],
          rings:S.rings.map(r=>[...r]),waterRange:[Math.min(...surface.h),Math.max(...surface.h)],wet:wetActivity,beads:wet.filter(w=>w.r>.015).length,falls:falls.length,crestLaunches,impacts,time:S.time
        };}
      };
    }
    ready=true;
    raf=requestAnimationFrame(loop);
  }catch(err){
    console.error(err); loadingNode.hidden=true;
    errorNode.textContent='The scene could not load. Open it through the local server and refresh.'; errorNode.style.display='flex';
  }
}
boot();

})();
