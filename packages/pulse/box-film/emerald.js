// D, emerald. Work in the native illustration: keep the rim stationary while
// the viewer looks through it. The waterfall lips and bridge move with the city.
const {sin,cos,PI}=Math;
const windowCut='M301 134L435 354L298 588L164 354Z';
const west='M183 207L233 176L151 312L164 349L102 352L142 325L178 239Z M153 399L185 430L205 499L176 474Z';
const east='M350 161L393 195L401 242L437 290L446 316L399 275Z M380 458L441 359L483 353L443 389L399 494L352 563Z';
const slopes='M152 324L187 313Q219 275 237 317L250 347Q270 352 284 378L290 413L334 407Q363 375 387 361Q416 339 445 339V601H152Z';
const bevels=west+' '+east;
const towers=[229,277,245,302,252,331,272,228,281,280,319,247,328,271,347,251,347,335,369,300,379,286];
const route='M244 485Q255 460 289 453Q340 443 345 432C342 423 285 419 289 415Q306 409 364 406';
let rays;
const water='M0 0Q5 -2 11 0Q14 11 18 63Q6 59 -2 64Q4 7 0 0';

// Falling strands accelerate and break into spray, each on its own clock.
function falls(c,t,x,y,dx,h,w,fx){
  const {light,path,cycle}=fx;
  const power=c.globalAlpha;
  c.save();c.transform(w/16,0,dx/63,h/63,x,y);
  c.fillStyle='#89eeff4d';c.fill(path(water));
  c.fillStyle='#dbffff';
  for(let i=0;i<5;i++){
    const p=cycle(t*(1.06+i*.102)+i*.387),z=p*p;
    const left=i*2.54+z*(i-2)+.72*sin(4*t+i),top=57*z;
    const length=6+21*p;
    c.globalAlpha=power*sin(PI*p)*(i%2?.58:.81);
    c.beginPath();c.moveTo(left,top);
    c.quadraticCurveTo(left+3,top+length*.6,left+2,top+length);
    c.quadraticCurveTo(left-1,top+length*.64,left,top);c.fill();
  }
  c.restore();
  light(c,x+dx+w*.44,y+h,24,12,'#9bfffa',.55+.2*cos(8*t));
  for(let i=0;i<3;i++){
    const u=cycle(t*.68+i/3);
    light(c,x+dx+w*.5+29*u*(i===1?-1:1),y+h-16*u,15+15*u,8+6*u,'#eaffff',.61*sin(PI*u));
  }
}

// A small group of swifts crosses the open sky in front of the spires.
// Their silhouettes are darkest in the sun and fade into the side streets.
function swifts(c,t,cycle){
  const p=cycle(.28*t+.32);
  c.save();c.globalCompositeOperation='source-over';
  c.globalAlpha*=.88*sin(PI*p)**2;c.fillStyle='#252534';
  c.beginPath();
  for(let i=0;i<3;i++){
    const x=209+196*p-i*17,y=319-111*p+14*sin(7*p)+i*15;
    const w=13-i*2.2,dy=w*(.11+.53*cos(15*t+i*2));
    c.moveTo(x-w,y-dy);
    c.quadraticCurveTo(x-4,y-dy-2,x,y-1);
    c.quadraticCurveTo(x+5,y-dy-1,x+w,y-dy+1);
    c.quadraticCurveTo(x+4,y-dy+1,x,y+3);
    c.quadraticCurveTo(x-6,y-dy,x-w,y-dy);
  }
  c.fill();c.restore();
}

