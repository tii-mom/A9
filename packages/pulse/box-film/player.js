// A9 V10.6. Presentation of a verified single receipt, never a reward draw.
import {plan} from './deal.js';
import {printCrystal} from './plate.js';
import {tableScene,warmTable,releaseTablePrints} from './table.js';
import {foley,tension,releaseFoley} from './foley.js';
// The only valid frames are settled V3 rows. A mismatch returns control to the receipt.
const canvas=document.createElement('canvas');
const skuIds=['chest_v3_bronze','chest_v3_diamond','chest_v3_gold','chest_v3_singularity'];
// Original sealed receipts share the case, never the additional T5.
const revised=['chest_v3_resonance','chest_v3_shift','chest_v3_prism'];
// Receipt-only compatibility for sealed orders. V11 shares the V10 split
// locations but a different amount, and occasionally another source card.
// This check cannot advertise a SKU or create, price, or draw an order.
const sealedSkus=['chest_v3_pulse2','chest_v3_resonance2','chest_v3_shift2','chest_v3_prism2'];
const sealedAmounts=[
  [500,550,600,750,5000],[2500,2800,3250,5000,12500,12500],
  [12500,13500,15000,20000,30000,55000,55000],[25000,26000,29000,33000,50000,50000,100000]
];
const finiteSkus=["chest_v3_pulse3","chest_v3_resonance3","chest_v3_shift3","chest_v3_prism3"];
const finiteReceipts=[[[2500,2388,5,0,0,0,0],[5000,2640,5,0,0,0,0],[1500,2880,5,0,0,0,0],[300,2880,6,0,0,0,0],[200,2880,6,1,0,0,0],[400,3600,6,1,0,0,0],[100,24000,6,1,1,0,0]],[[2500,11988,9,0,0,0,0],[2500,13440,9,0,0,0,0],[2000,13440,8,1,0,0,0],[500,13440,7,1,0,0,0],[400,15600,7,1,0,0,0],[100,15600,7,1,1,0,0],[300,15600,6,1,1,0,0],[1200,15600,6,0,1,0,0],[400,24000,6,0,1,0,0],[70,60000,6,0,1,0,0],[20,60000,6,0,1,1,0],[10,60000,6,0,1,0,1]],[[3000,59988,7,3,4,0,0],[2000,64800,7,3,5,0,0],[4000,72000,7,3,0,1,0],[700,96000,7,3,1,1,0],[200,144000,7,3,5,1,0],[50,264000,7,3,10,1,0],[50,264000,7,3,10,1,1]],[[2500,119988,0,5,2,1,0],[2500,124800,0,5,4,1,0],[1500,139200,0,1,7,1,0],[2550,158400,0,1,9,1,0],[450,158400,0,1,5,2,0],[200,240000,0,5,5,2,0],[200,240000,0,5,5,2,1],[100,480000,0,5,20,2,1]]];
const skuIndex=sku=>finiteSkus.includes(sku)?finiteSkus.indexOf(sku):sealedSkus.includes(sku)?sealedSkus.indexOf(sku):sku==='chest_v3_legendary'?3:revised.includes(sku)?revised.indexOf(sku)+1:skuIds.indexOf(sku);
const names=['Pulse Realm','Resonance Realm','Shift Realm','Singularity Realm'];
let english=false;
const tr=(zh,en)=>english?en:zh;
const boxName=()=>tr(pack.n,names[tier]);
const imageFor=(file)=>new URL(file,import.meta.url).href;

const catalog=[{"n":"脉冲秘境","p":"1.99","r":[[25,2000,{"2":2}],[50,2500,{"2":3}],[20,3000,{"1":5,"2":3}],[4,4000,{"2":5}],[1,12500,{"3":1}]]},{"n":"共振秘境","p":"9.99","r":[[25,11000,{"2":1,"3":1}],[50,12000,{"2":3,"3":1}],[20,20000,{"2":1,"3":2}],[4,30000,{"2":10,"3":2}],[1,60000,{"2":10,"3":4}]]},{"n":"跃迁秘境","p":"49.99","r":[[30,70000,{"2":10,"3":4}],[20,75000,{"2":20,"3":5}],[40,100000,{"4":1}],[7,110000,{"3":1,"4":1}],[2,150000,{"3":5,"4":1}],[1,500000,{"3":10,"4":1}]]},{"n":"奇点秘境","p":"99.99","r":[[25,150000,{"2":10,"3":2,"4":1}],[25,155000,{"2":10,"3":4,"4":1}],[15,165000,{"2":10,"3":7,"4":1}],[30,205000,{"2":10,"3":9,"4":1}],[4,350000,{"2":10,"3":5,"4":2}],[1,1100000,{"2":10,"3":20,"4":2}]]}];
const cues={
 "t0":{
  "sec":1.04,
  "locks":[
   0.318
  ],
  "tail":0.748
 },
 "t1":{
  "sec":1.18,
  "locks":[
   0.243,
   0.497
  ],
  "tail":0.748
 },
 "t2":{
  "sec":1.32,
  "locks":[
   0.205,
   0.394,
   0.586
  ],
  "tail":0.748
 },
 "t3":{
  "sec":1.46,
  "locks":[
   0.158,
   0.346,
   0.522,
   0.689
  ],
  "tail":0.748
 },
};
const logo=new Path2D("M192.469 22.586C170.314 24.608 148.899 32.051 129.481 42.967C112.059 52.761 96.244 65.35 83.167 80.483C76.516 88.178 70.573 96.531 65.728 105.505C60.363 115.442 56.345 126.141 55.841 137.433C55.325 148.974 58.479 161.134 66.339 169.341C69.723 172.873 73.978 175.674 78.556 177.819C83.372 180.077 88.546 181.611 92.568 184.645C96.627 187.707 99.513 192.298 101.025 197.394C102.694 203.017 102.69 209.255 104.543 214.686C107.902 224.527 117.361 231.716 127.53 234.301C139.127 237.248 151.648 234.209 162.581 229.114C172.329 224.571 180.815 218.395 191.468 215.618C197.226 214.118 203.616 213.61 208.483 216.291C212.863 218.704 216.009 223.699 216.502 228.775C217.015 234.061 214.651 239.435 211.455 243.971C208.491 248.176 204.813 251.66 200.777 254.573C192.456 260.58 182.617 264.157 173.486 269.145C164.898 273.836 156.936 279.775 151.076 287.442C147.905 291.59 145.349 296.244 143.903 301.408C142.137 307.717 142.026 314.786 144.248 320.695C147.803 330.147 157.327 336.628 167.492 338.669C179.065 340.992 191.469 337.561 200.714 330.414C204.622 327.392 207.966 323.707 210.553 319.52C213.394 314.924 215.324 309.723 216.805 304.463C218.397 298.806 219.47 293.08 221.199 287.527C222.766 282.495 224.872 277.605 227.497 272.989C230.011 268.568 233.001 264.398 236.483 260.719C239.854 257.158 243.685 254.057 247.548 250.997C255.336 244.827 263.249 238.825 270.487 232.06C277.764 225.258 284.361 217.685 290.124 209.523C302.701 191.709 311.31 171.092 314.086 149.538C317.154 125.717 313.097 100.751 301.952 79.453C292.642 61.663 278.386 46.432 261.015 36.435C251.563 30.996 241.188 27.106 230.494 24.769C218.028 22.044 205.128 21.43 192.469 22.586ZM189.379 82.38C175.837 84.253 163.56 90.552 152.601 98.8C142.098 106.704 132.803 116.397 127.728 128.445C124.668 135.707 123.142 143.824 124.493 151.491C125.637 157.98 128.842 164.146 133.424 168.975C138.04 173.841 144.054 177.349 150.474 179.276C158.216 181.6 166.549 181.627 174.552 180.405C188.329 178.301 201.129 172.496 212.442 164.263C223.081 156.52 232.404 146.629 237.374 134.536C240.232 127.583 241.65 119.901 240.359 112.517C239.184 105.795 235.766 99.32 231.062 94.4C220.762 83.626 204.302 80.316 189.379 82.38ZM115.56 263.409C110.482 264.799 105.959 267.151 101.506 269.725C97.071 272.29 92.707 275.075 89.829 279.353C86.689 284.021 85.321 290.468 87.493 295.398C89.351 299.616 93.801 302.724 98.511 303.657C104.111 304.767 110.079 302.804 114.53 299.269C116.562 297.654 118.278 295.712 119.587 293.5C120.887 291.304 121.786 288.843 122.834 286.492C124.001 283.873 125.351 281.391 126.489 278.716C127.61 276.08 128.525 273.255 128.166 270.468C127.843 267.956 126.485 265.474 124.465 264.069C123.337 263.284 122.003 262.835 120.613 262.727C118.961 262.598 117.23 262.952 115.56 263.409Z");
const ranks=[[0,1,2,3,4],[0,1,2,3,4],[0,1,2,8,7,4],[0,1,1,2,5,6]];
let ctx=canvas.getContext('2d',{alpha:false});
const TAU=2*Math.PI,PI=Math.PI,S=Math.sin,C=Math.cos;
const limit=x=>Math.max(0,Math.min(1,x)),step=(x,a,b)=>limit((x-a)/(b-a)),mix=(a,b,v)=>a+(b-a)*v,smooth=p=>p*p*(3-2*p),ss=(x,a,b)=>smooth(step(x,a,b)),out=p=>1-(1-p)**3,ease=(x,a,b)=>out(step(x,a,b)),bell=(x,a,b)=>S(PI*step(x,a,b));
const seed=x=>{let t=S(x*78.217+8.24)*43758.545312;return t-Math.floor(t)};
const particles=Array.from({length:142},(_,i)=>[seed(i),seed(899+i),seed(967+i),seed(i+300),seed(i+602)]);
const numerals=new Intl.NumberFormat('en-US');
const format=n=>numerals.format(n);
let prism=false,mintAmount,mintWidth,mintInk;
let tier,row,degree,look,extra,top,pack,prize,openAt,materials;
let caseImage,realmFallback=false,newPulse=false;
const coinBand=n=>n<10000?0:n<50000?1:n<150000?2:n<500000?3:n<1000000?4:5;
function configure({index:t,code:j,prism:hasPrism,probability,amount,base,finite}){
 prism=hasPrism;
 tier=Number(t);row=Number(j);pack=catalog[tier];prize=[probability,amount,base,finite];
 look=ranks[tier][row];degree=[0,1,2,3,4,3,4,3,2][look];extra=look===5||look===6;top=degree===4;
 materials=Object.entries(prize[2]).reverse();
 if(prism)materials.splice(1,0,['5',1]);
 openAt=cues['t'+tier].sec;
 slotsForPrize=makeSlots();
 for(const slot of slotsForPrize)slot.label=format(slot.n);
}
// A line or ellipse never changes the transform or clip. Keep only the
// paint properties it touches instead of copying the whole state per mark.
function stroke(c,width,opacity){
 const a=ctx.globalAlpha,ink=ctx.strokeStyle,w=ctx.lineWidth;
 ctx.globalAlpha=a*limit(opacity);ctx.strokeStyle=c;ctx.lineWidth=width;
 ctx.stroke();
 ctx.globalAlpha=a;ctx.strokeStyle=ink;ctx.lineWidth=w;
}
function line(x,y,u,v,c,w=1,o=1){
 ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(u,v);stroke(c,w,o);
}
function rect(x,y,w,h,r,c,stroke,lw=1){
 ctx.beginPath();ctx.roundRect(x,y,w,h,r);
 if(c){ctx.fillStyle=c;ctx.fill()}if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=lw;ctx.stroke()}
}
function shape(pts,c,stroke,lw=1){
 ctx.beginPath();for(let i=0;i<pts.length;i++)ctx[i?'lineTo':'moveTo'](pts[i][0],pts[i][1]);ctx.closePath();
 if(c){ctx.fillStyle=c;ctx.fill()}if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=lw;ctx.stroke()}
}
function grad(x,y,x1,y1,...colors){
 const g=ctx.createLinearGradient(x,y,x1,y1);
 colors.forEach((v,i)=>{const a=Array.isArray(v)?v:[i/(colors.length-1),v];g.addColorStop(...a)});
 return g;
}
function ellipse(x,y,w,h,c,lw=1,alpha=1,from=0,to=TAU,r=0,fill=false){
 if(alpha<=0||w<.05||h<.05)return;
 ctx.beginPath();ctx.ellipse(x,y,w,h,r,from,to);
 if(!fill)return stroke(c,lw,alpha);
 const a=ctx.globalAlpha,ink=ctx.fillStyle;
 ctx.globalAlpha=a*limit(alpha);ctx.fillStyle=c;ctx.fill();
 ctx.globalAlpha=a;ctx.fillStyle=ink;
}
// A small swatch of each broad light replaces several full-screen
// gradients per frame on browsers without hardware compositing.
let swatches;
function prepareGlow(){
 if(!economySky)return;
 // These are the only broad lights sampled from the opening sheet.
 const colours=[pool[tier],glaze[tier],'#bbd5e6'];
 const dest=ctx;
 try{
  ctx=ticketLayer(128*colours.length,128);
  const positions=new Map();
  colours.forEach((hue,i)=>{
   halo(i*128+64,64,63,63,hue,1);positions.set(hue,i*128)
  });
  swatches={sheet:ctx.canvas,positions}
 }finally{ctx=dest}
}
// The coin lights all use a unit circle, scaled by the current transform.
// Keep gradients only for these fixed colours, never for varying scene hues.
const mintLights=new Map();
function glowRamp(c){
 const g=ctx.createRadialGradient(0,0,0,0,0,1);
 g.addColorStop(0,c);g.addColorStop(.32,c+'9a');g.addColorStop(.68,c+'2b');g.addColorStop(1,c+'00');
 return g;
}
function halo(x,y,w,h,c,alpha=.5){
 if(alpha<.0005||w<.01||h<.01)return;
 ctx.save();ctx.translate(x,y);ctx.scale(w,h);ctx.globalAlpha*=limit(alpha);
 const slot=swatches && w*h>15000?swatches.positions.get(c):undefined;
 if(slot!==undefined){
  ctx.drawImage(swatches.sheet,slot+1,1,126,126,-1,-1,2,2);
  ctx.restore();return
 }
 ctx.fillStyle=mintLights.get(c)||glowRamp(c);ctx.fillRect(-1,-1,2,2);ctx.restore();
}
function star(x,y,w,c,a=1,aspect=1){
 if(a<=0||w<=.03)return;
 ctx.save();ctx.globalAlpha*=limit(a);
 halo(x,y,w*1.6,w*aspect*1.4,c,.28);
 ctx.translate(x,y);ctx.scale(w,w*aspect);
 shape([[0,-1],[.105,-.13],[1,0],[.105,.13],[0,1],[-.105,.13],[-1,0],[-.105,-.13]],c);
 ctx.restore();
}
function emblem(x,y,w,c){
 ctx.save();ctx.translate(x-w*.5,y-w*.5);ctx.scale(w/360,w/360);ctx.fillStyle=c;ctx.fill(logo,'evenodd');ctx.restore();
}
const appleWebKit=globalThis.CSS?.supports?.('font','-apple-system-body');
// WebKit can reuse different kerning metrics between the coin and
// return frames. Match the live animation across seeks, leaving the
// rest of the type, including its explicit tracking, untouched.
const appleText=appleWebKit && ctx && 'fontKerning' in ctx;
function lettering(s,x,y,size,weight,color,space=0,align='center'){
 ctx.save();ctx.fillStyle=color;ctx.font=weight+' '+size+'px Rubik, "PingFang SC","Microsoft YaHei",sans-serif';
 ctx.textAlign=align;ctx.textBaseline='middle';
 if(appleText&&!english&&(s==='T4'||s.startsWith('双 T4')||s.endsWith('直发双 T4')||s.startsWith('A9 · '))){
  ctx.fontKerning='none';
 }
 ctx.letterSpacing=space+'px';ctx.fillText(s,x,y);ctx.restore();
}
function glowLine(x1,y1,x2,y2,c,w,o=1){
 ctx.save();ctx.globalCompositeOperation='lighter';
 for(const [size,a] of [[9,.052],[4,.15],[1,.8]])line(x1,y1,x2,y2,c,w*size,o*a);
 ctx.restore()
}
function pulseSequence(t,events,width=.096){
 let v=0;for(let m of events)v+=bell(t,m-.015,m+width);
 return v
}


