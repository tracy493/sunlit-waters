// Staggered height/velocity grid in the translating bowl frame (cm, seconds).
// Closed faces have zero flux; acceleration acts on the water, not on its height.
class BowlSurface {
  constructor(radius,n=36){
    this.r=radius; this.n=n; this.dx=2*radius/n;
    const m=n*n, inside=this.inside=new Uint8Array(m), depth=this.depth=new Float32Array(m);
    this.h=new Float32Array(m); this.u=new Float32Array(m); this.v=new Float32Array(m);
    this.previous=new Float32Array(m); this.xFaces=[]; this.zFaces=[]; this.cells=[]; this.extend=new Uint16Array(m);
    this.pixels=new Float32Array(m*4);
    this.before=new Float32Array(m);this.charge=new Float32Array(m);
    for(let k=0;k<m;k++){
      const x=(k%n+.5)*2/n-1,z=(Math.floor(k/n)+.5)*2/n-1,r=Math.hypot(x,z);
      if(r<=1){inside[k]=1;this.cells.push(k);depth[k]=1.5+1.15*Math.sqrt(1-r*r);}
    }
    for(let k=0;k<m;k++){
      if(inside[k]){
        if(k%n<n-1 && inside[k+1])this.xFaces.push(k);
        if(inside[k+n])this.zFaces.push(k);
        this.extend[k]=k;
      }else{
        const x=k%n,z=Math.floor(k/n);let best=1e6;
        for(const j of this.cells){const d=(j%n-x)**2+(Math.floor(j/n)-z)**2;if(d<best){best=d;this.extend[k]=j;}}
      }
    }
    this.reset();
  }
  reset(){this.h.fill(0);this.u.fill(0);this.v.fill(0);this.clock=0;this.charge.fill(0);this.pack();}
  step(dt,ax,az){
    const n=this.n,h=this.h,u=this.u,v=this.v,d=this.depth;
    const prev=this.previous,step=1/240, k=step/this.dx;
    this.before.set(h);this.clock+=dt;
    while(this.clock+1e-9>=step){
      this.clock-=step;prev.set(h);
      for(const i of this.xFaces){const flow=u[i], runup=Math.max(0,Math.abs(h[i])-1.15,Math.abs(h[i+1])-1.15);u[i]=(flow-step*ax-981*k*(h[i+1]-h[i]))/(1+step*(1.95+.065*Math.abs(flow)+20*runup*runup));}
      for(const i of this.zFaces){const flow=v[i], runup=Math.max(0,Math.abs(h[i])-1.15,Math.abs(h[i+n])-1.15);v[i]=(flow-step*az-981*k*(h[i+n]-h[i]))/(1+step*(1.95+.065*Math.abs(flow)+20*runup*runup));}
      // One equal-and-opposite volume transfer per face. Upwind depth lets crests steepen.
      for(const i of this.xFaces){const j=i+1,flow=u[i];const q=k*flow*(.5*(d[i]+d[j])+.35*Math.max(-1.4,Math.min(2,prev[flow>0?i:j])));h[i]-=q;h[j]+=q;}
      for(const i of this.zFaces){const j=i+n,flow=v[i];const q=k*flow*(.5*(d[i]+d[j])+.35*Math.max(-1.4,Math.min(2,prev[flow>0?i:j])));h[i]-=q;h[j]+=q;}
      // Unresolved breaking near the rim redistributes excess height without adding volume.
      let excess=0;for(const i of this.cells){const clipped=Math.max(-2.9,Math.min(2.9,h[i]));excess+=h[i]-clipped;h[i]=clipped;}
      if(excess){const correction=excess/this.cells.length;for(const i of this.cells)h[i]+=correction;}
    }
    this.pack();
  }
  wake(x,z,fx,fz,width,dt){
    const n=this.n,cx=(x+this.r)/this.dx-.5,cz=(z+this.r)/this.dx-.5,span=width/this.dx,reach=2.4*span;
    const k=.5/(span*span);
    for(let j=Math.max(0,Math.floor(cz-reach));j<Math.min(n-1,cz+reach+1);j++)for(let i=Math.max(0,Math.floor(cx-reach));i<Math.min(n-1,cx+reach+1);i++){
      const id=j*n+i;if(!this.inside[id])continue;
      const a=i-cx,b=j-cz;
      if(this.inside[id+1])this.u[id]+=fx*dt*Math.exp(-k*((a+.5)**2+b*b));
      if(this.inside[id+n])this.v[id]+=fz*dt*Math.exp(-k*(a*a+(b+.5)**2));
    }
  }
  breakingCrest(dt){
    const {n,h,u,v,charge}=this;let winner=-1,high=.44;
    for(const i of this.cells){
      const x=i%n+.5-n/2,z=Math.floor(i/n)+.5-n/2;
      if(x*x+z*z>(n*.395)**2)continue; // The contact-line solver covers the outer annulus.
      const opposed=Math.max(Math.min(u[i-3],-u[i+2]),Math.min(v[i-3*n],-v[i+2*n]));
      const rise=(h[i]-this.before[i])/dt;
      const drive=Math.max(0,opposed-3.8)*Math.max(0,rise-4)*Math.max(0,h[i]-.12);
      charge[i]=Math.min(2,charge[i]*Math.exp(-dt*10)+Math.min(100,drive)*dt);
      if(drive>0 && charge[i]>high){high=charge[i];winner=i;}
    }
    if(winner<0)return null;
    const i=winner,x=i%n,j=Math.floor(i/n);
    for(let b=Math.max(0,j-4);b<=Math.min(n-1,j+4);b++)for(let a=Math.max(0,x-4);a<=Math.min(n-1,x+4);a++)charge[b*n+a]=0;
    return {x:(x+.5)*this.dx-this.r,z:(j+.5)*this.dx-this.r,h:h[i],up:Math.min(64,Math.max(0,(h[i]-this.before[i])/dt)),vx:(u[i]+u[i-1])*.5,vz:(v[i]+v[i-n])*.5};
  }
  volumeAt(x,z,volume){
    const n=this.n,c=this.dx,ix=Math.max(0,Math.min(n-1,Math.floor((x+this.r)/c))),iz=Math.max(0,Math.min(n-1,Math.floor((z+this.r)/c)));
    this.h[this.extend[ix+iz*n]]+=volume/(c*c);
  }
  at(x,z){
    const n=this.n,fx=Math.max(0,Math.min(n-1.001,(x/this.r+1)*n*.5-.5)),fz=Math.max(0,Math.min(n-1.001,(z/this.r+1)*n*.5-.5));
    const ix=Math.floor(fx),iz=Math.floor(fz),k=ix+n*iz,tx=fx-ix,tz=fz-iz,h=this.h,e=this.extend;
    return (1-tz)*((1-tx)*h[e[k]]+tx*h[e[k+1]])+tz*((1-tx)*h[e[k+n]]+tx*h[e[k+n+1]]);
  }
  pack(){
    const n=this.n,h=this.h,e=this.extend,p=this.pixels,kg=1/(2*this.dx);
    for(let i=0;i<h.length;i++){
      const j=e[i],x=j%n,z=Math.floor(j/n),k=4*i;
      const gx=h[e[x<n-1?j+1:j]]-h[e[x>0?j-1:j]],gz=h[e[z<n-1?j+n:j]]-h[e[z>0?j-n:j]];
      p[k]=h[j];p[k+1]=kg*gx;p[k+2]=kg*gz;p[k+3]=1;
    }
  }
}