function valley(c,t,tilt,fx){
  const {glass,path,lamps,light,spark,cycle}=fx;
  const x=3.7*sin(t*1.47)+4.4*tilt,y=2.6*cos(t*1.21);
  // Extra overscan at a steep turn keeps the fixed bevel out of the new view.
  const zoom=1.09+.018*sin(t*1.76)+.05*tilt*tilt;
  glass(c,windowCut,x,y,1,zoom);
  c.save();c.clip(path(windowCut));
  c.translate(300+x,355+y);c.scale(zoom,zoom);c.translate(-300,-355);
  // The closer viaduct tracks the turn faster, sliding across the towers.
  // Clip the moving foreground at the ridge line, above the spray.
  const bank=4.4*tilt+3.1*sin(t*1.47+.34),rise=1.35*cos(t*1.21+.23);
  c.translate(bank,rise);glass(c,slopes,0,0);c.translate(-bank,-rise);
  const level=c.globalAlpha;
  // A cloud shadow drifts across the towers. Let the light through in bands.
  const sun=sin(t*1.9+tilt),cx=299+sun*84;
  c.save();c.globalCompositeOperation='source-over';
  if(!rays){
    rays=c.createLinearGradient(-147,252,147,326);
    rays.addColorStop(0,'#08133372');rays.addColorStop(.27,'#071c3446');
    rays.addColorStop(.41,'#ffbd5212');rays.addColorStop(.48,'#fff6c030');
    rays.addColorStop(.6,'#ffcb6d00');rays.addColorStop(1,'#03123576');
  }
  c.translate(cx,0);c.fillStyle=rays;c.fillRect(145-cx,124,314,472);c.restore();
  light(c,cx,280,36,104,'#ffb02f',.42);
  lamps(c,towers,t*1.14);
  swifts(c,t,cycle);

  spark(c,324,355,32,'#ffc54d',(.5+.5*cos(t*3.2+.45))**4*.86);
  c.translate(bank,rise);
  falls(c,t,204,344,4,45,16,fx);
  falls(c,t+.42,229,426,0,48,10,fx);
  falls(c,t+.17,361,411,-8,79,16,fx);

  // A moving band of gold runs up the steps and catches the next arch.
  const u=cycle(t*.51+.16),v=499-116*u;
  const gold=c.createLinearGradient(0,v+21,0,v-13);
  gold.addColorStop(0,'#ff9c0900');gold.addColorStop(.45,'#ffbe316a');
  gold.addColorStop(.64,'#fffac7');gold.addColorStop(1,'#ffea9e00');
  c.strokeStyle=gold;c.lineWidth=4;c.stroke(path(route));
  const q=u*2-1;
  light(c,297+49*sin(PI*q*.5),v,42,14,'#ffc238',.8*sin(PI*u));

  // Fragment the reflection of the gate. The crests spread as they approach.
  c.fillStyle='#fff4a6';
  for(let i=0;i<13;i++){
    const f=cycle(i*.382+t*.42),w=9+f*(24+18*cos(8*t+i));
    c.globalAlpha=level*(.47+.35*sin(5*t+i))*sin(f*PI);
    c.fillRect(304-w*.5+(8+13*f)*sin(i*7+t*3.6),493+81*f,w,1.25+2*f);
  }
  c.restore();
}

export function emerald(c,t,tilt,fx){
  const {glass,path,light,spark,caustic}=fx;
  const phase=t*2.46+tilt*2.24,a=.5+.5*sin(phase),b=.5+.5*cos(phase);
  valley(c,t,tilt,fx);
  // Invert just the lateral facets. A second, displaced view of the canyon
  // moves across the polished edges opposite to the scene inside the lens.
  const skew=sin(t*1.72)*12+tilt*18;
  glass(c,bevels,-skew,12*(a-b),.47,.81);
  c.save();c.globalAlpha*=.24+.76*a;c.fillStyle='#23fdb852';
  c.fill(path('M90 354L150 316L195 213L184 284Z M301 48L319 103L351 159L304 126Z M410 467L446 354L504 354Z M298 651L305 595L347 565Z'));
  c.restore();
  light(c,298,653,126,12,'#78ff19',.27+.68*a);
  spark(c,299,651,60,'#b8ff5e',.38+.62*a);
  spark(c,301,130,72,'#ffdf72',b**4);
  spark(c,90+211*a,354-306*a,54-16*a,'#ffea92',1-b);
  spark(c,298+206*a,651-297*a,50,'#fff2b2',b);
  caustic(c,t+.2,298,650,163,33,'#adff42');
  caustic(c,t,170,584,91,85,'#ffe290');
  caustic(c,t+.45,418,584,91,85,'#ffd47e');
}