// case
// Precision-milled shell. Positive Z faces the viewer, Y is up.
// All surfaces are actual rounded meshes, with their own hinge and local frame.
const studioSurface=document.createElement('canvas');
let studioGL;
const productLight=(gl,vs,fs)=>{
 const program=gl.createProgram();
 for(const [kind,text] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]){
  const shader=gl.createShader(kind);gl.shaderSource(shader,'#version 300 es\nprecision highp float;\n'+text);gl.compileShader(shader);
  if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(shader));
  gl.attachShader(program,shader);gl.deleteShader(shader)
 }
 gl.linkProgram(program);if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));return program
};
const boxVert=`
layout(location=0) in vec3 v;
layout(location=1) in vec3 normal;
uniform vec3 center,hinge,travel,turn,camera;
uniform float zoom;
out vec3 P,N,M,L;out vec2 seat;
vec2 rot(vec2 p,float angle){float c=cos(angle),s=sin(angle);return mat2(c,s,-s,c)*p;}
vec3 spin(vec3 p,vec3 a){
 p.yz=rot(p.yz,a.x);p.xz=rot(p.xz,a.y);p.xy=rot(p.xy,a.z);return p;
}
vec3 view(vec3 p){
 p.xz=rot(p.xz,camera.y);p.yz=rot(p.yz,camera.x);p.xy=rot(p.xy,camera.z);return p;
}
void main(){
 M=v+center;L=normal;
 vec3 local=spin(M-hinge,turn)+hinge+travel;seat=local.xz;P=view(local);
 N=view(spin(normal,turn));
 gl_Position=vec4(P.xy*zoom,-P.z*.16,1.-P.z*.045);
}`;
const boxFrag=`
in vec3 P,N,M,L;in vec2 seat;
uniform vec3 alloy,led;
uniform float t,open,charge,flash,rake,kind,edition,gilding;
uniform sampler2D printMap;
out vec4 outColor;
float panel(float x,float c,float w,float blur){
 return 1.-smoothstep(w,w+blur,abs(x-c));
}
void main(){
 vec3 n=normalize(N),eye=normalize(vec3(0.,0.,22.222)-P),R=reflect(-eye,n);
 float edge=pow(1.-clamp(dot(n,eye),0.,1.),3.);
 float radius=length(M.xz);
 float sweep=M.x-.44*M.z-.35*rake;
 float brush=texture(printMap,vec2(M.x*.098,.48*M.z+.7*M.y+.006*M.x)).g-.5;
 float grain=texture(printMap,M.xz*.25+M.yy*.126).b-.5;
 // Large overhead silk, two strip lights and a black flag. A brushed face
 // has a much wider reflection than the polished, radiused edge below it.
 float x=R.x+P.x*.23+P.z*.046-.065*rake;
 float y=R.y+.28*P.y;
 float a=x-.48*y+.11*R.z;
 float b=y+.16*x;
 float key=.95*panel(a,-.48,.104,.31)+.59*panel(a,.71,.08,.39);
 float strip=.91*panel(a,.18,.022,.081)+.77*panel(b,-.33,.035,.137)+.65*panel(b,.86,.021,.165);
 float sky=.43+.43*n.y;
 float spec=.035+.43*key+.52*strip+.29*edge+.13*sky;
 float mirror=.16+.53*panel(sweep,-.92,.043,.52)+.35*panel(sweep,.82,.06,.61);
 float top=smoothstep(.94,.999,L.y);
 vec3 silver=vec3(.89,.946,1.);
 vec3 lime=vec3(.188,1.,.105);
 vec3 dark=vec3(.151,.162,.181);
 vec3 color=dark*(.12+.34*sky+.26*key+.23*strip)+silver*(.16*edge+.048*strip+.033*key);
 color+=.026*grain+.023*brush;
 if(kind==0.||kind==4.){
  vec3 face=vec3(.282,.287,.302)*(.31+1.44*mirror-.112*M.z)+.048*brush+.021*grain;
  color=mix(color,face,top);
  color+=.069*strip+.107*edge;
  if(edition==1.)color*=.93+.07*panel(M.x,0.,.49,.35);
  if(edition==2.)color*=.87+.13*top;
 }else if(kind==1.){
  color*=.37;
  color+=led*(.074*open+.039*flash)*top;
 }else if(kind==2.){
  color=alloy*(.153+.91*spec+.049*grain+.048*brush);
  color+=silver*.174*strip+top*alloy*(.21*mirror+.132);
 }else if(kind==3.){
  color*=.48;
 }else if(kind==5.){
  float pos=abs(M.x);
  float p=panel(pos,mix(1.7,-.25,charge),.143,.37);
  if(edition==1.)p=.5+.49*sin(13.*t+M.y*3.+sign(M.x)*(1.-charge)*2.7);
  if(edition==2.)p=panel(sweep,0.,.16,.77);
  if(edition==3.)p=panel(atan(M.z,M.x),rake,.26,.73);
  color=led*(.69+.2*charge+.21*p)+vec3(.08+.38*p+.21*flash);
  if(edition==2.)color=mix(color,dark*(.147+.4*mirror)+.036*brush+led*open*(.15*panel(sweep,0.,.02,.46)+.037),top);
  if(edition==3.&&M.y<.165)color*=.044+.21*open;
 }else if(kind==6.){
  float patina=.5+.5*cos(91.*radius);
  color=vec3(.03,.045,.052)+.02*grain+.015*patina+led*(.013+.018*open+.045*flash);
 }else if(kind==7.){
  // Polished hoops and lathed bezels catch a second long softbox.
  float phase=edition==1.?M.z*2.3+M.y*.86:atan(M.z,M.x)*3.0;
  float arc=.5+.5*cos(phase+.52*rake);
  color=silver*(.061+.67*spec+.24*arc+.061*brush+.04*grain+.087*pow(arc,8.));
  color+=led*.088*flash;
 }else if(kind==8.){
  float rim=panel(abs(M.x),1.101,.01,.117);
  color+=led*(.14*rim+.024*flash);
 }else if(kind==9.){
  // The ceramic aperture picks up radial hairlines from its lapped blades.
  float polar=atan(M.z,M.x);
  float u=fract((polar+.72*radius-.115*rake)*1.909859);
  float seam=smoothstep(.0,.026,u)*(1.-smoothstep(.985,1.,u));
  float notch=panel(u,.046,.008,.022);
  float anis=.5+.5*cos(3.*polar-.28*rake+.36*u);
  vec3 plate=silver*(.064+.154*spec+.2*anis*anis+.04*brush+.019*grain+.153*notch);
  color=mix(color,plate*(.22+.78*seam),top);
 }else if(kind==10.){
  float axial=.5+.5*cos(atan(M.z,M.x)*3.+rake);
  color=vec3(.004,.036,.03)+vec3(.036,.39,.21)*(.03+.62*axial*axial+.59*open)+.133*silver*spec;
 }else if(kind==11.){
  // Sunken glass dial. The mark contracts independently of the outer blades.
  color=vec3(.007,.017,.019)+vec3(.026,.034,.037)*mirror+led*.038*flash;
 }else if(kind==12.){
  float r=radius+.029*M.z;
  float bands=pow(.5+.5*cos(r*68.-open*16.),5.);
  color=vec3(.003,.013,.012)+led*(.14*bands+.23*open)*smoothstep(.29,1.,r);
 }else if(kind==13.){
  if(length(seat)>1.062)discard;
  color=silver*(.031+.185*spec+.092*mirror+.016*grain)+led*.086*open;
 }
 if(kind==4.||kind==11.){
  float size=edition==3.?1.24:edition==2.?1.38:1.39;
  if(kind==11.) size*=max(.001,1.-smoothstep(.849,1.,charge));
  vec2 st=(M.xz+(edition==2.?vec2(.02,.182):vec2(0.)))/size+.5;
  float cover=step(max(abs(st.x-.5),abs(st.y-.5)),.5)*top;
  float ink=texture(printMap,st).r*cover;
  float lip=(texture(printMap,st+vec2(.002,.007)).r-texture(printMap,st-vec2(.002,.007)).r)*cover;
  color=mix(color,lime*(.88+.102*mirror+.087*flash)+.014*brush,ink)+.21*lip;
 }
 float peak=max(max(color.r,color.g),max(color.b,.001));
 float excess=max(0.,peak-.886);
 color*=(peak-excess+excess/(1.+9.*excess))/peak;
 // Warm the shell only along the visible surface. The dark material
 // retains its brushed relief and catches a travelling specular edge.
 float luma=dot(color,vec3(.28,.56,.16));
 float keyline=panel(R.x+.36*R.y,rake,.013,.143);
 vec3 gold=vec3(1.46,.83,.176)*luma+vec3(.22,.29,.37)*smoothstep(.52,1.,luma)
     +vec3(.26,.16,.062)*keyline*(.27+edge);
 color=mix(color,gold,gilding);
 outColor=vec4(clamp(color,0.,1.),1.);
}`;
function mill(gl){
 const prog=productLight(gl,boxVert,boxFrag);gl.useProgram(prog);
 const loc={};for(const k of 'camera center hinge travel turn zoom alloy led t open charge flash rake kind edition gilding printMap'.split(' '))loc[k]=gl.getUniformLocation(prog,k);
 const meshes=new Map();
 // The same contour sweeper cuts the clamshell, hollow cuffs, shifting plates
 // and turned annuli. Cache only fixed geometry, never a per-frame parameter.
 function stock(w,h,d,r,b,bore,axis,shape){
  const key=[w,h,d,r,b,bore,axis,shape].join();
  if(meshes.has(key))return meshes.get(key);
  const data=[],indices=[];
  const profile=[];
  if(shape==='bolt'){
   // Clockwise in the XZ plane. The asymmetric nose and re-entrant shoulder
   // leave a clean, uninterrupted upper face for the enamel mark.
   const verts=[[-1.39,.252],[-.97,-.995],[1.15,-1.26],[.985,.255],[-.73,1.455],[-.578,.384]];
   const unit=(x,z)=>{const l=Math.hypot(x,z);return [x/l,z/l]};
   for(let i=0;i<verts.length;i++){
    const [x,z]=verts[i],p=verts[(i+5)%6],q=verts[(i+1)%6];
    const [ax,az]=unit(x-p[0],z-p[1]),[bx,bz]=unit(q[0]-x,q[1]-z);
    const ang=Math.atan2(ax*bz-az*bx,ax*bx+az*bz);
    const rad=(i===4?.035:.057)*Math.sign(ang);
    const len=Math.tan(ang/2)*rad;
    for(let k=0;k<=6;k++){
     const a=Math.atan2(-ax,az)+ang*k/6,nx=C(a),nz=S(a);
     profile.push([w*(x-len*ax+rad*(nx-az)),d*(z-len*az+rad*(nz+ax)),nx,nz])
    }
   }
  }else if(shape==='blade'){
   for(const side of [-1,1])for(let j=0;j<=12;j++){
    const r=.009+1.24*(side<0?j:12-j)/12;
    const a=side*.396+.38*r;
    profile.push([r*C(a),r*S(a),-side*S(a),side*C(a)])
   }
  }else if(shape==='round'){
   for(let i=0;i<112;i++){
    const a=i*TAU/112;
    profile.push([w*C(a),d*S(a),C(a),S(a)])
   }
  }else{
   for(let j=0;j<4;j++)for(let i=0;i<=12;i++){
    const a=(j+i/12)*PI/2,nx=C(a),nz=S(a);
    profile.push([(j===0||j===3?1:-1)*(w-r)+r*nx,(j>=2?-1:1)*(d-r)+r*nz,nx,nz])
   }
  }
  const ring=profile.length;
  function link(a,b){
   for(let i=0;i<ring;i++){
    const j=(i+1)%ring;
    indices.push(a+i,b+i,b+j,b+j,a+j,a+i)
   }
  }
  function band(y,offset,side,up){
   const head=data.length/6;
   for(const [x,z,u,v] of profile){
    const X=x-u*offset,Z=z-v*offset;
    if(axis)data.push(y,-X,Z,up,-side*u,side*v);
    else data.push(X,y,Z,side*u,up,side*v)
   }
   if(head)link(head-ring,head);
  }
  const slices=3;
  for(const inside of bore?[false,true]:[false]){
   const sign=inside?-1:1;
   for(const half of [-1,1])for(let j=0;j<=slices;j++){
    const a=PI/2*(j/slices+(half-1)/2);
    band(sign*(half*(h-b)+b*S(a)),(inside?bore:0)+sign*b*(1-C(a)),sign*C(a),sign*S(a))
   }
  }
  const last=data.length/6-ring;
  if(bore)link(last,0);
  else{
   // A centre fan keeps the concave lightning silhouette free of overdraw.
   const c=last+ring;
   if(axis)data.push(-h,0,0,-1,0,0,h,0,0,1,0,0);
   else data.push(0,-h,0,0,-1,0,0,h,0,0,1,0);
   for(let j=0;j<ring;j++){
    const k=(j+1)%ring;
    indices.push(c,j,k,c+1,last+k,last+j)
   }
  }
  const vao=gl.createVertexArray();gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),gl.STATIC_DRAW);
  for(let i=0;i<2;i++){gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,3,gl.FLOAT,false,24,12*i)}
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array(indices),gl.STATIC_DRAW);
  const mesh={vao,count:indices.length};meshes.set(key,mesh);return mesh
 }
 // Pack the brand mask and two grain frequencies into one mipmapped texture.
 const sheet=document.createElement('canvas');sheet.width=sheet.height=768;
 const c=sheet.getContext('2d',{willReadFrequently:true});c.fillStyle='#fff';c.scale(768/360,768/360);c.fill(logo,'evenodd');
 const img=c.getImageData(0,0,768,768).data;
 sheet.width=sheet.height=1;
 let g=2849753,stripe=0;
 for(let j=0;j<img.length;j+=4){
  g=(g*1664525+1013904223)>>>0;
  if(!(j%3072))stripe=g>>>24;
  img[j]=img[j+3];img[j+1]=stripe;img[j+2]=g>>>24;img[j+3]=255
 }
 const texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
 gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,768,768,0,gl.RGBA,gl.UNSIGNED_BYTE,img);gl.generateMipmap(gl.TEXTURE_2D);
 gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
 const zero=[0,0,0];
 return (t,clock,op,charge,flash,push,gilding)=>{
  gl.viewport(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight);gl.clearColor(0,0,0,0);
  gl.enable(gl.DEPTH_TEST);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
  gl.useProgram(prog);gl.uniform1i(loc.printMap,0);gl.uniform1f(loc.gilding,gilding);
  const seal=ss(t,.044,openAt-.129),release=ss(op,.0,.406);
  const surge=bell(op,.012,.39)**2;
  const yaw=[.478,.455,.312,.36][tier]+.043*S(clock*1.63)*(1-seal)-[.239,.349,.112,.04][tier]*seal-.124*release;
  const elevation=[.641,.56,.717,.773][tier]-.129*seal+.042*S(clock*1.56)*(1-seal)+[.037,.006,.106,-.164][tier]*release;
  const roll=.012*S(clock*.84)*(1-seal)+(tier===2?-.097*bell(op,-.236,.337)**2+.036*bell(op,.27,.56):0);
  gl.uniform3f(loc.camera,elevation,yaw,roll);
  gl.uniform3fv(loc.alloy,[[1,.708,.543],[.8,.922,1],[1,.846,.623],[.705,.812,.847]][tier]);
  gl.uniform3fv(loc.led,[[.33,1,.098],[.334,1,.735],[.483,1,.523],[.14,1,.27]][tier]);
  gl.uniform1f(loc.zoom,push);gl.uniform1f(loc.t,t);gl.uniform1f(loc.edition,tier);
  gl.uniform1f(loc.charge,charge);gl.uniform1f(loc.flash,flash);gl.uniform1f(loc.open,ss(op,.0,.281));
  gl.uniform1f(loc.rake,-.51+.52*S(clock*1.38)+1.65*seal-2.39*release);
  let transform;
  const stack=[];
  function reframe(translate=zero,rotation=zero,pivot=zero){
   transform=[pivot,rotation,translate]
  }
  function piece(kind,y,w,h,d,r,b,x=0,z=0,bore=0,axis=false,shape='rect'){
   stack.push([transform,stock(w,h,d,r,b,bore,axis,shape),kind,x,y,z])
  }
  function dial(kind,y,r,h,b,bore=0){
   piece(kind,y,r,h,r,r,b,0,0,bore,false,'round')
  }
  const marks=cues['t'+tier].locks;
  const stroke=i=>ss(t,marks[i]-.057,marks[i]+.084);
  const strike=i=>bell(t,marks[i]-.051,marks[i]+.107)**2;
  reframe();
  if(tier===0){
   // Pulse. The sprung tongue actually clears the front edge before the hinge fires.
   const latch=stroke(0);
   piece(3,-.421,1.42,.069,.943,.243,.058);
   piece(0,-.219,1.485,.22,1.007,.287,.115);
   piece(6,-.014,1.373,.03,.904,.208,.016);
   piece(3,-.012,1.47,.045,.998,.28,.019,0,0,.077);
   piece(5,.034,1.456,.014,.988,.283,.01,0,0,.05);
   for(const x of [-.884,.884])piece(2,.074,.141,.102,.105,.078,.038,x,-.90);
   reframe([0,-.096*latch-.059*strike(0),.026*latch]);
   piece(3,.023,.267,.129,.095,.054,.044,0,1.023);
   piece(2,.027,.234,.106,.084,.05,.038,0,1.068);
   const arcing=ease(op,.0,.351);
   reframe(zero,[-1.223*arcing-.066*surge,0,0],[0,.046,-.936]);
   piece(1,.062,1.359,.014,.881,.221,.011);
   piece(0,.173,1.485,.112,1.007,.287,.063);
   piece(2,.292,1.476,.039,.997,.279,.025);
   piece(4,.331,1.429,.023,.951,.234,.02);
  }else if(tier===1){
   // Resonance. The two independent resonators meet in phase, then slide apart.
   piece(0,-.218,1.462,.258,.918,.467,.119);
   piece(6,.025,1.335,.026,.815,.391,.023);
   piece(3,.041,1.397,.032,.884,.422,.022,0,0,.12);
   const lift=ss(op,.098,.38);
   reframe([0,.324*lift+.049*surge,-1.126*lift],[-.926*lift,0,0]);
   piece(4,.245,1.442,.192,.894,.445,.117);
   for(const sign of [-1,1]){
    const phase=sign<0?0:1;
    const oscillation=(.043*S(31*t+2.18*sign*(1-charge))+.059*strike(phase))*bell(t,.07,openAt);
    const split=ease(op,.0,.264);
    const x=sign*(1.033+.516*split+.081*surge+oscillation);
    reframe([x,.017*surge,0],[.087*oscillation,0,sign*.116*surge]);
    const hoop=(kind,width,offset,bevel,thickness,side=0)=>
     piece(kind,0,.65+offset,width,1.065+offset,.545+offset,bevel,side,0,thickness,true);
    hoop(3,.168,-.015,.038,.112);
    for(const j of [-1,1])hoop(7,.083,.024,.017,.109,j*.113);
    hoop(5,.028,.013,.009,.058);
   }
  }else if(tier===2){
   // Shift. Three separate sleds engage, then move on opposing diagonal rails.
   const brake=bell(op,.215,.402)**2;
   for(let i=0;i<3;i++){
    const k=i-1;
    const align=stroke(i),contact=strike(i);
    const travel=ease(op,.025*(2-i),.317+.013*k);
    const throwX=k*(.48*travel+.078*brake-.092*(1-align));
    const throwY=k*(.341+.543*travel+.056*brake+.045*(1-align))-.034*contact;
    const throwZ=k*(-.32*travel+.06*(1-align));
    reframe([throwX,throwY,throwZ],[-.11*travel*k,.072*k*(1-align)-.14*k*travel,.061*k*surge]);
    const slab=(kind,y,s,h,b)=>piece(kind,y,s,h,s,0,b,0,0,0,false,'bolt');
    slab(0,-.031,1,.126,.035);
    slab(2,.102,1.001,.036,.023);
    slab(i===2?4:6,.136,.93,.017,.013);
    if(i!==2)slab(5,.161,.963,.012,.01);
   }
  }else{
   // Singularity. Nested races counter-rotate, exposing the shaded throat.
   // Each of the eight shutters travels tangentially underneath the bezel.
   const clamp=ss(op,-.52,-.12);
   const impulse=marks.reduce((n,_,i)=>n+strike(i),0);
   const iris=ss(op,.0,.305);
   const rotation=.078*clock+.461*charge+.044*impulse-.687*iris;
   reframe();
   dial(12,-.294,1.164,.032,.018);
   dial(3,-.22,1.471,.191,.095,.476);
   dial(0,-.036,1.57,.259,.112,.52);
   dial(7,.206,1.559,.026,.019,.238);
   for(let i=0;i<3;i++){
    const radius=1.022-.021*i;
    dial(5,.086-.128*i,radius,.012,.009,.048);
   }
   reframe(zero,[0,rotation,0]);
   dial(9,.255,1.545,.068,.047,.244);
   dial(7,.279,1.317,.028,.017,.053);
   reframe([0,.094*surge,0],[0,-rotation,0]);
   dial(10,.216,1.276,.081,.039,.194);
   dial(7,.29,1.114,.066,.026,.117);
   dial(5,.303,.987,.014,.01,.033);
   if(iris<1){
    for(let j=0;j<8;j++){
     const a=j*PI/4+.37*iris;
     reframe([iris*1.18*C(a),.19,iris*1.18*S(a)],[0,a,0]);
     piece(13,0,1,.022,1,0,.006,0,0,0,false,'blade');
    }
   }
   if(op<.087){
    reframe([0,-.049*clamp-.059*ss(op,0,.087),0],[0,-.037*clamp,0]);
    dial(11,.264,.976,.021,.013);
   }
  }
  // Front-to-back with early depth rejection on the opaque chassis.
  gl.enable(gl.CULL_FACE);gl.frontFace(gl.CCW);gl.cullFace(gl.BACK);
  let last=null;
  for(let j=stack.length-1;j>=0;j--){
   const [move,mesh,kind,x,y,z]=stack[j];
   if(move!==last){
    gl.uniform3fv(loc.hinge,move[0]);gl.uniform3fv(loc.turn,move[1]);gl.uniform3fv(loc.travel,move[2]);last=move
   }
   gl.bindVertexArray(mesh.vao);gl.uniform3f(loc.center,x,y,z);gl.uniform1f(loc.kind,kind);gl.drawElements(gl.TRIANGLES,mesh.count,gl.UNSIGNED_SHORT,0)
  }
  gl.bindVertexArray(null)
 }
}
let drawObject=null,caseFail=false;
const atlas=[];
function canDecodeBitmap(){
  const policy=document.querySelector('meta[http-equiv="Content-Security-Policy" i]')?.content;
  return typeof fetch==='function' && typeof createImageBitmap==='function' &&
     typeof window.ImageBitmap?.prototype.close==='function' &&
     /(?:^|;)\s*connect-src\s+'self'(?=;|\s|$)/i.test(policy);
}
function loadAtlas(id=tier){
 if(!atlas[id]){
  const url=imageFor('./fallback'+id+'.webp');
  // Only the application shell opts into same-origin connections. The
  // offline player has an image-only CSP and must never attempt a fetch.
  if(canDecodeBitmap()){
   atlas[id]={url}
  }else{
   const img=new Image();
   img.src=url;
   atlas[id]=img;
  }
 }
 return atlas[id]
}
const decodedCases=new WeakSet();
// Keep the compressed source for replay, but drop the 24 MiB backing
// as soon as the last opening pose has left the screen.
function releaseCase(sheet){
 if(!sheet?.url)return;
 sheet.pending=null;
 sheet.bitmap?.close();
 sheet.bitmap=null;
 decodedCases.delete(sheet);
}
studioSurface.addEventListener('webglcontextlost',e=>{
 e.preventDefault();
 if(caseImage)decodeAtlas(loadAtlas()).catch(()=>{});
});
studioSurface.addEventListener('webglcontextrestored',()=>{drawObject=null;caseFail=false});
// Baked from the same meshes. Denser sampling near the release preserves
// the change of direction when WebGL is unavailable.
// 20 charging frames and 28 opening frames (8 columns by 6 rows).
// The first part follows the tier's own clock. Each frame is a direct
// projection of the 3D model. Light, card, sound and camera remain live.

function projectAtlas(op,y){
 loadAtlas();const img=atlas[tier];
 if(decodedCases.has(img)){
  const source=img.bitmap||img;
  const width=source.naturalWidth??source.width,height=source.naturalHeight??source.height;
  const legacy=width===height;
  const columns=legacy?4:8,side=width/columns;
  const nearest=op<0?Math.round(20*(1+op/openAt)):20+Math.round(op*27/.66);
  const frame=legacy?(op<0?0:Math.min(15,1+Math.round(op*32))):Math.min(47,Math.max(0,nearest));
  ctx.drawImage(source,(frame%columns)*side,Math.floor(frame/columns)*side,side,side,10,y-260,520,520)
 }else if(decodedCases.has(caseImage)){
  const w=caseImage.naturalWidth/3,h=caseImage.naturalHeight/2;
  if(realmFallback) ctx.drawImage(caseImage,67,y-168,406,338);
  else ctx.drawImage(caseImage,w*[0,1,2,2][tier],h*[0,1,0,1][tier],w,h,67,y-168,406,338)
 }else throw Error('Case image unavailable');
}
// A brief refracted edge follows the moving lid on ordinary results.
// The trajectory identifies the mechanism even in the 600ms edit.
function catchEdge(op){
 const time=step(op,-.087,.47);
 if(time<=0||time>=1)return;
 const intensity=bell(time,0,1)**2;
 ctx.save();
 ctx.globalCompositeOperation='lighter';ctx.globalAlpha*=intensity;
 ctx.translate(270,414-76*time);
 if(tier===2)ctx.rotate(-.41);
 const split=tier===1||tier===3;
 for(const side of [-1,1]){
  const phase=side*(.5+2.4*time),x=side*(164*out(time)),y=split?42*S(phase):12*side;
  const hue=glaze[tier];
  halo(x,y,92,13,hue,.39);
  star(x,y,32,'#f0fffc',.93,.24);
  if(split)ellipse(0,0,164*out(time),47+18*time,hue,1.6,.72,phase,phase+1.47,-.115);
  else line(0,0,x,y,hue,1.7,.91);
 }
 ctx.restore()
}
function caseStage(t,clock,op,impulse,opacity){
 if(opacity<=.001)return;
 const breath=1-ss(t,.04,openAt-.154),pulse=pulseSequence(t,cues['t'+tier].locks,.078);
 const release=ss(op,.242,.741),hit=bell(op,.007,.235)**2;
 const y=422+4.8*S(clock*1.59)*breath+8*(1-breath)+3*hit+135*release-pulse*1.83;
 const size=1+.077*(1-breath)-.26*release-.026*hit;
 const sh=ss(t,.022,openAt-.175);
 const gold=0; // All sealed cases have a neutral finish.
 ctx.save();ctx.globalAlpha=limit(opacity);
 if(studioGL&&!caseFail&&!studioGL.isContextLost()){
  try{
  const resolution=economySky?378:canvas.width>840?1032:canvas.width>625?700:534;
  if(studioSurface.width!==resolution){studioSurface.width=resolution;studioSurface.height=resolution}
  if(!drawObject)drawObject=mill(studioGL);
  drawObject(t,clock,op,sh,impulse+hit+pulse*.39,.432*size,gold);
  ctx.drawImage(studioSurface,270-260,y-260,520,520)
  }catch{caseFail=true;projectAtlas(op,y)}
 }else projectAtlas(op,y)
 ctx.restore()
}

// scene
let economySky=false;
const glaze=['#ebac88','#89cae0','#f6cf85','#67fb90'];
const pool=['#a67050','#638eb4','#bd9355','#30976b'];
const chamberCuts=new Path2D(),thinCuts=new Path2D();
for(const [cut,n] of [[chamberCuts,24],[thinCuts,8]]){
 for(let i=0;i<n;i++){
  const u=i/(n-1);
  cut.moveTo(-367,-365+139*u);
  cut.bezierCurveTo(-107,-289+133*u,-295+138*u,-38-55*u,-143+15*u,79+18*u);
  cut.bezierCurveTo(-72+166*u,137+145*u,51+136*u,233-92*u,331+72*u,398-98*u)
 }
}
function chamberLight(clock,op,charge,colour){
 const exposure=ss(clock,.025,.167)*(1-ss(op,.69,1.43));
 if(exposure<.001)return;
 const unlock=ss(op,-.08,.56),swell=bell(op,-.18,.54)**2;
 const lit=(.72+.22*charge+.46*swell)*(economySky?.76:1);
 ctx.save();ctx.translate(270,416);
 ctx.globalCompositeOperation='lighter';
 const pivot=.123+.071*S(clock*.77)-.20*charge+.41*unlock;
 ctx.rotate(pivot);
 const width=1.22-.19*charge+.45*unlock;
 const depth=1.12-.15*charge+.13*unlock;
 ctx.scale(width,depth);
 const edge=grad(-230,-288,-127,211,colour+'00',[.11,colour+'77'],[.29,colour],[.526,colour+'31'],[.67,colour+'00'],[.81,colour+'c2'],colour+'00');
 for(let side=0;side<2;side++){
  ctx.save();
  ctx.rotate(side*PI);
  ctx.globalAlpha*=limit(exposure*lit);
  halo(-223,-152+47*charge,136,193,colour,.126);
  ctx.strokeStyle=edge;
  ctx.globalAlpha*=.294;
  ctx.lineWidth=.81;ctx.stroke(economySky?thinCuts:chamberCuts);
  ctx.restore()
 }
 ctx.restore()
}
function poolLight(clock,op,charge){
 const opening=bell(op,-.106,.463)**2,show=ss(op,.26,.72);

 const tone=pool[tier];

 const c=tone;
 const incoming=ss(op,.24,.763);
 halo(255+31*S(clock*.49),373,448,366,tone,(.165+.073*charge+.09*opening)*(1-incoming));
 const change=ss(op,1.025,1.56);
 halo(263,430,424,381,tone,.171*incoming*(1-change));
 halo(263,430,424,381,tone,( .171*incoming)*change);
 if(op<1.43)chamberLight(clock,op,charge,glaze[tier]);
 const l=342+52*S(clock*.43)+123*charge;
 halo(l,335,217,226,'#bbd5e6',.059*(1-show));
 if(!show||show<1){
  const fade=1-show;
  halo(275,556,304,85,tone,.32*fade);
  halo(270,562,217,29,glaze[tier],(.12+.185*opening)*fade);
  halo(260,562,156,26,'#000406',.97*fade);
  halo(259,564,112,16,'#000104',.84*fade);
  // A grazing pool of reflected light. Contours follow the print on an A9 pass.
  ctx.save();ctx.globalAlpha=fade;
  ctx.translate(270,552);ctx.rotate(-.045);
  for(let i=0;i<14;i++){
   const r=108+i*8;
   const a=clock*.27+i*.063+charge;
   ellipse(0,0,r,.199*r,glaze[tier],.84,.105*(1-i/14),a,a+4.24);
  }
  ctx.restore()
 }
 if(show>.005){
  const impact=0;
  halo(270,579,200,22,'#000306',.79*show);
  halo(270,583,184+impact*36,16,c,.089*show)
 }
}
// Light belongs to the mechanism. The two passes share the camera clock;
// the sealed cases are identical until their own opening begins.
function mechanism(t,op,near){
 if(op>1.16)return;
 const marks=cues['t'+tier].locks;
 const charge=ss(t,.07,openAt-.14),click=pulseSequence(t,marks,.082);
 const release=ss(op,0,.43),fade=1-ss(op,.39,1.135);
 const y=422+8*charge+135*ss(op,.242,.741);
 ctx.save();
 ctx.globalCompositeOperation='lighter';
 if(tier===0){
  if(near){
   const run=ss(t,.283,.932),spark=bell(t,.243,.996)**2;
   const x=270+145*(1-run);
   const v=485-10*charge;
   halo(x,v,42,5,'#94ff55',spark*.67);
   halo(540-x,v-26*(1-run),39,5,'#94ff55',spark*.67);
   halo(270,v,82,14,'#cdff86',.39*bell(op,-.087,.232)**2);
  }else{
   const p=step(t,.288,1.26);
   ellipse(270,555,113+127*out(p),22+18*out(p),'#bfeb8a',1.4,.4*bell(p,0,1)**2);
  }
 }else if(tier===1){
  for(const side of [-1,1]){
   const rise=ss(t,marks[side<0?0:1],.847);
   const phase=(1-charge)*side*.41;
   const amp=rise*fade*(.63+.37*C(t*15+phase));
   if(!near)halo(270+side*(135+52*release),420,96,194,'#69ffd0',.27*amp);
   if(near){
    const wave=bell(op,-.089,.864);
    ctx.globalAlpha=wave*fade;
    for(let i=0;i<5;i++){
     const p=step(op,i*.042-.075,.59+i*.083);
     const x=270+side*(143-73*p);
     const r=22+93*p;
     const a=side===1?PI:0;
     ellipse(x,y-25-44*release,r,r*1.15,'#87ffd9',1.22,amp*bell(p,0,1),a-1.27,a+1.27);
     ellipse(x,y-25-44*release,r,r*1.15,'#cdfaff',.86,.71*amp*bell(p,0,1),a-.89,a-.51);
    }
   }
  }
 }else if(tier===2){
  // The rails accelerate in sequence. The shafts vanish at the stop,
  // leaving their travelling highlights reflected on the pass.
  ctx.translate(270,422);ctx.rotate(-.522);
  if(!near){
   for(let rail=0;rail<3;rail++){
    const v=(rail-1)*91;
    const p=step(t,marks[rail]-.05,marks[rail]+.57);
    const strength=bell(p,0,1)**2;
    const x=-315+740*p;
    halo(x,v,183,16,'#ffe5a3',.49*strength);
    glowLine(x-217,v,x,v,'#ffe5a3',1.4,.61*strength);
   }
  }
  for(let k=0;k<(economySky?16:32);k++){
   const [a,b,c,d]=particles[k];
   if(near!==(k<7))continue;
   const rail=k%3;
   const p=step(op,[-.026,.063,.143][rail]+a*.061,.383+b*.295);
   if(p<=0||p>=1)continue;
   const v=(rail-1)*81+(b-.5)*(near?21:311);
   const x=(rail===1?-1:1)*(-530+1180*p);
   const len=(rail===1?-1:1)*(62+c*276);
   const strength=bell(p,0,1)*fade;
   const col=d>.54?'#aeffc5':'#ffdf95';
   const band=grad(x-len,v,x,v,col+'00',[.86,col+'81'],'#f4fff7');
   const width=k<3?2.1:.42+.73*d;
   line(x-len,v,x,v,band,width,.97*strength);
   if(k<5)halo(x-len*.17,v,94,6,col,.38*strength);
  }
  if(near){
   const stop=bell(op,.245,.415)**2;
   halo(18,-26,213,17,'#fff1af',.41*stop);
   halo(6,3,197,46,'#a8ffc1',.2*stop);
  }
 }else{
  // Collapse all motion into the seal during the 120 ms silence. The two
  // halves of the lensed orbit pass behind the core and across the lip.
  const fall=ss(op,-.61,-.12),voidTime=fall*(1-ss(op,.0,.202));
  const energy=ss(t,.04,.71)*(1-voidTime);
  const radius=225-119*fall+146*release;
  const level=420+37*release+16*ss(op,.35,.78);
  if(!near){
   ctx.globalCompositeOperation='source-over';
   rect(-20,0,580,960,0,'rgba(0,4,7,'+.76*voidTime+')');
   ctx.globalCompositeOperation='lighter';
   const draw=ss(t,.084,.637)*(1-ss(op,-.22,-.122));
   const n=economySky?24:54;
   for(let j=0;j<n && draw>.003;j++){
    const [a,b,c,d]=particles[j];
    const r=(184+165*a)*(1-.79*fall);
    const phi=b*TAU+.74*t+fall*2.62+.4*c;
    const x=270+r*C(phi),v=391+.68*r*S(phi);
    const arc=.012+.062*c+.24*fall;
    ellipse(270,391,r,r*.68,'#8cfbbf',.62+.45*d,draw*(.12+.29*a),phi-arc,phi);
    if(j%3===0)ellipse(x,v,1.15,1.15,'#b1ffdc',1,.67*draw,0,TAU,0,true)
   }
   halo(270,400,281,178,'#22d781',(.10+.15*click)*energy);
  }
  if(near){
   const collapse=1-ss(op,-.155,-.108);
   if(collapse>0){
    const r=114*(1-fall),v=390;
    ellipse(270,v,r,.59*r,'#8aff8a',1.31,fall*collapse);
    halo(270,v,r*.87+17,18,'#83ff96',.43*fall*collapse);
   }
  }
  const light=ss(op,.015,.348)*fade;
  if(light>.001){
   ctx.translate(270,level);ctx.rotate(-.093);
   if(!near){
    // A lens-like arch, brightest at the two tangents to the equatorial band.
    for(let k=0;k<11;k++){
     const r=radius*(.549+.017*k);
     ellipse(0,0,r,r*.95,'#47fcaa',k===3?2:.87,light*(k===3?.8:.21),PI,TAU);
    }
    halo(0,-radius*.53,174,64,'#13ee86',light*.26);
   }
   const a=near?0:PI,b=near?PI:TAU;
   for(let j=0;j<9;j++){
    const r=radius*(.77+j*.033);
    const h=r*(.161+.036*S(j*.75+op*6));
    const alpha=light*(1-.18*Math.abs(j-4));
    ellipse(0,0,r,h,'#2bf992',.8,alpha*.51,a,b);
    if(j===4){
     ellipse(0,0,r,h,'#79ffae',6,alpha*.11,a,b);
     ellipse(0,0,r,h,'#d4ffda',1.61,alpha*.76,a,b);
     for(const sign of [-1,1])halo(sign*r,0,49,13,'#72ffaf',alpha*.71);
    }
   }
   if(near)halo(0,5,139,18,'#90ffb3',.48*bell(op,.014,.353)**2);
  }
 }
 ctx.restore();
}
// Cut light along the same three axes as the gold carriage. One reflected
// strip passes over the lower plate, breaks at the seam and catches the card.
function shiftCaustic(op,front){
 const launch=bell(op,-.096,.799)**2;
 const dt=op-1.5,echo=bell(dt,-.288,.462)**2;
 if(launch+echo<.002)return;
 ctx.save();ctx.translate(270,418);ctx.rotate(-.522);
 ctx.globalCompositeOperation='lighter';
 if(front){
  const k=ss(op,.115,.681),trace=bell(op,.121,.696)**2;
  if(trace>.001){
   const u=-276+548*k,v=68-112*k;
   halo(u,v,86,5,'#ffe5ae',trace*.79);
   star(u,v,21,'#fff9e3',trace*.86,.22)
  }
 }else{
  for(let i=-1;i<=1;i++){
   const dir=i===0?-1:1;
   const tilt=ss(op,.04+i*.042,.665+i*.042);
   const x=dir*(-292+548*tilt),y=i*(65+51*tilt);
   if(launch>.002){
    ctx.save();ctx.translate(x,y);ctx.scale(dir,1);
    ctx.globalAlpha=launch;
    const band=grad(-275,0,18,0,'#cb922500',[.64,'#ffc67021'],[.87,'#ffe7c24a'],'#fff6cd00');
    shape([[-275,9],[-67,-9],[15,-8],[-19,4],[-161,9]],band);
    line(-173,5,-14,4,grad(-173,0,-14,0,'#e9a84800','#ffe297','#fff9e9'),1.22,.85);
    halo(-11,1,92,9,'#ffcb7b',.31);ctx.restore()
   }
  }
  if(echo>.002){
   // The two reflected planes shear past one another at the flip.
   const d=ss(dt,-.241,.31);
   for(const sign of [-1,1]){
    ctx.save();ctx.scale(sign,sign);
    const x=9+255*d,y=31+56*d;
    ctx.globalAlpha=echo;
    halo(x,y,196,13,'#ffcf81',.46);
    line(x-337,y,x+94,y,grad(x-337,0,x+94,0,'#e8ab6700','#ffe097','#ffffff','#faba5a00'),1.65,.87);
    for(let k=1;k<=4;k++)line(x-213,y+k*4,x+44-k*13,y+k*4,'#ffe3b5',.66,.22/k);
    ctx.restore()
   }
  }
 }
 ctx.restore()
}
// The lock's ring turns upright around the emerging card, then separates
// into two rims only when the second card actually exists in this receipt.
function eventHorizon(op,front){
 if(op<.241||op>2.17||front&&op>=1.321)return;
 const p=ss(op,.306,1.321),tilt=bell(op,.361,1.503);
 const at=op-1.5;
 const strength=ss(op,.239,.696)*(1-ss(at,.06,.65));
 const radius=204+23*tilt-56*ss(at,-.42,-.027)+110*ease(at,0,.64);
 const height=radius*(.198+.824*p);
 const theta=op*1.744+.96*ss(at,-.69,.25);
 ctx.save();ctx.translate(270,450-32*p);ctx.rotate(-.094-.46*tilt);
 ctx.globalCompositeOperation='lighter';
 // The orbit starts in front of the case and travels behind the card face.
 ctx.globalAlpha=strength*(front?(1-p)*.93:.72);
 const start=front?0:PI;
 if(ctx.globalAlpha>.001){
  const sweep=grad(-radius,0,radius,0,'#0baf7300',[.188,'#89ffd8'],[.402,'#55d7bd37'],[.729,'#29f08e49'],'#beffe9');
  for(let k=0;k<4;k++){
   const off=k*k*1.83;
   ellipse(0,0,radius+off,height+off,sweep,k?.83:1.56,k?.48:.87,start,start+PI);
  }
  if(!front&&p>.015){
   ellipse(0,0,radius,height,sweep,1.47,p*.78,0,PI);
   for(let i=0;i<2;i++){
    const angle=theta+i*PI;
    ellipse(0,0,radius,height,'#ccffef',1.76,.89*p,angle-.19,angle);
    halo(radius*C(angle),height*S(angle),27,16,'#6affe0',.53*p)
   }
  }
 }
 ctx.restore()
}

// A fan of light pulls out of the slot along the rising pass. A falloff
// in two axes keeps the light inside the box instead of flashing the frame.
function vaultAir(op){
 if(op<.035||op>.94)return;
 const intensity=bell(op,.036,.871)**2*(tier===0?.78:.51);
 const emerge=ss(op,.088,.817),colour=glaze[tier];
 const y=434+54*emerge,reach=80+249*emerge;
 ctx.save();ctx.globalCompositeOperation='lighter';ctx.translate(270,y);
 const w=110+17*emerge;
 const depth=grad(0,-reach,0,20,colour+'00',[.60,colour+'10'],[.92,colour+'44'],colour+'00');
 for(let j=0;j<11;j++){
  const u=j/5-1,h=u*w;
  const a=h*(1.35+.1*S(6*op+j)),b=12+seed(j*14)*35;
  ctx.globalAlpha=intensity*(.18+.68*seed(7*j+.7));
  shape([[h-7,17],[a-b,-reach],[a+b,-reach],[h+8,17]],depth);
 }
 ctx.globalAlpha=intensity;
 halo(0,-23,156,81,colour,.33);
 halo(0,-3,129,9,'#f6fff6',.54);
 ctx.restore()
}
// Microscopic metallic shavings. Two different trajectories model the rim
// release and the later, inward reflection of the high-grade knot.
function flecks(op,front){

 const scatter=(start,duration,n,grade,sign)=>{
  const age=(op-start)/duration;
  if(age<=0||age>1)return;
  const hue=grade?(look===7?'#fce0a8':look===8?'#cde9f0':'#91f7d8'):glaze[tier];
  const count=economySky?Math.ceil(n*.65):n;
  ctx.save();ctx.globalCompositeOperation='lighter';
  for(let i=0;i<count;i++){
   const [a,b,c,d,e]=particles[i+(sign<0?68:0)];
   const z=c*2-1;
   if(front!==(z>.65))continue;
   const u=(age-.19*a)/(.54+.23*b);
   if(u<=0||u>=1)continue;
   let x,y,theta;
   if(!grade){
    x=(a-.5)*(204+146*u)+31*z*u;
    y=12-u*(115+206*b)+97*u*u;
    theta=1.22+z*.16
   }else{
    const angle=(d-.5)*TAU+sign*(.33+.94*a)*u;
    const radius=102+(41+92*b)*out(u);
    x=(radius+14*z)*C(angle);
    y=(radius+54*d)*S(angle)*.867+28*u*u;
    theta=angle+.89
   }
   const pers=1/(1-.26*z);
   const glint=S(u*PI)**1.25*(.25+.75*Math.abs(S(4.25*u+e*TAU))**9);
   const size=(.31+.93*e)*pers;
   if(front&&size>1.05)halo(270+x,425+y,size*4.43,size*4.43,hue,glint*.22);
   ellipse(270+x,425+y,size*(1+1.2*d),size*.61,e<.77?hue:'#e6fff3',1,glint*(grade?.88:.61),0,TAU,theta,true)
  }
  ctx.restore()
 };
 scatter(.166,.863,31,false,1);
}
function innerLight(op){
 if(op<-.248||op>.631)return;
 const glow=bell(op,-.16,.394)**2,haze=bell(op,.012,.598)**2;
 const x=269,y=435+44*ss(op,.226,.6);
 ctx.save();ctx.globalCompositeOperation='lighter';
 halo(x,y,174,33,glaze[tier],glow*.66);
 halo(x,y,139,5,'#f6ffed',.94*glow);
 halo(x,y-32,124,101,glaze[tier],.43*haze);
 ctx.restore()
}
const ticketCache=new Map();
function ticketLayer(w,h,print=false){
 const sheet=document.createElement('canvas');
 sheet.width=w;sheet.height=h;return sheet.getContext('2d',print?{willReadFrequently:true}:undefined)
}
function ticketImage(id,print){
 if(ticketCache.has(id))return ticketCache.get(id);
 const c=ticketLayer(432,600,true);
 printCrystal(c,print,id,format(10**(id+1)));
 // A partial WebP can have dimensions but no pixels. Do not cache a blank face.
 const pixels=c.getImageData(212,236,8,8).data;
 if (!pixels.some((v,i)=>i%4===3 && v>200)) throw Error('Card print unavailable');
 // The same enamel mark as the physical case, over the artist's stamp.
 c.save();c.translate(343,16);c.scale(.21,.21);
 c.beginPath();c.roundRect(0,0,360,360,40);c.fillStyle='#04090c';c.fill();
 c.translate(9.4,14);c.scale(.92,.92);c.fillStyle='#31f92e';c.fill(logo,'evenodd');c.restore();
 ticketCache.set(id,c.canvas);
 return c.canvas
}

// coin
// The returning coins hit an invisible glass plane below the total.
// Contact, bounce and rotation are all sampled against the same time as the burst.
// Each column has a short sequence of *settled* silhouettes. Only the
// coins still bouncing need projection. Draw the same result after a seek.
const stackRows=[
 [],[[92,739,1,48]],[[92,739,2,50]],
 [[76,735,3,52],[109,741,1,40]],
 [[79,739,5,53],[116,749,2,46]],
 [[55,747,3,45],[88,744,7,51],[121,752,2,43]]
];
const dropGap=.085,restAt=.335;
let coinPiles;
function preparePiles(grade){
 if(coinPiles?.grade===grade)return;
 const columns=[];
 let cells=0;
 for(const side of [-1,1])for(const [i,[px,py,n,w]] of stackRows[grade].entries()){
  const x=side<0?px:540-px,y=py+(side<0?0:2);
  const start=.112+.04*i+(side<0?0:.071),count=side<0?n:Math.max(1,n-(i?0:1));
  const offsets=Array.from({length:count},(_,j)=>side*.9*S(4*j+i));
  columns.push({x,y,w,side,start,count,offsets,first:cells});
  cells+=count
 }
 if(coinPiles?.sheet)coinPiles.sheet.width=coinPiles.sheet.height=1;
 coinPiles={grade,columns};
 if(!cells)return;
 const dest=ctx;
 try{
  // At most 24 compact atlas cells, including the contact shadows.
  ctx=ticketLayer(6*150,Math.ceil(cells/6)*120);
  ctx.scale(1.5,1.5);
  for(const {w,first,count,offsets} of columns)for(let n=1;n<=count;n++){
   const cell=first+n-1;
   ctx.save();ctx.translate(cell%6*100+50,Math.floor(cell/6)*80+56);
   halo(0,10,w*.89,10,'#021b16',.72);
   for(let j=0;j<n;j++){
    ctx.save();ctx.translate(offsets[j],-.109*w*j);ctx.rotate(PI/2);
    flyingCoin(w,-1.203,true);ctx.restore()
   }
   ctx.restore()
  }
  coinPiles.sheet=ctx.canvas
 }finally{ctx=dest}
}
function landing(age,grade){
 if(!grade||age<.112)return;
 for(const col of coinPiles.columns){
  const {x,y,w,side,count,start,offsets}=col;
  if(age<start)continue;
  const settled=Math.max(0,Math.min(count,1+Math.floor((age-start-restAt)/dropGap)));
  if(settled){
   const cell=col.first+settled-1;
   ctx.drawImage(coinPiles.sheet,cell%6*150,Math.floor(cell/6)*120,150,120,x-50,y-56,100,80)
  }else halo(x,y+10,w*.89,10,'#021b16',.72*ss(age,start,start+.21));
  for(let j=settled;j<count;j++){
   const u=age-start-dropGap*j;
   if(u<.016)break;
   const q=step(u,0,.219),rebound=bell(u,.219,restAt)**2,shift=1-q*q;
   const dx=side*shift*(70+3*j)+offsets[j],dy=-.109*w*j-16*shift-4*rebound;
   ctx.save();ctx.translate(x+dx,y+dy);ctx.rotate(PI/2+side*(.092*rebound+shift*.19));
   ctx.globalAlpha*=ss(u,.016,.174);
   flyingCoin(w,-1.203+(1-q)*2.052+.18*rebound);
   ctx.restore()
  }
 }
}
// Mint a single revolution off the reveal clock. The dies repeat every
// half-turn. Trajectory, rim glints and angular velocity stay continuous.
// The main coin still gets the full-resolution moving reflection.
let mintSheet,flightSheet,landedDie,coinTrail;
const mintCell=128,flightCell=72;
// In flight, a glint travels around each side of the coin. The projected
// die repeats every half turn, the silver rim once per full revolution.
function silverEdge(size,s,c){
 const r=size*.496,a=-2.64+.74*s,w=r*(c+.121*Math.abs(s));
 ellipse(0,0,w,r,'#e5fff8',size*.038,.92,a,a+1.13);
 ellipse(0,0,w,r,'#a8ffd9',size*.031,.78,a+PI,a+3.90);
}
function primeMint(reduced){
 if(mintSheet || (reduced && landedDie))return;
 mintInk=grad(0,-34,0,35,'#fefefe',[.48,'#ffffff'],'#d2dfd9');
 for(const hue of ['#dcfff9','#021b16','#48ef9f','#dafff1','#d5fff5','#7affac'])mintLights.set(hue,glowRamp(hue));
 const old=ctx;
 try{
  // A static result still needs the face and the landed stacks, never flight.
  if(!landedDie){
   ctx=ticketLayer(mintCell,mintCell);
   drawA9Coin(64,64,mintCell-4,-1.203,1);
   landedDie=ctx.canvas;
  }
  if(reduced)return;
  ctx=ticketLayer(mintCell*8,mintCell*8);
  for(let i=0;i<64;i++){
   const yaw=PI*i/64;
   drawA9Coin(((i%8)+.5)*mintCell,((i>>3)+.5)*mintCell,mintCell-4,yaw,.5+.5*S(yaw*2+.42))
  }
  mintSheet=ctx.canvas;
  // Composite the distant coins once per player. Retain live highlights
  // for the close passes and as a fallback if the extra surface is unavailable.
  ctx=ticketLayer(flightCell*16,flightCell*8);
  if(ctx){
   for(let i=0;i<128;i++){
    const yaw=PI*i/64;
    ctx.save();ctx.translate((i%16+.5)*flightCell,((i>>4)+.5)*flightCell);
    flyingCoin(flightCell-6,yaw);
    silverEdge(flightCell-6,S(yaw),Math.abs(C(yaw)));ctx.restore()
   }
   flightSheet=ctx.canvas
  }
  ctx=ticketLayer(112,56);
  ctx.fillStyle=grad(0,0,112,0,'#a8dfef00','#bbf1ff15','#b6fff640');
  shape([[0,9],[106,0],[112,56],[0,47]],ctx.fillStyle);
  coinTrail=ctx.canvas;
 }finally{ctx=old}
}
function flyingCoin(size,yaw,rest=false){
 const frame=Math.round(yaw*64/PI)&63;
 const span=size*mintCell/(mintCell-4);
 if(rest)ctx.drawImage(landedDie,-span/2,-span/2,span,span);
 else ctx.drawImage(mintSheet,(frame%8)*mintCell,(frame>>3)*mintCell,mintCell,mintCell,-span/2,-span/2,span,span)
}
// Orthographic cylinder with a reeded edge and two outward-facing dies.
function drawA9Coin(x,y,diameter,yaw=0,gleam=0){
 if(!(diameter>0))return;
 const ramp=(g,...stops)=>{
  for(const [at,col] of stops)g.addColorStop(at,col);
  return g
 };
 if(!drawA9Coin.die){
  const die=document.createElement('canvas');die.width=die.height=384;
  const d=die.getContext('2d');
  d.translate(192,192);
  const disk=(r,fill)=>{
   d.beginPath();d.arc(0,0,r,0,2*Math.PI);d.fillStyle=fill;d.fill()
  };
  const ring=ramp(d.createConicGradient(-.86,0,0),
   [0,'#f5fcff'],[.063,'#555f6b'],[.105,'#293037'],[.19,'#cad6dc'],[.225,'#fcffff'],
   [.3,'#70767a'],[.392,'#202729'],[.45,'#bfc8ca'],[.48,'#4e5c65'],[.53,'#929fa5'],
   [.59,'#f4f8fb'],[.72,'#485059'],[.775,'#d2dfe6'],[.806,'#fff'],[.944,'#343c43'],[1,'#f5fcff']);
  disk(191,ring);
  disk(184,'#151b1f');
  disk(181,ramp(d.createLinearGradient(-126,-121,108,134),
   [0,'#697780'],[.19,'#303d43'],[.38,'#0d171d'],[.75,'#101719'],[1,'#485559']));
  disk(170,ring);
  disk(168,ramp(d.createLinearGradient(-92,-154,84,151),
   [0,'#394146'],[.20,'#253036'],[.45,'#141b20'],[.71,'#0a0f12'],[1,'#202929']));
  d.save();d.clip();d.rotate(-.57);
  let key=67531;
  for(let j=-169;j<169;j++){
   key=(Math.imul(key,1664525)+1013904223)>>>0;
   d.globalAlpha=(key>>>24)/6500;d.fillStyle=key&2?'#d7e9ec':'#000';
   d.fillRect(-170,j,340,1)
  }
  d.restore();
  d.save();d.scale(.647,.647);d.translate(-183,-179);
  for(const [dy,tint] of [[7,'#040809'],[4,'#087318'],[-1.7,'#bcffad'],[0,
   ramp(d.createLinearGradient(47,21,241,309),[0,'#9bff77'],[.39,'#37ff33'],[.79,'#21ea27'],[1,'#2bfc3f'])]]){
   d.save();d.translate(0,dy);d.fillStyle=tint;d.fill(logo,'evenodd');d.restore()
  }
  d.restore();
  drawA9Coin.die=die
 }
 const c=Math.cos(yaw),s=Math.sin(yaw),cw=Math.abs(c),edge=.113*Math.abs(s);
 const sign=s*c<0?-1:1;
 ctx.save();ctx.translate(x,y);ctx.scale(diameter/2,diameter/2);
 if(edge>.00015){
  // The front and back lips are offset by the projected thickness.
  ctx.save();ctx.scale(sign,1);
  ctx.beginPath();
  ctx.ellipse(-edge,0,cw,1,0,Math.PI*.5,Math.PI*1.5);
  ctx.ellipse(edge,0,cw,1,0,-Math.PI*.5,Math.PI*.5);
  ctx.closePath();
  ctx.fillStyle=ramp(ctx.createLinearGradient(0,-1,0,1),
   [0,'#2e3a42'],[.058,'#b1bfca'],[.149,'#4f5e69'],[.23,'#e7f3fa'],[.32,'#838d90'],
   [.43,'#414b57'],[.623,'#222930'],[.75,'#acbbbf'],[.79,'#f6fcff'],[.859,'#5e6b72'],[1,'#1b2429']);
  ctx.fill();ctx.clip();
  // Rib pitch foreshortens at the silhouette. Rails remain continuous.
  const pitch=Math.PI/44,offset=(Math.abs(Math.atan2(s,c))%pitch);
  ctx.beginPath();
  for(let i=0;i<44;i++){
   const angle=pitch*i+offset;
   const sx=-cw*Math.sin(angle),sy=-Math.cos(angle);
   ctx.moveTo(sx-edge*.74,sy);ctx.lineTo(sx+edge*.74,sy)
  }
  ctx.lineWidth=.029;ctx.strokeStyle='#07101bc4';ctx.stroke();
  ctx.restore()
 }
 if(cw>.00015){
  ctx.translate(sign*edge,0);ctx.scale(cw,1);ctx.imageSmoothingQuality='medium';
  ctx.drawImage(drawA9Coin.die,-1,-1,2,2);
  ctx.beginPath();ctx.arc(0,0,.993,0,Math.PI*2);ctx.clip();
  if(cw<.997){
   ctx.fillStyle='rgba(0,6,15,'+(.52*(1-cw))+')';ctx.fillRect(-1,-1,2,2);
   const q=sign*(cw*2-1);
   ctx.fillStyle=ramp(ctx.createLinearGradient(q-.52,-.2,q+.52,.2),
    [0,'#daedff00'],[.43,'#dae8ed2f'],[.61,'#e6f9fe13'],[1,'#daedff00']);
   ctx.fillRect(-1,-1,2,2)
  }
  if(gleam>0&&gleam<1){
   const u=3.34*gleam-1.67;
   ctx.fillStyle=ramp(ctx.createLinearGradient(u-.44,-.18,u+.44,.18),
    [0,'#eeffff00'],[.39,'#e2fffd2e'],[.54,'#f5fff57d'],[.66,'#dcfcf424'],[1,'#e8fafe00']);
   ctx.fillRect(-1,-1,2,2)
  }
 }
 ctx.restore()
}

// mint
// Each reward has a fixed flight sheet. Time and amount are the only inputs,
// so pause, backwards seek and export all sample the same physical trajectories.
const mint=(()=>{
 const sizes=new Map([[2000,4],[2500,5],[3000,6],[4000,7],[11000,9],[12000,10],[12500,11],
  [20000,12],[30000,14],[60000,17],[70000,19],[75000,20],[100000,22],[110000,24],
  [150000,26],[155000,28],[165000,30],[205000,33],[350000,38],[500000,46],[1100000,65]]);
 let flight;
 function prepare(amount){
  const grade=coinBand(amount);
  const count=sizes.get(amount)||[5,11,19,27,46,65][grade],coins=[];
  const wave=grade===5?count-22:count,offset=amount*.017;
  for(let i=0;i<count;i++){
   const a=seed(i+offset),b=seed(i+offset+181),c=seed(i+offset+390),d=seed(i+offset+639),f=seed(i+offset+937);
   const side=i%2?1:-1,percent=(i+.5)/wave,fan=(i>>1)/Math.ceil(wave/2);
   const rain=i>=wave,near=rain?(i-wave)%3===0:i<2||i%5===4||grade>=3&&(i===2||i===3||i%7===6||i%7===5);
   let born=-.40+.17*a,x=270,y=609,h=170+180*c,t=.31+.13*d,vx=side*(330+170*b);
   let z=near?.43+.47*f:.02+.33*f;
   if(grade===0){ // skip across the lower lip
    born=-.4+percent*.204;t=.265+.06*b;h=90+72*c;vx=side*(278+232*a);
   }else if(grade===1){ // crossed jets, one passes in front of the other
    born=-.4+fan*.21;x-=side*(42+27*d);t=.348+.09*f;vx=side*(490+180*b);
    h=159+129*c;
   }else if(grade===2){ // fan with higher central trajectories
    born=-.402+fan*.205+.042*f;t=.349+.138*d;
    h=474-223*(1-fan)**2+110*a;vx=side*(105+490*(1-fan)+79*b);
   }else if(grade===3){ // two successive banks bend outwards
    const delay=i%4>=2;
    born=-.407+(delay?.273:0)+.154*a;
    x+=side*(delay?95:8);t=.343+.141*b;h=289+295*c;
    vx=side*((delay?130:355)+192*d);
   }else if(!rain){ // a tilted circular wave expanding about the lens axis
    const phi=(i*2.39996+.37)+.18*a;
    born=-.398+.106*d+(i%4===3?.217:0);t=.435+.108*b;
    h=316+206*S(phi)+128*c;vx=(510+146*f)*C(phi);
    z=near?.48+.49*a:.04+.29*d
   }else{ // separate shower after the large outward pulse
    born=.229+.346*b;x=270+side*(41+220*c);y=-57-112*f;
    vx=side*(d*195-71);h=0;t=.383
   }
   if(i<2){ // paired large foreshortened coins cross the lens at the burst
    born=-.398+.051*i;x=270;vx=side*[420,528,549,576,602,636][grade];
    t=.356+.02*i;h=[183,212,243,326,354,411][grade]-32*i;z=.86-.07*i
   }
   // The second near pair enters just as the first pair clears the safe area.
   const sweep=grade>=3&&(i===2||i===3);
   if(sweep){
    born=-.255+.062*(i-2);vx=side*(557+47*grade);h=170+30*grade+19*i;t=.348;z=.97;x=270;
   }
   if(!rain&&grade>=3&&i%7===5){
    born=-.107+.113*a;x=270;vx=side*(250+310*b);t=.355;h=169+119*d;z=.58+.21*c;
   }
   const size=(17+36*z+14*b)*(i<2?1.25+.102*grade:sweep?1.99:rain&&near?1.47:1);
   coins.push({i,born,x,y,vx,vy:rain?95+218*a:-2*h/t,g:rain?3490:2*h/t/t,
    near,z,size,side,phase:sweep?.34:i<2?.18:.71*d,spin:side*PI*(sweep?3.61:i<2?3.03:2.5+2*b),tilt:(f-.5)*2.1,roll:side*(.25+1.51*a)})
  }
  coins.sort((a,b)=>a.z-b.z);
  // Cull once the projected coin has fallen below the visible area.
  // The final rain can outlast the first wave by almost a second.
  for(const coin of coins){
   const {born,vy,g,y}=coin;
   coin.end=born+(Math.sqrt(vy*vy+2*g*(819-y))-vy)/g
  }
  const plane=near=>{
   const list=coins.filter(c=>c.near===near);
   return {coins:list,end:Math.max(.436,...list.map(k=>k.end))}
  };
  flight={grade,front:plane(true),back:plane(false)}
 }
 function rim(x,y,size,roll,yaw,glint,alpha){
  ctx.save();ctx.translate(x,y);ctx.rotate(roll);ctx.globalAlpha=alpha;
  if(flightSheet&&size<=flightCell-6){
   const frame=Math.round(yaw*64/PI)&127,d=size*flightCell/(flightCell-6);
   ctx.drawImage(flightSheet,(frame%16)*flightCell,(frame>>4)*flightCell,flightCell,flightCell,-d/2,-d/2,d,d)
  }else{
   flyingCoin(size,yaw);
   silverEdge(size,S(yaw),Math.abs(C(yaw)))
  }
  if(glint>.39&&glint<.63&&size>41){
   const q=bell(glint,.39,.63),s=S(yaw),a=-2.64+.74*s;
   const r=size*.496,g=Math.abs(C(yaw))+.121*Math.abs(s);
   halo(r*g*C(a+.24),r*S(a+.24),r*.44,r*.39,'#dcfff9',q*.86)
  }
  ctx.restore()
 }
 function draw(age,front){
  const {grade}=flight,plane=front?flight.front:flight.back;
  if(age<=-.439||age>=plane.end)return;
  const labels=packSlots();
  ctx.save();
  if(!front){
   const blast=bell(age,-.439,.018)**2;
   const energy=blast+(grade>=3?.67*bell(age,-.134,.435)**2:0);
   if(energy>.002){
    ctx.save();ctx.globalCompositeOperation='lighter';
    halo(270,610,155+grade*35,75+16*grade,'#48ef9f',.37*energy);
    halo(270,610,123+grade*13,12,'#dafff1',.58*energy);
    halo(270,610,61,29,'#d5fff5',.71*energy);
    // The first glancing rim travels on the same plane as the lower light strip.
    if(grade>=2)for(let l=0;l<(grade>3?2:1);l++){
     const j=step(age,-.402+l*.208,.175+l*.208);
     const radius=(230+grade*29)*out(j);
     if(radius>1){
      ellipse(270,604,radius,radius*.113,'#98ffda',1.4,.31*bell(j,0,1)**2,PI*.995,TAU);
      ellipse(270,604,radius*.96,radius*.096,'#abffe6',.7,.24*bell(j,0,1)**2,0,TAU)
     }
    }
    ctx.restore()
   }
  }
  for(const k of plane.coins){
   if(age>=k.end)continue;
   const t=age-k.born;if(t<=0)continue;
   const lens=1/(1-(k.z-.35)*.78*t);
   const x=270+(k.x-270+k.vx*t)*lens;
   const y=k.y+(k.vy+.5*k.g*t)*t;
   const r=k.size*lens;
   if(x<-.6*r||x>540+.6*r||y<-.6*r||y>858)continue;
   const center=1-ss(Math.abs(x-270),159,229);
   const topGuard=ss(Math.abs(x-270)+.35*r,98,166)*(1-ss(y-.38*r,74,115));
   const protect=(1-.93*ss(y,636,688))*(1-.95*center*Math.max(1-ss(Math.abs(y-153),51,105),ss(y,575,626)))*(1-topGuard);
   let ink=1;
   if(Math.abs(y-547)<r*.47+57)for(const slot of labels){
    const dx=Math.abs(x-slot.x)-.39*r,dy=Math.abs(y-547)-.41*r;
    ink=Math.min(ink,.038+.962*Math.max(ss(dx,45,77),ss(dy,10,43)))
   }
   const alpha=ss(t,0,.062)*(1-ss(age,1.15,1.359))*(1-ss(y,719,819))*
    ss(y,-54,32)*(.73+.27*k.z)*protect*ink;
   if(alpha<.01)continue;
   const yaw=k.spin*t+k.phase,roll=k.tilt+k.roll*t;
   const glint=.5+.5*S(yaw*2+.42);
   // Streaks follow the local tangent and shrink near each flight apex.
   if(front&&!economySky&&alpha>.19){
    const sx=k.vx*lens*lens,sy=k.vy+k.g*t;
    const length=Math.min(64,Math.hypot(sx,sy)*.027);
    if(length>10){
     ctx.save();ctx.translate(x,y);ctx.rotate(Math.atan2(sy,sx));
     ctx.globalCompositeOperation='lighter';
     const d=r*.35;
     ctx.globalAlpha=alpha;
     ctx.drawImage(coinTrail,-length-d,-d,length+d,2*d);
     ctx.restore()
    }
   }
   rim(x,y,r*mix(.61,1,ease(t,0,.119)),roll,yaw,glint,alpha);
  }
  ctx.restore()
 }
 return {prepare,draw}
})();

// stacks
// Each face is a type of pass, each exposed edge belongs to one actual copy.
// Use descending grades on every receipt. The hit targets use the same geometry.
let slotsForPrize;
function packSlots(){return slotsForPrize}
function makeSlots(){
 const count=materials.length;
 return materials.map(([key,n],i)=>{
  if(prism){
   const side=count===4?[-.5,-1.5,.5,1.5][i]:[0,-1,1][i];
   return {id:+key,n,side,x:270+side*(count===4?124:162),y:396,w:count===4?110:140,roll:side*.041,lift:Math.min(43,5.65*Math.pow(n-1,.72))}
  }
  const id=+key,side=count===1?0:count===2?i*2-1:i-1;
  const w=count===1?194:count===2?178:148;
  const x=270+side*(count===2?103:165);
  const y=count===1?383:count===2?385:391;
  const roll=side*(count===3?.045:.038);
  const lift=Math.min(46,5.65*Math.pow(n-1,.72));
  return {id,n,side,x,y,w,roll,lift}
 })
}

// All shots of a given case use the same light and sound until a card is chosen.
function opening(t){
 const op=t-openAt,world=t-Math.min(.108,Math.max(0,op+.108));
 poolLight(world,op,ss(t,.056,openAt-.153));
 if(tier===2)shiftCaustic(op,false);
 if(tier===3)eventHorizon(op,false);
 mechanism(t,op,false);
 caseStage(t,world,op,bell(op,-.176,.08)**2,1-ss(op,.39,.773));
 catchEdge(op);
 mechanism(t,op,true);
 if(tier<2){innerLight(op);vaultAir(op)}
 flecks(op,false);
 if(tier===2)shiftCaustic(op,true);
 if(tier===3)eventHorizon(op,true);
 flecks(op,true);
 ctx.save();ctx.globalAlpha=1-ss(op,-.044,.24);
  lettering(boxName(),270,147,37,595,'#f9fafb',-.79);
  lettering(pack.p+' GRAM',270,195,22,480,'#b4bec2',-.21)
 ctx.restore();
 if(op<-.067){
  const a=1-ss(op,-.352,-.067);
  const sub=[newPulse?tr('最高 5,000 A9','Up to 5,000 A9'):tr('最高 12,500 A9','Up to 12,500 A9'),tr('保底 1 张 T3','Guaranteed T3'),tr('50% 开出 T4','50% chance of a T4'),tr('保底 1 张 T4   ·   5% 直发双 T4','Guaranteed T4   ·   5% chance of two T4s')][tier];
  ctx.save();ctx.globalAlpha=a;
  lettering(sub,270,693,22,470,'#c9d1d0',-.24);
  const marks=cues['t'+tier].locks;
  for(let j=0;j<marks.length;j++){
   const x=270+(j-tier/2)*22,lit=ss(t,marks[j]-.03,marks[j]+.067);
   rect(x-7,641,14,3,1.5,lit>.38?'#31f92e':'#465052')
  }
  ctx.restore()
 }

}
function summary(age){
 const r=prize[0]<=7;
 const lab=prism?tr('幻彩 T5','Prismatic T5'):
  top&&prize[0]<1?tr('A9 最高额','Max A9 amount'):top?tr('本档最高奖','Top prize'):extra?tr('双 T4 直发','Two T4 cards'):tier===3&&row===3?tr('直发 1 张 T4','One T4 card'):look===7?tr('稀有组合','Rare set'):look===8?tr('T4 组合','T4 set'):look===3?tr('稀有奖励','Rare reward'):tier===2&&prize[2][4]?tr('开出 T4','T4 card'):degree===0?tr('保底奖励','Guaranteed reward'):tr('本次奖励','Your rewards');
 ctx.save();

 ctx.globalAlpha=ss(age,-.54,-.26);
 if(prism){
  lettering(lab,270,191,52,650,'#f8ffff',-.82)
 }else{
  const tag=r&&!prize[3]?lab+'   ·   '+prize[0]+'%':lab;
  lettering(tag,270,190,top?37:34,610,r?'#ffda80':'#f5f8f6',-.65)
 }
 ctx.restore();

 for (const slot of packSlots()){
   ctx.save();ctx.globalAlpha=ss(age,-.45,-.2);
   stackCount(slot,547+(1-ctx.globalAlpha)*9);
   ctx.restore();
 }
 if(age>-.704){
  const z=ss(age,-.699,-.42),travel=ss(age,-.464,-.034),showInk=ss(age,-.246,.037);
  const delayed=ss(age,.032,.34);
  const amount=mintAmount;
  const size=prize[1]>=1000000?61:prize[1]>=100000?67:71;
  const grade=coinBand(prize[1]);
  const strike=bell(age,-.107,.243)**2;
  const weight=1+strike*(.018+.009*grade);
  ctx.save();ctx.translate(270,658-4*strike);ctx.scale(weight,weight);
  ctx.font='610 '+size+'px Rubik';ctx.letterSpacing='-2px';
  const w=mintWidth;
  const coinSize=mix(94,58,travel)*(.61+.39*z);
  const x=mix(0,-w*.5-37,ss(age,-.474,-.124));
  const y=12*(1-z)-34*bell(age,-.688,-.04)**2;
  ctx.globalAlpha=z;
  halo(x,y,98,86,'#7affac',.105+.124*bell(age,-.35,.28)**2);

  if(age>=.293)ctx.drawImage(drawA9Coin.die,x-coinSize/2,y-coinSize/2,coinSize,coinSize);
  else drawA9Coin(x,y,coinSize,PI*(1.145-1.145*ss(age,-.69,-.144)) ,ss(age,-.139,.293));
  if(age>-.246){
   // Reveal one real number vertically, never cycle through substitute payouts.
   ctx.save();
   if(showInk<1){ctx.beginPath();ctx.rect(-w*.5-5,-48,w+89,6+90*showInk);ctx.clip()}
   ctx.globalAlpha=ss(age,-.229,.009);
   const yOff=-10*(1-showInk);
   const shine=step(age,-.1,.21+grade*.061);
   const amountGrad=shine<1&&grade>=2?grad(-w*.5-95+w*shine+w*.47*shine,0,-w*.5+14+w*shine+w*.47*shine,17,
      '#f4fff9',[.21,'#feffff'],[.65,'#8bffb6'],[.83,'#defff0'],'#ffffff'):
      mintInk;
   lettering(amount,5,yOff,size,610,amountGrad,-2);
   ctx.restore()
  }
  ctx.restore();
  if(delayed>0){
   ctx.save();ctx.globalAlpha=delayed;
   landing(age,grade);
   ctx.restore()
  }
 }
}
// vault-flight
// A read-only ending. Every transform is evaluated from elapsed time, including
// the catches and slip of the last leaf. Going backwards cannot credit a reward.
const drawTransfer = (()=>{
 const silver=['#515e64','#c1d3d1','#33474b','#172327','#b1c3bf','#475559'];
 const polish=['#12252a','#566769','#17272c','#101c20','#253339','#132124'];
 const metal=(x,y,a,b,f=false)=>grad(x,y,a,b,...(f?silver:polish));
 const tone=['','#cbd8d6','#5efd51','#c1d6df','#38e997','#88bfff'];
 function machining(r,phase){
  const sheen=ctx.createConicGradient(phase,0,0);
  for(const [p,c] of [[0,'#111e22'],[.044,'#273336'],[.148,'#95a6a8'],[.159,'#cbddda'],[.18,'#7a9092'],[.247,'#1b282c'],[.43,'#36454b'],[.52,'#839598'],[.568,'#d1d8d7'],[.63,'#55656a'],[.72,'#1b2529'],[.902,'#6d7d84'],[.956,'#344245'],[1,'#111e22']])sheen.addColorStop(p,c);
  ellipse(0,0,r,r,sheen,1,1,0,TAU,0,true)
 }
 function lock(t,volume){
  const closed=ss(t,1.46,1.656),bump=bell(t,1.601,1.763)**2;
  ctx.save();ctx.translate(0,64);ctx.scale(1,.979);
  halo(4,6,77,74,'#000102',.95);
  ellipse(0,0,57,57,'#00080b',1,1,0,TAU,0,true);
  ellipse(0,0,56,56,metal(-29,-54,55,52,true),1.1);
  ellipse(0,0,53,53,'#213338',2.5);
  ellipse(0,0,49.5,49.5,'#070d0e',6);
  ctx.save();
  const rotation=PI*(.015+volume*.357+closed*.168+bump*.012);
  ctx.rotate(rotation);
  for(let n=0;n<48;n++){
   const lit=(n/48)<volume;
   line(0,-52,0,n%4?-49:-47,lit?'#7bffb8':'#668188',n%4?1.17:1.91,lit?.93:.65);
   ctx.rotate(TAU/48)
  }
  ctx.restore();
  machining(45,-.29-rotation*.32);
  ellipse(0,0,41.8,41.8,'#060f13',1,1,0,TAU,0,true);
  ellipse(0,0,40,40,grad(-18,-32,21,36,'#2d3a3c','#152024','#081416'),1,1,0,TAU,0,true);
  for(let i=0;i<3;i++){
   ctx.save();ctx.rotate(rotation+TAU*i/3);
   rect(-7,-38,14,24,5,'#0a1116','#080d10',1.6);
   rect(-5.2,-37,10.4,18,3,metal(-5,-36,5,-35,true));
   rect(-4.2,-37,8.4,16,2.5,grad(-4,-37,5,-26,'#68757a','#202d30','#4d5c5c'));
   ctx.restore()
  }
  machining(24,.27+rotation*.31);
  ellipse(0,0,22.7,22.7,'#081215',1,1,0,TAU,0,true);
  ellipse(0,0,21,21,grad(0,-19,0,23,'#364044','#090f11','#1b282b'),1,1,0,TAU,0,true);
  halo(0,0,29,29,'#37ff70',closed*.17+bump*.2);
  emblem(0,0,31,closed>.5?'#73ff7a':'#d2e6e0');
  ctx.restore()
 }
 function safe(t,volume){
  // Chamfered door, recessed studs, two lock pins and a metal combination wheel.
  const drive=ss(t,1.47,1.636),kick=bell(t,1.588,1.721)**2;
  rect(-102,-8,204,153,24,metal(-82,0,91,146),metal(-104,0,82,141,true),1.1);
  rect(-98,-5,196,145,21,'#081115','#101a1c');
  rect(-94,-2,188,138,18,grad(-86,-20,24,149,'#344547','#172326','#101b1e','#253237'),'#445255',.86);
  for(let i=0;i<46;i++)line(-75,i*2.6+4,75,4+i*2.6,'#acbfbd',.62,.013+seed(i)*.035);
  for(const x of [-79,79])for(const y of [13,119]){
   ellipse(x,y,3.4,3.4,'#000406',1,1,0,TAU,0,true);
   ellipse(x,y,2.41,2.41,metal(x-2,y-2,x+2,y+2,true),1,1,0,TAU,0,true);
   line(x-1.3,y-1.1,x+1.3,y+1.1,'#1d3032',1.18)
  }
  for(const y of [25,82]){
   rect(-101,y,17,33,4,'#060b0c','#394346',1);
   rect(-100,y+1,15,30,4,metal(-100,y,-85,y,true));
   line(-100,y+16,-85,y+16,'#061119',1)
  }
  for(const y of [32,82]){
   rect(71,y,26,19,3,'#060b0e','#4f5f5e',.69);
   rect(73+8*drive+kick,y+1.7,14,15.4,2,metal(82,y,82,y+16,true));
   line(75,y+5,75,y+14,'#5aff90',2.3,drive)
  }
  lock(t,volume)
 }
 function purse(t,volume){
  const clipped=ss(t,1.559,1.767),click=bell(t,1.706,1.81)**2;
  // Layered wallet with a satin graphite flap and an articulated clasp.
  rect(-101,-9,202,151,25,grad(-98,-17,83,114,'#5b776a','#253936','#0a1114','#0a1717'),metal(-99,0,81,111,true),1);
  rect(-100,-6,200,144,23,grad(-55,-9,65,147,'#39544a','#162d2b','#071616','#0e201d','#184033'),'#37504c',1.3);
  ctx.save();ctx.beginPath();ctx.roundRect(-98,-5,196,141,23);ctx.clip();
  for(let j=0;j<29;j++)ellipse(-13,117,12+7*j,12+7*j,'#8cf8c1',.85,.082);
  ctx.restore();
  ctx.save();
  ctx.setLineDash([3,5]);rect(-92,2,184,128,17,null,'#9ec5b63b',1.26);ctx.restore();
  ctx.save();ctx.translate(-21,64);
  emblem(.55,2.6,90,'#071418');
  emblem(-.5,-.3,90,grad(-41,-43,43,45,'#a2c5bb','#dceae5','#2c7667','#a8d9c0'));
  ctx.restore();
  ctx.save();ctx.translate(11*(1-clipped)-1.3*click,0);
  rect(33,42,69,54,[26,9,9,26],metal(43,36,78,115),metal(54,38,92,98,true),1.4);
  rect(35,44,65,50,[24,8,8,24],grad(33,57,105,74,'#354441','#1b2b29','#0b191a'));
  ctx.translate(60,69);
  machining(16,-.96);
  ellipse(0,0,13,13,'#091718',1,1,0,TAU,0,true);
  ellipse(0,0,9,9,grad(0,-10,2,11,'#475258','#132121','#243130'),1,1,0,TAU,0,true);
  ellipse(0,0,10.7,10.7,'#68ff9c',1.9,.9,-PI/2,-PI/2+volume*TAU);
  halo(0,0,33,33,'#40fe99',.4*click);
  ctx.restore()
 }
 function module(t,x,y,d,money,volume,gain){
  ctx.save();ctx.translate(x,y);
  const pulse=bell(t,money?1.63:1.53,money?1.84:1.74)**2;
  const shut=ss(t,money?1.49:1.426,money?1.76:1.644);
  halo(0,123,142,64,'#26ff95',.092*gain);
  halo(0,154,130,16,'#000000',1);
  rect(-102,-30+19*shut,204,57,21,metal(-74,-40,82,4),metal(-64,-20,67,-12,true),1.24);
  rect(-90,-25+15*shut,180,29,12,'#000809');
  const radiance=.13+volume*.19+d*.24+pulse*.26;
  halo(0,-7,112,49,'#62ffb1',radiance);
  glowLine(-78,-18+9*shut,78,-18+9*shut,'#81ffc0',1.8,.18+.5*volume);
  ctx.restore();
 }
 function front(t,x,y,money,volume,pulse){
  ctx.save();ctx.translate(x,y);
  money?purse(t,volume):safe(t,volume);
  const wave=ss(t,money?1.595:1.485,money?1.989:1.868);
  const edge=bell(wave,0,1);
  glowLine(-78,-8,78,-8,'#b4ffda',1.1,.2*volume+.52*pulse);
  halo(0,-8,95,9,'#79ffc4',.1+.48*pulse);
  if(edge>.002){
   for(const side of [-1,1]){
    const r=wave*96*side;
    halo(r,-8,29,3,'#ebfffb',edge);
    star(r,-8,5,'#ddfff8',.85*edge,.52)
   }
  }
  ctx.restore()
 }
 // A miniature of the same ticket stock. Local basis vectors are projected
 // for each leaf independently; the change in angle illuminates the cut edge.
 function leaf(id,x,y,w,roll,yaw,age,copies){
  const src=ticketImage(id),h=w*600/432,ca=C(yaw),sa=S(yaw);
  ctx.save();ctx.translate(x,y);ctx.rotate(roll);
  ctx.transform(ca,sa*.056,sa*.06,1-.08*age,0,0);
  const thickness=1.7*Math.abs(sa)+Math.min(7,copies-1)*1.37;
  if(thickness>.1)rect(-w*.5-thickness,-h*.5-1,w+thickness,h+1,.106*w,metal(-w/2,-h/2,-w/2,h/2,true));
  rect(-w*.50,-h*.5,w,h,w*.098,'#080e0f');
  ctx.drawImage(src,-w*.5,-h*.5,w,h);
  if(age>0&&age<.94){
   const a=w*(1.86*age-1);
   rect(-w*.5,-h*.5,w,h,.102*w,grad(a-29,0,a+32,21,'#defeff00','#e7ffff48','#e6ffff00'));
  }
  ctx.restore()
 }
 // While the pools are stationary, print one unopened group with the
 // ground. Peel from its front in small batches, always ahead of takeoff.
 // Never reorder overlapping columns. In a four-column fan the first
 // two are at opposite edges, so either can be printed underneath.
 const firstCard=.278,spread=.708;
 function waitingStack(t,inventory,total){
  if(total<8||total>36||t>=firstCard+spread)return null;
  const launched=Math.max(0,Math.ceil((t-firstCard)*(total-1)/spread));
  let offset=0,stack=null;
  for(let i=inventory.length-1;i>=0;i--){
   const end=offset+inventory[i][1];
   if(launched<end){
    const from=offset+6*Math.max(0,Math.ceil((launched-offset)/6));
    if(end-from>=4&&(!stack||end-from>stack.end-stack.from))stack={from,end};
    if(inventory.length!==4||i!==3)break;
   }
   offset=end;
  }
  return stack;
 }
 function stream(t,inventory,total,x,y,stack,printing=false){
  const n=inventory.length;
  if(!n||!total)return [0,0];
  let offset=0,signal=0,accepted=0;
  const scale=Math.max(1,Math.ceil(total/36));
  const columns=inventory.map(([key,c],i)=>{
   const count=Math.ceil(c/scale),id=+key;
   const lane=n===3?[1,0,2][i]:n===2?i:n===4?[1,2,0,3][i]:n===5?[2,1,3,0,4][i]:0;
   const s=n===1?0:(lane/(n-1)-.5)*2;
   return {count,id,c,s,x:x+s*(n===5?112:n===4?92:81),y:251+Math.abs(s)*30,w:[0,145,116,102,83,70][n]}
  });
  const K=columns.reduce((acc,a)=>acc+a.count,0);
  // Traverse from the highest-value face back through the supporting passes.
  const airborne=[];
  for(let i=columns.length-1;i>=0;i--){
   const a=columns[i];
   for(let j=a.count-1;j>=0;j--){
    const k=offset+j;
    const parked=!!stack&&k>=stack.from&&k<stack.end;
    if(parked!==printing)continue;
    const at=firstCard+(K===1?.24:k/(K-1)*spread);
    const z=step(t,at,at+.58),lead=seed(19+k),u=z*z;
    const weight=j===a.count-1?a.c-j*scale:scale;
    accepted+=weight*ss(z,.66,.98);
    signal=Math.max(signal,bell(z,.611,1)**2);
    if(z>=1)continue;
    const p=ss(z,.013,.787),f=a.count<=1?0:j/(a.count-1);
    const radius=a.s*.91+.94*(lead-.5);
    const drift=bell(z,.009,.802);
    const raw=mix(a.x+f*a.s*5,x,p)+drift*radius*38;
    const py=mix(a.y-Math.min(a.count-1,15)*f*3.36,y+83,u)-drift*(34+lead*57);
    const w=mix(a.w,91,p)+drift*17;
    const spin=(1-p)*.091*a.s+radius*.29*drift;
    // Foreshortened outside edges ride inside a soft safe area on narrow phones.
    const margin=w*(.505+.72*Math.abs(S(spin)))+12;
    const px=margin+9*Math.log1p(Math.exp((raw-margin)/9));
    const yaw=.139*a.s+(.72+.22*lead)*drift*(a.s<0?-1:1);
    if(z>0)airborne.push([a.id,px,py,w,spin,yaw,z,weight]);
    else leaf(a.id,px,py,w,spin,yaw,z,weight)
   }
   offset+=a.count
  }
  airborne.sort((a,b)=>b[6]-a[6]);
  for(const item of airborne)leaf(...item);
  return [accepted/total,signal]
 }
 function current(t,x,y,amount,parkRight=false,printing=false){
  let signal=0,accepted=0;
  const n=5+Math.min(13,Math.floor(Math.log10(1+Number(amount))**1.32));
  for(let i=0;i<n;i++){
   // The right-hand coins have clear ground underneath until launch.
   // The central coin always stays live, in front of both sides.
   const parked=parkRight&&i%2===1&&i<n-1;
   if(parked!==printing)continue;
   const lead=seed(i+72),a=i/(n-1);
   const z=step(t,.488+.54*a,1.074+.54*a);
   const side=i%2?1:-1;
   signal=Math.max(signal,bell(z,.65,1)**2);
   accepted+=ss(z,.72,.982);
   if(z>=1)continue;
   const travel=bell(z,0,.91),j=i===n-1,rot=j?.21:lead*2.1;
   const px=x+(1-z)*(j?0:side*(27+23*lead))+side*travel*(31+14*lead);
   const py=mix(257+(j?0:55*(lead-.5)),y+67,z*z)-travel*(49+lead*35);
   const w=mix(j?136:52+23*lead,53+6*lead,ss(z,.024,.87));
   ctx.save();ctx.translate(px,py);ctx.rotate(j?.52*z:side*(.82*lead+z*.89));
   drawA9Coin(0,0,w,rot+z*(j?PI*1.99:PI*(1.27+1.06*lead))*side,ss(z,0,.92));ctx.restore()
  }
  return [accepted/n,signal]
 }
 return function drawTransfer(t,inventory,amount,backing){
  ctx.save();
  ctx.setTransform(ctx.canvas.width/540,0,0,ctx.canvas.height/960,0,0);
  ctx.globalAlpha=1;ctx.globalCompositeOperation='source-over';
  const ranks=inventory.filter(([id,n])=>n>0),total=ranks.reduce((s,[,n])=>s+Number(n),0);
  const rise=ease(t,0,.256),lift=ss(t,1.578,1.999);
  const settle=bell(t,1.851,2.097)**2;
  const Y=488+105*(1-rise)-154*lift-5*settle;
  const xL=151,xR=389,yL=Y+bell(t,1.457,1.68)**2*5,yR=Y+bell(t,1.57,1.776)**2*4.7;
  const volume=ss(t,1.213,1.74);
  // An opaque, native-size print is valid only while the ground is still.
  // Before the first leaf reaches the slot, the doors are motionless too.
  const settled=t>=2.097;
  const fixed=t>=.256&&t<=1.578;
  const doors=fixed&&t<=.58,coins=fixed&&t<=.515;
  const stack=fixed?waitingStack(t,ranks,total):null;
  function bodies(){
   module(t,xL,yL,0,false,ss(t,.64,1.55),volume);
   module(t,xR,yR,0,true,ss(t,.84,1.6),volume);
  }
  function doorsAndLocks(vc,sc,vm,sm){
   front(t,xL,yL,false,vc,sc);
   front(t,xR,yR,true,vm,sm);
  }
  function hardware(cached){
   if(!cached||!doors)bodies();
   const [vc,sc]=stream(t,ranks,total,xL,yL,cached&&stack);
   const [vm,sm]=current(t,xR,yR,amount,cached&&coins);
   if(!cached||!doors)doorsAndLocks(vc,sc,vm,sm);
  }
  function ground(){
    ctx.fillStyle='#03090c';ctx.fillRect(0,0,540,960);
    halo(270,Y-61,433,350,'#115d4a',.32);
    halo(270,Y+129,333,147,'#89ffdc',.071);
  }
  function print(){
    ground();
    if(settled){hardware(false);return}
    if(doors){bodies();doorsAndLocks(0,0,0,0)}
    if(stack)stream(t,ranks,total,xL,yL,stack,true);
    if(coins)current(t,xR,yR,amount,true,true);
  }
  const key=settled?'settled':(coins?'coins':doors?'doors':'ground')+(stack?.from??'');
  const cached=!!((fixed||settled)&&backing?.(key,print));
  if(!cached)ground();
  ctx.save();ctx.globalAlpha=rise;
  if(!settled||!cached)hardware(cached);
  for(const side of [-1,1]){
   const isCard=side<0,ctr=isCard?xL:xR,caption=isCard?tr('冲关卡 · 金库','Cards · Vault'):tr('A9 · 钱包','A9 · Wallet');
   const val='+'+format(isCard?total:Number(amount));
   const visible=ss(t,isCard?1.49:1.606,isCard?1.76:1.87);
   lettering(caption,ctr,Y+195,22.5,475,'#a6b9b8',-.3);
   if(visible>.001){
    ctx.save();ctx.globalAlpha=visible;
    const size=val.length>9?33:val.length>8?36:val.length>7?40:43;
    const txt=isCard?val+tr(' 张',''):val;
    ctx.font='620 '+size+'px Rubik,"PingFang SC",sans-serif';
    ctx.letterSpacing='-1.3px';
    const z=Math.min(1,220/ctx.measureText(txt).width);
    lettering(txt,ctr,Y+246+(1-visible)*12,size*z,620,isCard?'#f6fbfa':'#75ff99',-1.3);
    ctx.restore()
   }
  }
  const title=ss(t,1.589,1.946);
  if(title>.001){
   ctx.save();ctx.globalAlpha=title;
   lettering(tr('本次收获','Rewards'),270,201+(1-title)*14,40,590,'#f6fcfb',-.88);
   ctx.restore()
  }
  ctx.restore();
  ctx.restore()
 }
})();

// locker
// All geometry is a function of time. No state, timers, requests or award mutations.
const drawLocker9=(()=>{
 const clamp=x=>Math.max(0,Math.min(1,x)),step=(x,a,b)=>clamp((x-a)/(b-a));
 const smooth=x=>x*x*(3-2*x),pi=Math.PI;
 const symbol=typeof logo!=='undefined'?logo:new Path2D('M157 31C-20 111 67 247 167 218C253 190 171 251 149 281Q129 359 205 326C391 135 315 -16 157 31ZM184 85C282 56 241 154 165 171C94 194 94 116 184 85ZM95 281a15 15 0 1 1 30 1a15 15 0 1 1 -30 -1');
 return function drawLocker9(g,image,tier,count,t){
 const n=Math.max(1,Math.min(10,count|0)),r=g.canvas.width/540;
 const hue=['#ffc0a2','#90e3ff','#ffdc88','#79ffd1'][tier]||'#79ffd1';
 t=Math.min(1.65,Math.max(0,t||0));
 const close=smooth(step(t,1.035,1.425)),latch=smooth(step(t,1.404,1.597));
 const push=Math.sin(step(t,1.382,1.5)*pi)**2;
 const lamp=Math.sin(step(t,1.45,1.648)*pi)**2;
 const seal=1-close,lip=74+211*seal-push*2.05;
 g.save();g.setTransform(r,0,0,r,0,0);g.clearRect(0,0,540,432);
 g.translate(270,32+87*close+push*1.6);
 g.scale(1+.055*close,1+.055*close);
 function grad(x,y,a,b,...stops){
  const G=g.createLinearGradient(x,y,a,b);
  stops.forEach((c,i)=>G.addColorStop(i/(stops.length-1),c));
  return G
 }
 function fill(ink,edge,weight=1){
  if(ink){g.fillStyle=ink;g.fill()}
  if(edge){g.strokeStyle=edge;g.lineWidth=weight;g.stroke()}
 }
 function rect(x,y,w,h,rad,ink,edge,weight){
  g.beginPath();g.roundRect(x,y,w,h,rad);fill(ink,edge,weight)
 }
 function disc(x,y,r,ink,edge,weight){
  g.beginPath();g.arc(x,y,r,0,pi*2);fill(ink,edge,weight)
 }
 function pad(w,h,y,depth,r,f,e){
  const z=depth+y;
  g.beginPath();g.moveTo(-w+r,y);g.lineTo(w-r,y);
  g.quadraticCurveTo(w,y,w+(h-w)*.17,y+depth*.17);
  g.lineTo(h-(h-w)*.17,z-depth*.17);g.quadraticCurveTo(h,z,h-r,z);
  g.lineTo(-h+r,z);g.quadraticCurveTo(-h,z,-h+(h-w)*.17,z-depth*.17);
  g.lineTo(-w-(h-w)*.17,y+depth*.17);g.quadraticCurveTo(-w,y,-w+r,y);
  g.closePath();fill(f,e)
 }
 function glow(x,y,rx,ry,c,opacity){
  g.save();g.translate(x,y);g.scale(rx,ry);g.globalAlpha*=opacity;
  const v=g.createRadialGradient(0,0,0,0,0,1);v.addColorStop(0,c);v.addColorStop(1,c+'00');
  g.fillStyle=v;g.fillRect(-1,-1,2,2);g.restore()
 }
 function mark(x,y,w,h,ink){
  g.save();g.translate(x-w*.5,y-h*.5);g.scale(w/360,h/360);g.fillStyle=ink;g.fill(symbol,'evenodd');g.restore()
 }
 const polish=(w)=>grad(-w,0,w,0,'#334447','#d7e9ea','#6b848a','#233036','#839193','#374748','#47585c','#cadbda','#748589');
 const deep=grad(-174,0,176,128,'#38484d','#1e2d32','#112027','#162228','#101a20','#203034');
 const buffer=195+seal*23,outer=215,doorX=buffer-7;
 glow(0,189,250,53,'#000000',.9);
 glow(0,lip+79,252,31,'#000000',.91);
 glow(0,lip+80,180,34,hue,.08+.16*lamp);
 // Fixed housing with cut-back sidewalls and a brushed top.
 pad(185,217,5,80,34,grad(-101,8,58,100,'#697a7d','#34464a','#26363a','#0e161b'),polish(190));
 rect(-outer,53,outer*2,132,29,'#080e10',polish(205),2);
 rect(-outer,48,outer*2,133,28,deep,polish(210),1.4);
 rect(-210,52,420,124,25,grad(0,54,0,175,'#35494c','#10191d','#19292e','#10181b'),'#0b1618',2);
 rect(-201,64,402,103,21,'#050a0b','#657679',1.4);
 rect(-197,68,394,95,17,'#000505','#061315',2.7);
 for(let j=0;j<16;j++)rect(-163-j,12+j*2.05,326+j*2,.6,0,'#d0e7ec0b');
 mark(0,26,70,37,'#667678');mark(0,24.5,70,37,'#0a1318');
 for(const side of [-1,1]){
  for(let k=0;k<6;k++){
   const x=side*(118+6*k);
   g.save();g.translate(x,21);g.transform(1,0,side*.24,1,0,0);
   rect(-1.4,0,2.8,13,1,'#111e22','#617170',.55);g.restore()
  }
 }
 // Receding tray. The lip and rails move together; the fixed throat masks contents.
 if(seal>.025){
  g.save();g.beginPath();g.rect(-251,close>0?66:-32,502,Math.max(0,lip+(close>0?1:99)));g.clip();
  const rear=lip-190;
  pad(178,buffer-7,rear+4,193,15,'#10191d',polish(185));
  pad(171,buffer-16,rear+12,192,12,grad(0,rear+10,0,lip+10,'#020609','#071012','#122225','#091114'),'#354348');
  for(const side of [-1,1]){
   g.save();g.scale(side,1);g.translate(172,rear);g.transform(1,0,(buffer-183)/190,1,0,0);
   rect(-1,3,12,188,5,grad(-1,0,11,0,'#213237','#98a9a9','#405051','#172427','#121c20','#a7bcbb'));
   rect(3,9,2,181,1,'#122125');
   rect(3,11,1.7,177,1,hue+'8e');g.restore()
  }
  glow(0,rear+103,217,138,hue,.064);
  const rows=n<=4?1:2, cols=Math.ceil(n/rows);
  for(let row=0;row<rows;row++){
   const size=Math.min(cols,n-row*cols),front=rows===1?.56:row;
   const y=rear+49+front*88,cw=(325+front*47)/size;
   const w=Math.min(cw*.91,rows===1?184:121);
   for(let col=0;col<size;col++){
    const x=(col+.5-size/2)*cw,j=row*cols+col;
    const delay=.019+(n===1?0:j/(n-1)*.385),phase=step(t,delay,.452+delay);
    const catchUp=step(t,delay+.451,delay+.57),bounce=Math.sin(pi*catchUp)**2;
    const bounceX=(1-phase)**2;
    const swing=pi*phase,drop=1-Math.pow(1-phase,2.17);
    const F=y+w*.335+5;
    rect(x-w*.482,F-w*.48,w*.964,w*.56,Math.min(11,w*.145),'#050b0c','#273238',.95);
    rect(x-w*.405,F-w*.412,w*.81,w*.43,6,grad(x-w*.39,0,x+w*.33,0,'#102225','#233537','#101c1f'));
    rect(x-w*.14,F+2,w*.28,1.7,.8,phase>=1?hue:'#435458');
    if(phase<=0)continue;
    glow(x,F-4,w*.77,w*.18,'#000000',drop*.99);
    glow(x,F-3,w*.63,w*.18,hue,.24*drop+.42*bounce);
    g.save();g.translate(x+(65*(j%2?1:-1)-x*.23)*bounceX,y-151*(1-drop)-bounce*3);
    g.rotate((j%2?.28:-.28)*(1-drop)+.044*Math.sin(swing));
    g.globalAlpha*=smooth(step(phase,0,.43));
    const width=w*(1+.33*(1-phase)-.017*bounce);
    if(image&&image.width)g.drawImage(image,-width*.5,-width*.4167,width,width*.8334);
    g.restore()
   }
  }
  g.restore()
 }
 // Hood over the inner tracks only when the drawer is retreating.
 if(close>0&&close<1){
  g.save();g.globalAlpha=Math.min(1,close*4);
  rect(-190,65,380,Math.min(40,lip-65),5,grad(0,65,0,105,'#010303','#02070700'));g.restore()
 }
 // Black chrome with a combination wheel and two lateral bolts.
 g.save();g.translate(0,lip);
 const d=doorX;
 rect(-d,1,d*2,88,18,'#050c10',polish(d),1.1);
 rect(-d,0,d*2,83,17,grad(-d,-34,d,119,'#5b6e73','#18272c','#27363b','#101a20','#314448'),polish(d),1.4);
 rect(-d+5,4,d*2-10,76,14,deep,'#0a1215');
 glow(0,4,d*1.03,14,hue,.1+.15*close);
 for(let k=0;k<31;k++)rect(-d+18,10+k*2.05,2*d-36,.55,0,'#cddfd908');
 for(const side of [-1,1]){
  g.save();g.scale(side,1);
  rect(48,28,d-72,28,10,'#050b0e','#47575a',1);
  rect(52,32,d-81,20,6,'#0c171b');
  rect(54+12*latch,33,d-99,17,5,grad(0,33,0,50,'#5c6d72','#263438','#0c1417','#233034'));
  rect(59+12*latch,40,d-111,2,1,'#7d9091');
  if(latch>0){
   rect(59+12*latch,40,(d-111)*latch,2,1,'#7aff9a');
   glow(59+12*latch+(d-111)*latch,41,23,12,'#7aff9a',lamp*.4)
  }
  for(let k=0;k<3;k++)rect(d-42+k*4,36,1.6,11,1,latch>.31+k*.22?'#6dff91':'#425457');
  for(const y of [15,69]){
   disc(d-17,y,3.1,'#030709','#7d9092',.7);
   disc(d-17,y,2.1,'#455254');
   rect(d-18.6,y-.42,3.2,.85,.4,'#08161a')
  }
  g.restore()
 }
 g.translate(0,41);disc(0,1,42,'#061011',polish(34),1.2);disc(0,0,38,'#182428','#050c0f',2);
 g.save();g.rotate(latch*pi*.5);
 for(let k=0;k<36;k++){
  g.rotate(pi/18);rect(-.68,-37,1.36,k%3?2:4,.65,k%3?'#5e7076':'#e2eee9')
 }
 const silver=g.createConicGradient?.(-.45,0,0)||g.createLinearGradient(-34,0,34,0);
 ['#243235','#abbcb9','#3d5157','#e1edea','#1d2a32','#85a0a4','#33484a','#b8ceca','#243235'].forEach((c,i)=>silver.addColorStop(i/8,c));
 disc(0,0,31,silver);disc(0,0,28,'#061010');disc(0,0,25,grad(-17,-30,18,23,'#34494d','#152327','#071114'));
 g.restore();glow(0,0,49,46,'#28ff7d',latch*.135+lamp*.32);
 mark(0,0,39,39,latch>.61?'#5dff77':'#cfdfda');g.restore();
 g.restore()
 }
})();

const tierInk=['','#dce5ef','#83ff71','#e3edf2','#89ffda','#ccecff'];
function stackCount({id,n,x,label},y){
 const width=113;
 ctx.save();ctx.translate(x,y);
 rect(-width/2,-20,width,40,13,'#0d1b1f','#d2fff51f',1.2);
 lettering('T'+id,-width*.27,1,19,580,tierInk[id],-.3);
 line(-width*.055,-10,-width*.055,10,'#d1f0ec36');
 const size=n>=1000?16:n>=100?20:25;
 lettering(label,width*.21,1,size,625,'#f6fffc',-.65);
 ctx.restore()
}

// A reveal, replay or collection corresponds to exactly one verified
// serial. Multi-unit orders can still be stored together, without opening.
function receipt({items}) {
  if (!Array.isArray(items) || items.length!==1) return null;
  const [item]=items,index=skuIndex(item?.skuId);
  if (index<0 || !Array.isArray(item.cards)) return null;
  if(finiteSkus.includes(item.skuId)){
    if(!Number.isInteger(item.rewardId))return null;
    const id=item.rewardId-1,r=finiteReceipts[index][id];
    if(!r||item.a9Raw!==String(r[1])+'000000000'||(item.weightBps!=null&&item.weightBps!==r[0]))return null;
    const inventory=r.slice(2).map((v,k)=>[String(k+1),v]).filter(([,n])=>n).reverse();
    if(inventory.length!==item.cards.length||!inventory.every(([k,v])=>item.cards.some(c=>c.tier==='T'+k&&c.count===v)))return null;
    const code=[[0,1,2,2,2,3,4],[0,1,1,1,2,2,2,2,3,4,4,4],[0,1,2,3,4,5,5],[0,1,2,3,4,4,4,5]][index][id];
    return {index,code,prism:!!r[6],probability:r[0]/100,amount:r[1],base:Object.fromEntries(inventory.filter(([k])=>k!=='5')),inventory,quantity:1,finite:true};
  }
  const sealed=sealedSkus.includes(item.skuId);
  const split=[-1,4,5,4][index];
  let code,amount,prism=false;
  if(sealed || revised.includes(item.skuId)){
    // Map the one-based reward ID, never the amount. The pair straddles
    // the same original scene and only the second entry contains a T5.
    if(!Number.isInteger(item.rewardId) || item.rewardId<1)return null;
    const id=item.rewardId-1;
    code=id-Number(split>=0 && id>split);
    if(code>=catalog[index].r.length)return null;
    amount=sealed?sealedAmounts[index][id]:catalog[index].r[code][1];
    if(String(amount)+'000000000'!==item.a9Raw)return null;
    prism=(split>=0 && id===split+1) || (index===3 && code===5);
  } else {
    if(item.rewardId!=null)return null;
    code=catalog[index].r.findIndex(r=>String(r[1])+'000000000'===String(item.a9Raw));
    if(code<0)return null;
    amount=catalog[index].r[code][1];
    prism=item.skuId===skuIds[3] && code===5;
  }
  const [chance,,original]=catalog[index].r[code];
  const base={...original};
  if(sealed && index===0)base[1]??=1;
  if(sealed && index===2 && code===2)base[2]=1;
  const bonus=[0,.1,.5,2][index];
  const probability=code===split && (sealed || revised.includes(item.skuId))
    ? (prism?bonus:chance-bonus) : chance;
  if (item.weightBps!=null && item.weightBps!==Math.round(probability*100)) return null;
  const inventory=Object.entries(prism?{...base,5:1}:base).reverse();
  if (item.cards.length!==inventory.length || !inventory.every(([id,count])=>
      item.cards.some(card=>card?.tier==='T'+id && card.count===count))) return null;
  return {index,code,prism,probability,amount,base,inventory,quantity:1};
}

let useBaked=false;
function graphics(surface) {
  if (useBaked) return null;
  try {
    const gl=surface.getContext('webgl2',{alpha:true,antialias:true,premultipliedAlpha:true,failIfMajorPerformanceCaveat:true});
    if (!gl) return null;
    // Some browsers still expose CPU rasterizers despite the performance
    // caveat flag. Choose the baked mesh frames without retaining device data.
    const info=gl.getExtension('WEBGL_debug_renderer_info');
    if (info && /SwiftShader|llvmpipe|softpipe|Software Rasterizer/i.test(gl.getParameter(info.UNMASKED_RENDERER_WEBGL))) {
      useBaked=true;
      return null;
    }
    return gl;
  } catch {return null}
}

async function decodeCase(image) {
  if(decodedCases.has(image))return;
  await image.decode();
  if(!image.complete || !image.naturalWidth)throw Error('Incomplete case');
  decodedCases.add(image);
}

// A completed transfer can still be corrupt. Each caller must verify
// dimensions and actual drawn pixels before accepting the image.
async function waitForImage(image) {
  if(!image.complete)await new Promise((resolve,reject)=>{
    const finish=event=>{
      image.removeEventListener('load',finish);
      image.removeEventListener('error',finish);
      if(event.type==='load')resolve();else reject(Error('Artwork unavailable'));
    };
    image.addEventListener('load',finish);
    image.addEventListener('error',finish);
  });
}

// A 2880 × 2160 case sheet needs almost 24 MiB per decoded copy.
// Use the same drawing path for validation and playback. Decoding it via
// Image.decode() first can leave a second full raster in the browser.
async function decodeAtlas(image) {
  if(decodedCases.has(image))return;
  if(image.url){
    if(image.pending)return image.pending;
    const pending=(async()=>{
      image.bytes??=fetch(image.url,{mode:'same-origin'}).then(response=>{
        if(!response.ok)throw Error('Case unavailable');
        return response.blob();
      });
      const bytes=await image.bytes;
      if(image.pending!==pending)return;
      image.bytes=bytes;
      const bitmap=await createImageBitmap(bytes);
      if(image.pending!==pending){bitmap.close();return}
      try {
        await checkAtlas(bitmap,bitmap.width,bitmap.height);
        if(image.pending!==pending){bitmap.close();return}
        image.bitmap=bitmap;
        decodedCases.add(image);
      }catch(error){bitmap.close();throw error}
    })();
    image.pending=pending;
    try {await pending}
    catch(error){
      if(image.pending===pending){image.bytes=null;image.pending=null}
      throw error;
    }
    return;
  }
  await waitForImage(image);
  if(decodedCases.has(image))return;
  if(!image.complete || !image.naturalWidth)throw Error('Incomplete case');
  await checkAtlas(image,image.naturalWidth,image.naturalHeight);
  decodedCases.add(image);
}
async function checkAtlas(image,w,h) {
  if(w===h && w>=4 && w%4===0)return image.decode?.(); // legacy 4 × 4
  if(w!==2880 || h!==2160)throw Error('Unknown case dimensions');
  // Each approved pose has a solid centre, including the last frame.
  // Reject empty or partly readable sheets before replacing the still.
  const probe=ticketLayer(49,1,true);
  if(!probe)return image.decode?.();
  let pixels;
  try {
    for(let i=0;i<48;i++)probe.drawImage(image,i%8*360+180,Math.floor(i/8)*360+180,1,1,i,0,1,1);
    probe.drawImage(image,0,0,1,1,48,0,1,1);
    pixels=probe.getImageData(0,0,49,1).data;
  } catch {return image.decode?.()}
  finally {probe.canvas.width=1}
  if(pixels[48*4+3])throw Error('Missing transparent case border');
  for(let i=3;i<48*4;i+=4)if(!pixels[i])throw Error('Incomplete case pose');
}

async function prepareCase(signal) {
  const image=caseImage=new Image();
  const src=realmFallback?'../chests/realm-'+tier+'.webp':'../chests/cases.webp';
  // A live WebGL context can fail mid-frame, so keep its instant backup.
  let backup;
  const reserve=()=>{
    if (!signal.aborted && !backup) {
      image.src=imageFor(src);
      backup=decodeCase(image).catch(()=>{});
    }
    return backup;
  };
  if (studioGL && !caseFail && !studioGL.isContextLost()) {
    // A fully working 3D case can animate even if its backup never arrives.
    let timer;
    try {await Promise.race([reserve(),new Promise(resolve=>{timer=setTimeout(resolve,240)})])}
    finally {clearTimeout(timer)}
    return;
  }
  for(const id of atlas.keys())if(id!==tier){releaseCase(atlas[id]);delete atlas[id]}
  if(atlas[tier]?.complete && !decodedCases.has(atlas[tier]))delete atlas[tier];
  const sheet=loadAtlas(tier);
  const decoding=decodeAtlas(sheet);
  // Start the fetch now, but arm its fallback once the initiating task
  // returns. Synchronous AudioContext startup can occupy most of the
  // deadline while the browser cannot deliver the fetch or blob callbacks.
  if (sheet.url) await Promise.resolve();
  // Only promote an image after decoding. WebP dimensions can arrive
  // long before its pixels, even when the transfer ultimately fails.
  let timer;
  const still=new Promise(resolve=>{
    const fallback=async()=>{
      await reserve();
      if (signal.aborted || decodedCases.has(image)) resolve();
    };
    timer=setTimeout(()=>{
      // Keep the original network deadline. If all bytes are already
      // local, allow an in-flight decoder to finish without downloading a
      // second still. A stalled decoder still has a bounded fallback.
      if(!signal.aborted && sheet.bytes instanceof Blob)timer=setTimeout(fallback,180);
      else fallback();
    },300);
  });
  try { await Promise.race([decoding,still]) }
  catch { await reserve() }
  finally { clearTimeout(timer) }
}

// The transaction shell names the same two immutable sheets as live.css.
// The export tool and older hosts have only the original combined print.
async function preparePrint(signal,inventory) {
  const needed=inventory.map(([id])=>Number(id)).filter(id=>!ticketCache.has(id));
  if (!needed.length) return [];
  if(globalThis.customElements?.get('a9-crystal')) {
    // Product and receipt share the already-decoded image. The legacy
    // host/exporter and a missing renderer keep their native sheet path.
    try {
      const {fullPrint}=await import('./scenes.js');
      const images=await Promise.all(needed.map(fullPrint));
      const faces=new Map(needed.map((level,i)=>[level,images[i]]));
      return {faces};
    }catch {
      if(signal.aborted)throw Error('Card print cancelled');
    }
  }
  const {art,rare}=document.querySelector('script[data-art][data-rare]')?.dataset || {};
  const split=/^\.\/foil\/deal\.webp\?v=[a-f0-9]{16}$/.test(art) &&
    /^\.\/foil\/rare\.webp\?v=[a-f0-9]{16}$/.test(rare);
  async function read(path,bitmap=false) {
    if(bitmap){
      // The HTTP cache can share the immutable card bytes with the page.
      // Release the decoded sheet as soon as the ticket faces are printed.
      try{
        const response=await fetch(imageFor(path),{mode:'same-origin',signal});
        if(response.ok){
          const sheet=await createImageBitmap(await response.blob());
          if(!signal.aborted && sheet.width===1122 && sheet.height===1402){
            signal.addEventListener('abort',()=>sheet.close(),{once:true});
            return sheet;
          }
          sheet.close();
        }
      }catch{} // A browser may support WebP images but not bitmap decoding.
      if(signal.aborted)throw Error('Card print cancelled');
    }
    const image=new Image();
    image.src=imageFor(path);
    // ticketImage validates each printed face with a pixel readback.
    // Avoid retaining an extra decode alongside that canvas raster.
    await waitForImage(image);
    if (!image.complete || image.naturalWidth!==1122 || image.naturalHeight!==1402)
      throw Error('Card sheet unavailable');
    return image;
  }
  for (let attempt=0;attempt<2 && !signal.aborted;attempt++) {
    try {
      if (!attempt && split) {
        // WebKit can keep separate caches for fetch and CSS images even
        // at the same immutable URL. Keep the opening, receipt and page
        // in its image cache. Other engines can retire each bitmap early.
        const bitmap=!appleWebKit && canDecodeBitmap();
        const requests=[art,rare].map((path,i)=>
          needed.some(id=>Number(id>=4)===i)?read('../'+path.slice(2),bitmap):null);
        try{return await Promise.all(requests)}
        catch(error){
          // The other half may still be decoding when a split sheet fails.
          for(const request of requests)request?.then(sheet=>sheet.close?.(),()=>{});
          throw error;
        }
      }
      const full=await read('../foil/crystal.webp');
      return [full,full];
    } catch {} // Fall back to the verified full print, then the receipt.
  }
  throw Error('Card sheet unavailable');
}

async function prepareScene(mode,reduced,signal,inventory) {
  const queue=[];
  if (mode!=='collect') {
    // Keep the same capability-based screen size even on a static board.
    studioGL??=graphics(studioSurface);
    if (!reduced) queue.push(prepareCase(signal));
  }
  if (mode==='reveal' && !studioGL && !economySky) {
    economySky=true;canvas.width=540;
  }
  if (mode!=='store') queue.unshift(preparePrint(signal,inventory).then(prints=>{
    // Print in parallel with case decoding when the exact typeface is
    // already live. Otherwise keep the original last-moment font choice.
    if(!signal.aborted && document.fonts?.check('700 48px Rubik')){
      for(const [id] of inventory)ticketImage(Number(id),prints.faces?.get(Number(id))??prints[id>=4?1:0]);
    }
    return prints;
  }));
  // Rubik is font-display:swap. The fallback stack can draw a complete
  // receipt while the optional font is still in transit.
  document.fonts?.load('610 40px Rubik').catch(()=>{});
  return (await Promise.all(queue))[0];
}

function prewarm(mode,data,reduced,prints) {
  if (mode==='store') {
    const thumb=document.createElement('canvas');
    thumb.width=240;thumb.height=200;
    const previous=ctx;
    try {
      ctx=thumb.getContext('2d');
      ctx.translate(120,101);ctx.scale(.665,.665);ctx.translate(-270,-420);
      caseStage(0,.02,-openAt,0,1);
    } finally {ctx=previous}
    return thumb;
  }
  for (const [id] of data.inventory) ticketImage(Number(id),prints.faces?.get(Number(id))??prints[id>=4?1:0]);
  if (mode==='reveal') {
    mintAmount='+'+format(prize[1]);
    ctx.save();ctx.font='610 '+(prize[1]>=1000000?61:prize[1]>=100000?67:71)+'px Rubik';
    ctx.letterSpacing='-2px';mintWidth=ctx.measureText(mintAmount).width;ctx.restore();
    if(!reduced)prepareGlow();
    if(reduced){
      primeMint(true);
      preparePiles(coinBand(prize[1]));
    }else mint.prepare(prize[1]);
  }
}

let soundEnabled=true, active=null;
let idleTimer;
// Collection still uses the ticket faces and the detailed die.
function releaseReveal(){
  releaseTablePrints();
  releaseFoley();
  for(const sheet of [mintSheet,flightSheet,landedDie,coinTrail,coinPiles?.sheet]){
    if(sheet)sheet.width=sheet.height=1;
  }
  mintSheet=flightSheet=landedDie=coinTrail=coinPiles=undefined;
}
// Reuse prints on an immediate replay, then release the player's own surfaces.
function releasePrints() {
  if(active)return;
  releaseReveal();
  atlas.length=0;
  for(const sheet of [...ticketCache.values(),drawA9Coin.die]){
    if(sheet)sheet.width=sheet.height=1;
  }
  ticketCache.clear();
  mintLights.clear();
  drawA9Coin.die=mintInk=undefined;
}

// No network calls to a content service, no third-party codecs or tracking.
// Only an unmuted reveal needs the lazy MP3 module. The latch uses five transients.
function makeSound(onState) {
  let audio,gain,resuming,release;
  const buffers=new Map(),pendingCues=new Map(),sources=[];
  function pressure(level) {
    try {
      release?.();
      release=undefined;
      if (level && soundEnabled) {
        open();
        release=tension(audio,gain,level);
      }
    } catch {} // A blocked audio device never blocks a gesture.
  }
  const stop=()=>{
    pressure();
    for (const source of sources.splice(0)) {
      try {source.stop();source.disconnect()} catch {}
    }
  };
  function open() {
    if (!soundEnabled) return;
    try {
      if (!audio) {
        audio=new (window.AudioContext||window.webkitAudioContext)({latencyHint:'interactive'});
        audio.onstatechange=()=>onState(soundEnabled && audio.state==='running');
        gain=audio.createGain();
        gain.gain.value=.74;
        gain.connect(audio.destination);
      }
      if (audio.state==='suspended'||audio.state==='interrupted') {
        const pending=resuming=audio.resume().catch(()=>{});
        pending.then(()=>{if(resuming===pending)resuming=null});
      }
    } catch {}
  }

  function clear(){
    stop();buffers.clear();
    for(const start of pendingCues.values())start();
  }
  function load(mode,board,reduced) {
    if(mode==='collect' && !buffers.has('closing'))clear();
    open();
    if (!audio || !soundEnabled || mode==='store') return [];
    const events=mode==='collect'?[['closing',0]]:reduced?[]:[['t'+tier,0],['deal0',openAt+.206]];
    const synthetic=mode==='reveal'&&!reduced?['deal0',...board.slots.flatMap(s=>s.level===5?['touch5']:['touch'+s.level,'hand'+s.level]),...(extra?['twin4','pair4']:[])]:[];
    if (mode==='reveal' && !reduced) {
      for(const s of board.shots){
        const cue=s.twin?(s.manual?'pair4':'twin4'):(s.manual && s.level<5?'hand':'touch')+s.level;
        events.push([cue,s.at]);
        if(s.level===5)events.push(['prism',s.at+1.57,s.at+4.48,0,.64]);
      }
      if(Number.isFinite(board.finish))events.push(['c'+coinBand(prize[1]),board.finish+.76]);
    }
    // A fast seek or manual selection gets its chosen sound immediately,
    // even if the browser throttled our timers in the background.
    for(const [key] of events)pendingCues.get(key)?.();
    let delay=220;
    for(const key of synthetic){
      if(buffers.has(key))continue;
      // Only the neutral deal has a scheduled cue before a card is chosen.
      // Stagger the alternative gestures across the opening, never in a
      // single first-frame burst. A cut with scheduled shots is eager.
      const defer=!board.shots.length && key!=='deal0';
      buffers.set(key,new Promise(resolve=>{
        if(!defer){setTimeout(resolve,0);return}
        const start=()=>{clearTimeout(timer);pendingCues.delete(key);resolve()};
        const timer=setTimeout(start,delay+=24);
        pendingCues.set(key,start);
      })
        .then(()=>audio.state!=='closed' && buffers.has(key)?foley(key):null).catch(()=>null));
    }
    const files=mode==='collect'?['closing']:reduced?[]:['t'+tier,'c'+coinBand(prize[1]),...(prism?['prism']:[])];
    for(const key of files) {
      if (buffers.has(key)) continue;
      buffers.set(key,import('./audio.js').then(({default:clips})=>{
        if (audio.state==='closed') return;
        const raw=atob(clips[key]),bytes=new Uint8Array(raw.length);
        for (let i=0;i<bytes.length;i++) bytes[i]=raw.charCodeAt(i);
        return audio.decodeAudioData(bytes.buffer);
      }).catch(()=>null));
    }
    return events;
  }
  function play(mode,time,limit,events,valid,rate=1) {
    stop();
    if (!audio || !soundEnabled) return;
    const at=performance.now();
    if (audio.state!=='running') {
      // iOS may finish decoding before a tap has unlocked the output.
      // The context can also be interrupted again while in the background.
      // Join at the current frame only if this scene is still playing.
      if(!resuming)open();
      resuming?.then(()=>{
        if (valid() && audio.state==='running') {
          play(mode,time+(performance.now()-at)*rate/1000,limit,events,valid,rate);
        }
      }).catch(()=>{});
      return;
    }
    if (mode==='store') {
      for (const [delay,hz,peak] of [[.102,1240,.018],[.265,930,.02],[.415,132,.035],[.555,76,.07],[.616,1780,.016]]) {
        const wait=.98/1.55+delay-time;
        if (wait<0 || audio.state!=='running') continue;
        const source=audio.createOscillator(),fade=audio.createGain(),when=audio.currentTime+wait;
        source.frequency.setValueAtTime(hz,when);
        source.frequency.exponentialRampToValueAtTime(hz*.57,when+.084);
        fade.gain.setValueAtTime(.0001,when);
        fade.gain.exponentialRampToValueAtTime(peak,when+.004);
        fade.gain.exponentialRampToValueAtTime(.0001,when+.152);
        source.connect(fade);fade.connect(gain);
        source.start(when);source.stop(when+.155);
        sources.push(source);
      }
      return;
    }
    // A single audio epoch for the entire shot, even when buffers decode
    // in a different order. A late cue joins at its current sample.
    const epoch=audio.currentTime-time/rate;
    for (const [key,from,end=limit,trim=0,volume=1] of events) {
      if (end<=time || from>=limit) continue;
      buffers.get(key)?.then(buffer=>{
        if (!buffer || !valid() || !soundEnabled || audio.state!=='running') return;
        const clock=audio.currentTime,now=(clock-epoch)*rate;
        const priming=/^(touch|deal|twin|hand|pair)/.test(key)?0:.023;
        const skip=trim+Math.max(0,now-from),length=Math.min(buffer.duration-skip-priming,Math.min(limit,end)-Math.max(from,now));
        if (length<=.005) return;
        const source=audio.createBufferSource(),fade=audio.createGain();
        source.buffer=buffer;source.connect(fade);fade.connect(gain);
        if(source.playbackRate)source.playbackRate.value=rate;
        const when=Math.max(clock,epoch+from/rate),span=length/rate;
        fade.gain.setValueAtTime(0,when);
        fade.gain.linearRampToValueAtTime(volume,when+Math.min(span*.4,.006));
        fade.gain.setValueAtTime(volume,when+span-Math.min(span*.4,.014));
        fade.gain.linearRampToValueAtTime(0,when+span);
        // libmp3lame priming delay in our 48 kHz cue files.
        source.start(when,skip+priming);source.stop(when+span);
        sources.push(source);
      }).catch(()=>{});
    }
  }
  return {load,play,stop,pressure,prepared:()=>Promise.all(buffers.values()),playing:()=>audio?.state==='running',close(){
    clear();
    if (audio) audio.onstatechange=null;
    if (audio && audio.state!=='closed') audio.close().catch(()=>{});
  }};
}

function overlay(mode,data,options) {
  const host=document.createElement('div');
  host.dataset.a9Film=mode;
  const shadow=host.attachShadow({mode:'open'});
  const style=document.createElement('style');
  style.textContent=[
    ':host{display:block;color-scheme:dark}',
    '*{box-sizing:border-box} [hidden]{display:none!important}',
    'dialog{margin:auto;border:0;padding:0;max-width:none;max-height:none;width:100vw;height:100vh;height:100dvh;',
    'color:#fbfbfc;background:#03090c;user-select:none;-webkit-user-select:none;overscroll-behavior:none;',
    'font:450 15px/1.3 Rubik,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}',
    'dialog[open]{display:flex;align-items:center;justify-content:center;overflow:hidden}',
    'dialog::backdrop{background:#03090c}',
    'dialog::before{position:absolute;content:"";inset:0;pointer-events:none;opacity:var(--radiance,0);',
    'background:radial-gradient(ellipse at 50% 50%,#fff5d4bd,transparent 60%),',
    'repeating-conic-gradient(from -9deg,transparent,#dcfbff14 3deg,#fedaff15 6deg,transparent 10deg 20deg),',
    'conic-gradient(from 0deg,#3f3667,#ddabdd,#93dff9,#624e8a,#f6c698,#506a9f,#aaf7ff,#725d7d,#3f3667)}',
    'dialog[data-lit] canvas{--fade:transparent,#000 9%,#000 91%,transparent;',
    '-webkit-mask-image:linear-gradient(var(--fade));mask-image:linear-gradient(var(--fade))}',
    '@media(min-aspect-ratio:9/16){dialog[data-lit] canvas{-webkit-mask-image:linear-gradient(90deg,var(--fade));mask-image:linear-gradient(90deg,var(--fade))}}',
    '@media(max-aspect-ratio:9/16){dialog[data-lit] canvas{-webkit-mask-image:none;mask-image:none}}',
    'dialog[data-lit] small{color:white}',
    '@media(min-aspect-ratio:3/5){:host([data-a9-film=reveal]) dialog{background:radial-gradient(ellipse at center,#143a38,#03090c 69%)}',
    ':host([data-a9-film=reveal]) canvas{--fade:transparent,#000 5%,#000 95%,transparent;',
    '-webkit-mask-image:linear-gradient(90deg,var(--fade));mask-image:linear-gradient(90deg,var(--fade))}}',
    'canvas{position:relative;pointer-events:none;display:block;width:min(100%,56.25vh);width:min(100%,56.25dvh);height:auto;touch-action:none}',
    'button{font:inherit;border:1px solid #ffffff10;border-radius:99px;background:#161b1f;color:inherit;',
    'padding:0 15px;min-height:44px;min-width:44px;touch-action:manipulation;cursor:pointer;-webkit-tap-highlight-color:transparent}',
    'button:not([data-slot]):active{transform:scale(.97)} button:focus-visible{outline:2px solid #31f92e;outline-offset:3px}',
    'header,footer{position:absolute;width:min(100%,620px);display:flex;align-items:center;gap:8px;justify-content:center;padding:0 15px}',
    'header{top:max(env(safe-area-inset-top),12px);font-size:14px;font-weight:480}',
    'b{display:flex;align-items:center;font-size:19px;gap:6px;letter-spacing:-.4px}',
    '@supports(font:-apple-system-body){b{font-kerning:none}}',
    'img{height:28px;width:24px} small{color:#b3c0bf;font-size:13px;margin-right:auto}',
    'footer{bottom:max(env(safe-area-inset-bottom),2.3dvh);flex-wrap:wrap}',
    'button[data-cue]{font-weight:570;font-size:17px;color:#04090c;background:#31f92e;padding:0 27px;min-height:50px}',
    '[data-pause],[data-speed]{min-width:60px;padding-inline:12px;font-weight:540;font-size:14px;background:#101719;border-color:#ffffff22}',
    'footer:has([data-cue]:not([hidden])) [data-speed],footer:has([data-cue]:not([hidden])) [data-pause]{display:none}',

    '[data-stage]{z-index:1;position:absolute;pointer-events:none;aspect-ratio:9 / 16;width:min(100%,56.25dvh)}',
    'button[data-slot]{position:absolute;pointer-events:auto;background:transparent;border:0;border-radius:9%;padding:0;transform:translate(-50%,-50%);touch-action:none;-webkit-touch-callout:none}',
    '[data-slot]:disabled{pointer-events:none}',
    'header,footer{z-index:2}',
    '[data-all],[data-next]{height:clamp(46px,7.2dvh,60px);font-size:18px;font-weight:620;min-width:150px;color:#060d06;',
    'background:linear-gradient(110deg,#78ff37,#31fa2b 66%,#30f965);box-shadow:inset 0 1px 1px #f1ffe553,0 6px 23px #29f33f15}',
    '[data-all]:disabled{opacity:.48}',
    '[data-next]{color:white;background:#0c121bd9;border:1px solid #ffffff44;min-width:108px}',
    '[data-next][hidden]+[data-all]{width:min(85%,340px)}',
    '[data-hint]{width:100%;text-align:center;color:#c2c9d0;font-size:15px;letter-spacing:.4px;padding-bottom:.7vh}',
    'footer{bottom:max(env(safe-area-inset-bottom),3.8dvh)}',
    '[data-lit] header{filter:drop-shadow(0 1px 5px #17244ad9)}',
    '[data-lit] [data-hint]{color:#fff;text-shadow:0 1px 4px #0b1927}',
    '@media(max-height:610px){footer{bottom:max(env(safe-area-inset-bottom),8px)}[data-hint]{padding:0;font-size:13px}}',
    '@media(max-height:420px){[data-hint]{display:none}footer{gap:3px}}',
    '[data-sound]{padding:0;display:grid;place-items:center}',
    'output{position:absolute;top:47%;color:#d2dcd9;font-size:15px}',
    'output:not(.off)::before{content:"";display:block;margin:0 auto 15px;width:28px;height:28px;',
    'border:2px solid #b4efdb33;border-top-color:#75ff77;border-radius:50%}',
    '@media(prefers-reduced-motion:no-preference){output:not(.off)::before{animation:turn .85s linear infinite}}',
    '@keyframes turn{to{transform:rotate(1turn)}}',
    'output.off{width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}',
    '@media(max-height:520px){header{top:4px}footer{bottom:6px}button[data-cue]{min-height:42px}}',
    '@media(max-width:370px){header,footer{gap:5px;padding:0 10px}button{padding:0 10px}button[data-cue]{font-size:15px;padding:0 17px}}',
  ].join('');
  const dialog=document.createElement('dialog');
  dialog.lang=english?'en':'zh-CN';
  dialog.setAttribute('aria-label',tr('秘境','Realms'));
  dialog.innerHTML='<header><b><img alt="">A9</b><small></small><button type="button" data-sound><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9z"/><path data-on d="M16 8q4 4 0 8m3-11q7 7 0 14"/><path data-off d="M16 9l6 6m-6 0l6-6"/></svg></button></header><div data-stage hidden></div><output role="status"></output><footer><button type="button" data-pause hidden></button><button type="button" data-speed hidden>1.0×</button><span data-hint hidden></span><button type="button" data-next hidden></button><button type="button" data-all hidden></button><button type="button" data-cue hidden></button></footer>';
  const get=s=>dialog.querySelector(s);
  const cue=get('[data-cue]'),all=get('[data-all]'),next=get('[data-next]'),stage=get('[data-stage]'),hint=get('[data-hint]'),sound=get('[data-sound]'),status=get('output');
  const pause=get('[data-pause]'),speed=get('[data-speed]');
  next.textContent=tr('继续','Continue');
  pause.textContent=tr('暂停','Pause');
  speed.title=tr('播放速度','Playback speed');
  get('img').src=imageFor('../mark.svg');
  function heading(state) {
    const badges=[];
    if (options.demo) badges.push(tr('演示','Demo'));
    if(state==='reveal' && options.replay) badges.push(tr('回放','Replay'));
    else if(state==='store'||state==='collect') badges.push(tr(data.quantity+' 个',data.quantity+(data.quantity===1?' realm':' realms')));
    pause.hidden=speed.hidden=true;
    get('small').textContent=badges.join(' · ');
  }
  function audioUI(enabled) {
    sound.setAttribute('aria-label',enabled?tr('静音','Mute'):tr('打开声音','Enable sound'));
    sound.setAttribute('aria-pressed',String(enabled));
    get('[data-on]').style.display=enabled?'':'none';
    get('[data-off]').style.display=enabled?'none':'';
  }
  heading(mode);
  audioUI(soundEnabled);
  status.textContent=tr('准备中…','Preparing…');
  canvas.hidden=true;
  canvas.setAttribute('aria-hidden','true');
  dialog.prepend(canvas);
  shadow.append(style,dialog);
  document.body.append(host);
  return {host,dialog,cue,stage,hint,all,next,sound,status,heading,audioUI,pause,speed};
}

function storageFrame(thumb,quantity,elapsed) {
  const split=.98/1.55;
  const t=elapsed<split?elapsed*1.55:.98+Math.max(0,elapsed-split-.064);
  const finished=t>=1.57;
  const view=lockerLayer;
  drawLocker9(view,thumb,tier,quantity,t);
  ctx.setTransform(canvas.width/540,0,0,canvas.height/960,0,0);
  ctx.fillStyle='#03090c';ctx.fillRect(0,0,540,960);
  halo(270,454,366,300,pool[tier],.242);
  ctx.drawImage(view.canvas,0,220,540,432);
  lettering(boxName()+'   ×   '+quantity,270,171,24,490,'#b5c6c5',-.38);
  lettering(finished?tr('已存入金库','Stored in Vault'):tr('正在存入金库','Storing in Vault'),
    270,686,38,605,'#fbfbfc',-.78);
  lettering(tr('在「我的秘境」中随时开启','Open anytime in My realms'),270,741,20,450,'#b5c6c5',-.28);
}
let lockerLayer;

function present(initial,options) {
  const reduced=window.matchMedia('(prefers-reduced-motion:reduce)');
  if (options.signal?.aborted) return 'abort';
  if ((reduced.matches && initial!=='reveal') || !ctx?.roundRect || !ctx.createConicGradient || !document.body ||
      !window.HTMLDialogElement?.prototype.showModal) return 'fallback';
  const data=initial==='store'?{index:skuIndex(options.skuId),quantity:options.quantity}:receipt(options);
  if (!data || data.index<0 || !Number.isInteger(data.quantity) || data.quantity<1 || (initial==='store' && data.quantity>10)) return 'fallback';

  active?.('abort');
  clearTimeout(idleTimer);
  const artSku=initial==='store'?options.skuId:options.items?.[0]?.skuId;
  newPulse=artSku===sealedSkus[0];
  realmFallback=artSku===skuIds[0] || revised.includes(artSku) || sealedSkus.includes(artSku);
  if (english!==(options.lang==='en')) {
    ticketCache.clear();
    english=options.lang==='en';
  }
  if (initial==='store') {
    // Storage needs only an unopened shell. No row or reward exists here.
    tier=data.index;pack=catalog[tier];openAt=cues['t'+tier].sec;
    lockerLayer=ticketLayer(1080,864);
  } else if (initial==='reveal') configure(data);
  economySky=navigator.deviceMemory<=2 || navigator.hardwareConcurrency<=2;
  canvas.width=economySky?486:devicePixelRatio>=2?810:630;
  canvas.height=canvas.width*16/9;

  return new Promise(resolve=>{
    let mode=initial, frame=0, timeout=0, generation=0;
    let position=0,offset=0,from=0,ready=false,atEnd=false,thumb,touch,scene;
    let previous=0,slow=0,events=[],edge=0,lastUI=-1,nextPaint=0;
    const staticMode=reduced.matches;
    // One optional, per-playback opaque surface. Populate at device
    // resolution, invalidate on a resize, and discard on every exit.
    let buffer,painted;
    function discard(){
      if(!buffer)return;
      const sheet=buffer.canvas;
      buffer=null;
      sheet.width=sheet.height=1;
    }
    function reuse(key,paint){
      if(!buffer)return false;
      const sheet=buffer.canvas;
      try{
        if(buffer.isContextLost?.()){discard();return false}
        const resize=sheet.width!==canvas.width || sheet.height!==canvas.height;
        if(painted!==key || resize){
          // Render directly on the main canvas before retaining a copy.
          // Reuse its allocation for successive opaque prints of the same size.
          if(resize)sheet.width=sheet.height=1;
          // Match the black base of a fresh opaque surface even where
          // a fractional viewport leaves a partially covered edge pixel.
          ctx.save();ctx.resetTransform();ctx.clearRect(0,0,canvas.width,canvas.height);ctx.restore();
          ctx.save();
          try{paint(ctx)}finally{ctx.restore()}
          if(resize){sheet.width=canvas.width;sheet.height=canvas.height}
          buffer.drawImage(canvas,0,0);
          if(buffer.isContextLost?.())discard();
          else painted=key;
          return true;
        }
        ctx.save();
        try{ctx.resetTransform();ctx.drawImage(sheet,0,0)}
        finally{ctx.restore()}
        return true;
      }catch{
        discard();
        return false;
      }
    }
    // Only the standalone render tool pre-schedules a standard cut.
    const exportCut=options.replay===true && options.exportCut===true;
    // Keep input geometry in a centred 540 × 960 field. On long phones
    // the same moving optical plate covers both safe areas, without stretching.
    const bounds={top:0,bottom:960};
    function fitStage(){
      const height=mode==='reveal'&&!exportCut?Math.max(960,Math.min(1536,540*innerHeight/innerWidth)):960;
      bounds.top=(960-height)/2;
      bounds.bottom=960-bounds.top;
      const pixels=Math.round(canvas.width*height/540);
      if (canvas.height!==pixels) canvas.height=pixels;
    }
    const board=initial==='reveal'?plan(data.inventory,staticMode?0:openAt+.93,staticMode,exportCut?()=>.39:undefined):null;
    if(board&&exportCut)board.all(board.start+.22);
    const controller=new AbortController();
    const listen=(node,type,action)=>node.addEventListener(type,action,{signal:controller.signal});
    const ui=overlay(mode,data,options);
    const {host,dialog,cue,sound,all,status,stage,hint,next}=ui;
    const current=()=>active===finish;
    let rate=1,paused=false;
    sound.hidden=staticMode;
    const fx=makeSound(enabled=>{if(current()) ui.audioUI(enabled)});
    const buttons=[];
    function stop(){
      ++generation;
      cancelAnimationFrame(frame);
      frame=0;
      fx.stop();
    }
    function finish(result) {
      if(!current())return;
      active=null;
      try {
        stop();clearTimeout(timeout);
        controller.abort();fx.close();
        if(dialog.open)dialog.close();
        scene?.dispose();
        discard();
        canvas.width=canvas.height=1;
        studioSurface.width=studioSurface.height=1;
        if(swatches)swatches.sheet.width=swatches.sheet.height=1;
        swatches=lockerLayer=null;
      } finally {
        releaseCase(atlas[tier]);
        caseImage=null;
        if(result==='fallback'||navigator.deviceMemory<=2)releasePrints();
        else idleTimer=setTimeout(releasePrints,10000);
        host.remove();
        resolve(initial==='reveal' && mode==='collect' && result==='skip'?'done':result);
      }
    }
    active=finish;
    const abort=()=>finish('abort');
    const fallback=()=>finish('fallback');
    function guarded(fn){
      return (...args)=>{
        if(!current())return;
        try{fn(...args)}catch(err){console.warn('A9 film unavailable',err?.name);fallback()}
      };
    }
    function duration(){
      if(mode==='store')return 1.96;
      if(mode==='collect')return 2.92;
      return board.finish+(staticMode?0:2.77);
    }
    function controls(){
      if(mode!=='reveal')return;
      const playing=position>=board.start, held=board.hold;
      const remain=board.remaining;
      const canChoose=playing&&!paused&&!held&&remain>0;
      const wait=!!held && !paused && position>=held.end;
      // Three bits for 0–5 groups, then six independent control flags.
      const reward=position>=board.finish+.74;
      const key=remain | (reward<<9) | (canChoose<<3) | (wait<<4) | (paused<<5)
        | (playing<<6) | (atEnd<<7) | (!!touch<<8);
      if(lastUI===key)return;
      lastUI=key;
      stage.hidden=!canChoose;
      for(const [i,b] of buttons.entries()) b.disabled=Number.isFinite(board.slots[i].at);
      hint.hidden=!canChoose || !!touch || remain===board.slots.length;
      all.disabled=!!touch;
      hint.textContent=hint.hidden?'':tr('还有 '+remain+' 组待揭晓',remain+' left to reveal');
      next.hidden=!wait;
      all.hidden=!canChoose&&!(wait&&remain>0);
      all.textContent=remain===board.slots.length?tr('一键翻开本盒','Reveal this realm'):tr('翻开本盒剩余卡','Reveal remaining');
      // A background interruption can pause the final coin shower, too.
      // Its only way back is Resume, even when the timeline hides Speed.
      ui.speed.hidden=staticMode||canChoose||wait||atEnd||reward;
      ui.pause.hidden=!paused && ui.speed.hidden;
      if(!paused && !touch && canChoose && board.shots.length===0){
        status.textContent=tr('选择卡片或一键翻开','Choose a card or reveal all');
      }
      if(wait)status.textContent=tr('幻彩 T5','Prismatic T5');
    }
    let mintReady=false;
    function draw(){
      if(mode==='store')return storageFrame(thumb,data.quantity,position);
      if(mode==='collect')return drawTransfer(Math.min(2.25,position),data.inventory,data.amount,reuse);
      const scale=canvas.width/540;
      ctx.setTransform(scale,0,0,scale,0,-bounds.top*scale);
      ctx.globalAlpha=1;ctx.globalCompositeOperation='source-over';
      if(!staticMode && position<board.start-.26){
        scene.backdrop(position);
        opening(position);
      }
      if(position>=board.start-.26){
        if(atlas[tier]?.pending)releaseCase(atlas[tier]);
        if(studioSurface.width>1)studioSurface.width=studioSurface.height=1;
        if(swatches){swatches.sheet.width=swatches.sheet.height=1;swatches=null}
      }
      // Warm the complete coin art after first paint, before interaction.
      // A seek across the opening still prepares it before drawing the result.
      if(!staticMode&&!mintReady&&position>=.1){
        primeMint(false);
        preparePiles(coinBand(prize[1]));
        mintReady=true;
      }
      const age=staticMode&&Number.isFinite(board.finish)?1.57:position-board.finish-1.2;
      const glow=scene.draw(position,touch,!staticMode && age>=-.46?()=>mint.draw(age,false):null);
      if(touch&&!staticMode&&!touch.latched && position-touch.since>.19){
        touch.latched=true;
        try {navigator.vibrate?.(touch.slot.level===5?14:8)} catch {}
      }
      if(glow!==edge){
        dialog.style.setProperty('--radiance',String(glow));
        if((glow>0)!==(edge>0))dialog.toggleAttribute('data-lit',glow>0);
        edge=glow;
      }
      if(age>=-.46){
        if(!staticMode)mint.draw(age,true);
        summary(age);
      }
      for(const shot of board.shots) {
        if(shot.seen || position<shot.at+(staticMode?0:shot.beat[1])) continue;
        shot.seen=true;
        status.textContent='T'+shot.level+' × '+shot.count;
        if(!staticMode&&!exportCut&&shot.level>=4) {
          try {navigator.vibrate?.(shot.level===5?[21,60,32]:14)} catch {}
        }
      }
      controls();
    }
    function done(){
      if(mode!=='reveal'){finish('done');return}
      atEnd=true;
      controls();
      status.textContent=data.inventory.map(([key,n])=>'T'+key+' × '+n).join(', ')+', +'+format(data.amount)+' A9';
      cue.hidden=false;
      cue.textContent=options.replay?tr('完成','Done'):tr('收下','Collect');
      cue.focus({preventScroll:true});
    }
    const tick=guarded(()=>{
      frame=0;
      if(!dialog.open || !host.isConnected){abort();return}
      const now=performance.now();
      const gap=now-previous;
      previous=now;
      if(mode!=='store' && !economySky && gap>39 && gap<200 && ++slow>=8){
        economySky=true;
        canvas.width=486;fitStage();
      }
      position=Math.min(offset+(now-from)*rate/1000,duration());
      // Enter the slower idle cadence only after the choices are visible.
      // Anchor the active cadence to its deadline so small RAF jitter does
      // not turn a 60 Hz animation into a sequence of skipped frames.
      const idle=mode==='reveal' && !touch && position>=board.edge &&
        !Number.isFinite(board.finish) && (!stage.hidden || !next.hidden);
      if(now+1>=nextPaint || position>=duration()){
        draw();
        nextPaint=idle?now+64:Math.max(nextPaint,now-8)+1000/60;
      }
      if(position>=duration()){done();return}
      if(!staticMode)frame=requestAnimationFrame(tick);
    });
    function playback(){
      if(!ready || !current() || paused || atEnd)return;
      stop();
      cue.hidden=true;
      offset=position;
      nextPaint=previous=from=performance.now();
      const run=generation;
      if(soundEnabled&&!staticMode)fx.play(mode,position,duration(),events,()=>current()&&generation===run,rate);
      tick();
    }
    function selected(action){
      if(!ready||paused||atEnd||mode!=='reveal'||!action())return;
      touch=null;
      events=staticMode?[]:fx.load(mode,board,staticMode);
      playback();
    }
    // A press owns a single pointer until released or cancelled. It only
    // previews the light. No result is consumed before a valid release.
    function grip(slot,id,x=0,y=0,tilt=0) {
      if(!ready||paused||touch||board.hold||board.bulk||position<board.start||Number.isFinite(slot.at))return false;
      touch={slot,id,x,y,tilt,since:position};
      nextPaint=0;
      if(!staticMode)fx.pressure(slot.level);
      draw();
      return true;
    }
    function drop(index) {
      if(!touch)return;
      const {since,tilt}=touch;
      touch=null;
      fx.pressure();
      if(index==null || paused){draw();return}
      selected(()=>board.choose(position,index,{since,tilt}));
    }
    function proceed(){
      if(!atEnd)return;
      if(options.replay||staticMode){finish('done');return}
      atEnd=false;
      scene.dispose();scene=null;
      releaseReveal();
      mode='collect';rate=1;fitStage();
      host.dataset.a9Film=mode;ui.heading(mode);
      position=0;
      status.textContent=tr('收下','Collect');
      events=fx.load(mode);
      playback();
    }
    function begin(prints){
      if(!current()||ready)return;
      clearTimeout(timeout);
      if(!staticMode && mode!=='collect' && (!studioGL || caseFail || studioGL.isContextLost()) && !decodedCases.has(atlas[tier]) && !decodedCases.has(caseImage)){
        fallback();return;
      }
      fitStage();
      thumb=prewarm(mode,data,staticMode,prints);
      if(Array.isArray(prints))for(const image of prints)image?.close?.();
      if(!staticMode && mode!=='store' && !(navigator.deviceMemory<=2 || navigator.hardwareConcurrency<=2) && ctx.resetTransform){
        try{
          const layer=document.createElement('canvas');
          buffer=layer.getContext('2d',{alpha:false});
          if(buffer){layer.width=layer.height=1;listen(layer,'contextlost',discard)}
        }catch{discard()}
      }
      if(board)scene=tableScene(ctx,board,packSlots(),ticketImage,staticMode,bounds,tier,reuse);
      ready=true;
      canvas.hidden=false;
      status.className='off';
      status.textContent=mode==='store'?tr('正在存入金库','Storing in Vault'):mode==='reveal'?boxName():tr('本次收获','Rewards');
      ui.audioUI(soundEnabled && fx.playing());
      if(document.hidden && !staticMode){
        if(!board){finish('skip');return}
        paused=true;
        ui.pause.textContent=tr('继续','Resume');
        draw();
      }else playback();
    }
    try{
      if(options.signal)listen(options.signal,'abort',abort);
      listen(window,'resize',guarded(()=>{
        if(mode!=='reveal'||exportCut||!ready)return;
        fitStage();draw();
      }));
      listen(reduced,'change',()=>{if(reduced.matches)fallback()});
      listen(document,'visibilitychange',guarded(()=>{
        if(!document.hidden || !ready || atEnd)return;
        if(mode!=='reveal'){finish('skip');return}
        drop();
        if(!staticMode){paused=true;stop();ui.pause.textContent=tr('继续','Resume');controls()}
      }));
      for(const event of ['pagehide','hashchange','popstate'])listen(window,event,abort);
      listen(dialog,'cancel',event=>{event.preventDefault();finish('skip')});
      listen(dialog,'close',abort);
      listen(cue,'click',guarded(proceed));
      listen(window,'blur',guarded(()=>drop()));
      listen(all,'click',guarded(()=>!touch&&selected(()=>board.all(position))));
      listen(next,'click',guarded(()=>selected(()=>board.resume(position))));
      listen(ui.pause,'click',guarded(()=>{
        if(!ready||atEnd||!cue.hidden)return;
        paused=!paused;
        ui.pause.textContent=paused?tr('继续','Resume'):tr('暂停','Pause');
        if(paused){stop();controls()}else playback();
      }));
      listen(ui.speed,'click',guarded(()=>{
        if(!ready||atEnd)return;
        rate=rate===1?1.5:rate===1.5?2:1;
        ui.speed.textContent=rate.toFixed(1)+'×';
        if(frame)playback();
      }));
      listen(sound,'click',guarded(()=>{
        soundEnabled=sound.getAttribute('aria-pressed')!=='true';
        ui.audioUI(soundEnabled);
        if(soundEnabled){
          events=staticMode?[]:fx.load(mode,board,staticMode);
          if(frame)playback();
        }else{generation++;fx.stop()}
      }));
      if(board)board.slots.forEach((slot,i)=>{
        const b=document.createElement('button');
        b.type='button';b.dataset.slot=i;
        b.setAttribute('aria-label',tr('翻开第 '+(i+1)+' 组卡片','Reveal card '+(i+1)));
        b.style.cssText='left:'+slot.x/5.4+'%;top:'+slot.y/9.6+'%;width:'+slot.w/5.4+'%;height:'+slot.w*1.4/9.6+'%';
        stage.append(b);buttons.push(b);
        listen(b,'contextmenu',e=>e.preventDefault());
        listen(b,'pointerdown',guarded(e=>{
          if(!e.isPrimary||e.button!==0)return;
          const rect=b.getBoundingClientRect();
          if(grip(slot,e.pointerId,e.clientX,e.clientY,((e.clientX-rect.left)/rect.width-.5)*.096)){
            touch.rect=rect;
            try{b.setPointerCapture(e.pointerId)}catch{drop()}
          }
        }));
        // Accept normal thumb drift, cancel a deliberate swipe even if the
        // eventual pointer-up (and the browser-generated click) lands inside.
        const slipped=e=>{
          const {rect,x,y}=touch;
          return Math.hypot(e.clientX-x,e.clientY-y)>24 ||
            e.clientX<rect.left || e.clientX>rect.right || e.clientY<rect.top || e.clientY>rect.bottom;
        };
        listen(b,'pointermove',guarded(e=>{
          if(e.pointerId!==touch?.id || touch.slot!==slot)return;
          if(slipped(e)){drop();return}
          touch.tilt=Math.max(-.09,Math.min(.09,(e.clientX-touch.x)*.004));
        }));
        for(const type of ['pointerup','pointercancel','lostpointercapture'])listen(b,type,guarded(e=>{
          if(e.pointerId!==touch?.id || touch.slot!==slot)return;
          drop(type==='pointerup'&&!slipped(e)?i:null);
        }));
        listen(b,'keydown',guarded(e=>{
          if(e.key!==' ' && e.key!=='Enter')return;
          e.preventDefault();
          if(!e.repeat)grip(slot,e.key);
        }));
        listen(b,'keyup',guarded(e=>{
          if(touch?.slot===slot && touch.id===e.key){e.preventDefault();drop(i)}
        }));
        listen(b,'blur',guarded(()=>{
          if(touch?.slot===slot && typeof touch.id==='string')drop();
        }));
        // Assistive technologies also invoke a button without a pointer.
        listen(b,'click',guarded(e=>{
          if(e.detail===0&&!touch)selected(()=>board.choose(position,i));
        }));
      });
      dialog.showModal();
      // A timeout cannot stand in for a decoded texture. Always retain the receipt.
      listen(canvas,'contextlost',fallback);
      timeout=setTimeout(guarded(fallback),3200);
      const assets=prepareScene(mode,staticMode,controller.signal,data.inventory);
      events=staticMode?[]:fx.load(mode,board);
      if(board){
        const jobs=warmTable(tier,canvas.width);
        const schedule=delay=>{
          for(const job of jobs)setTimeout(guarded(()=>{if(!ready)job()}),delay);
        };
        // A cold case can decode alongside the two heavy canvas jobs.
        // Let the blob reader start first, without waiting on a slow link.
        const bytes=!staticMode && !studioGL && atlas[tier]?.bytes;
        if(bytes instanceof Promise){
          let timer;
          const cap=new Promise(resolve=>{timer=setTimeout(resolve,120)});
          Promise.race([bytes,cap]).catch(()=>{}).then(guarded(()=>{
            clearTimeout(timer);
            if(!ready)schedule(4);
          }));
        }else schedule(0);
      }
      // A late live cue joins at the elapsed sample. The offline renderer
      // needs every buffer scheduled before it starts the export clock.
      (exportCut?Promise.all([assets,fx.prepared()]).then(([prints])=>prints):assets).then(guarded(begin),fallback);
    }catch{fallback()}
  });
}
// The caller retains its receipt and handles all outcomes, including 'skip',
// 'abort' and 'fallback'. Neither skipping nor replaying issues another open.
async function run(mode,options) {
  try {return await present(mode,options??{})}
  catch {return 'fallback'}
}
export const store=options=>run('store',options);
export const reveal=options=>run('reveal',options);
export const collect=options=>run('collect',options);
