// The distant skyline and the near aqueduct sit on opposite sides of the
// lens. Inset the windows to keep the outer bevel and the horizon stationary.
const city='M666 297Q698 230 772 191L799 165Q889 138 953 155Q1007 177 1023 239Q1000 227 983 230Q969 208 949 223Q931 222 923 247Q906 200 842 217Q763 230 728 297Q698 283 666 307Z';
const bridge='M652 340Q700 314 723 327Q749 404 873 345Q924 307 923 247Q931 222 949 223Q969 208 983 230Q1000 227 1023 239Q1027 351 957 426Q938 444 878 466Q902 388 766 439L724 441Q699 396 689 381Q655 365 652 340Z';
const sky=city+bridge;
const spires=[850,203,862,186,873,184,878,171,888,161,897,176,907,175,917,185,940,189];
const prismatic='M675 264L796 163L747 217Z M907 135L943 153L981 157Z M1024 255L1044 285L1015 341Z M772 441L822 417L804 436Z M952 460L873 542L904 493Z M746 599L787 632L774 617Z M650 540L687 513L717 490L699 520Z';
const {sin,cos,PI}=Math;
const tau=2*PI;
let corona,moon,sunbeam;
// Let the city pass into blue shadow first. The moving sunshaft catches the
// spires and then the decks below them, restoring the warm light in its wake.
function weather(c,t,tilt,fx){
  const dusk=.5+.5*cos(2.68*t-1.13+.8*tilt);
  const u=fx.cycle(.33*t+.26);
  const a=c.globalAlpha;
  if(!sunbeam){
    sunbeam=c.createLinearGradient(-129,0,95,0);
    sunbeam.addColorStop(0,'#fff7ce00');sunbeam.addColorStop(.19,'#ffedb50d');
    sunbeam.addColorStop(.39,'#ffb73762');sunbeam.addColorStop(.42,'#ffffcd95');
    sunbeam.addColorStop(.49,'#ffb3425d');sunbeam.addColorStop(.60,'#ffecb314');
    sunbeam.addColorStop(.68,'#fffac267');sunbeam.addColorStop(.9,'#fca52316');
    sunbeam.addColorStop(1,'#ffefba00');
  }
  c.save();c.clip(fx.path(sky));
  c.globalCompositeOperation='source-over';c.globalAlpha=a*(.035+.36*dusk);
  c.fillStyle='#123479';c.fillRect(640,126,390,350);
  c.globalAlpha=a*.23*(1-dusk);c.fillStyle='#ffb64d';c.fillRect(640,126,390,350);
  c.globalAlpha=a*sin(PI*u)**.5*(.85-.34*dusk);
  c.translate(618+487*u+tilt*36,300);c.transform(1,0,-.69,1,0,0);
  c.fillStyle=sunbeam;c.fillRect(-129,-170,224,350);
  c.restore();
}
function transit(c,t,tilt,{light,spark}){
  // The ivory photosphere is fixed. A near-black sphere crosses it, alternately
  // leaving a crescent on either side and a thin diamond ring at conjunction.
  const phase=1.34*t-.5+.4*tilt,dx=10.6*sin(phase),dy=2.6*cos(phase);
  const ring=1-Math.abs(sin(phase));
  c.save();c.translate(844,303);
  if(!corona){
    corona=c.createRadialGradient(0,0,30,0,0,66);
    corona.addColorStop(0,'#fff6ce');corona.addColorStop(.158,'#ff8a1d9e');
    corona.addColorStop(.48,'#ffa03136');corona.addColorStop(1,'#ffa14f00');
    moon=c.createRadialGradient(-8,-15,0,0,0,35);
    moon.addColorStop(0,'#040917');moon.addColorStop(.8,'#0b172b');
    moon.addColorStop(.97,'#192943');moon.addColorStop(1,'#414967');
  }
  c.save();c.beginPath();c.rect(-66,-66,132,132);
  c.moveTo(dx+34.5,dy);c.arc(dx,dy,34.5,0,tau);c.clip('evenodd');
  c.fillStyle=corona;c.fillRect(-66,-66,132,132);
  c.save();c.rotate(.38*t);
  c.beginPath();
  for(let i=0;i<15;i++){
    const angle=i*tau/15,x=cos(angle),y=sin(angle),r=44+10*sin(4*t+i*11);
    c.moveTo(31*x-2*y,31*y+2*x);c.lineTo(r*x,r*y);c.lineTo(31*x+2*y,31*y-2*x);
  }
  c.fillStyle='#ffbc564a';c.fill();c.restore();
  c.globalCompositeOperation='source-over';
  c.beginPath();c.arc(0,0,35.5,0,tau);c.fillStyle='#fff6cd';c.fill();c.restore();
  c.globalCompositeOperation='source-over';
  c.save();c.translate(dx,dy);c.beginPath();c.arc(0,0,34.5,0,tau);
  c.fillStyle=moon;c.fill();c.restore();
  c.globalCompositeOperation='lighter';
  const a=-1.57-1.42*sin(phase),x=35*cos(a),y=35*sin(a);
  light(c,x,y,46,36,'#ff9431',.75);
  spark(c,x,y,44+37*ring,'#ffda77',.92);
  c.restore();
}

// A flock crosses the aperture behind the glass. Stagger the wingbeats and
// depth so that the silhouettes overlap for a moment, then break formation.
function flight(c,t,tilt,{cycle}){
  const u=cycle(.206*t+.12),a=c.globalAlpha;
  if(u<.04||u>.95)return;
  c.save();c.globalCompositeOperation='source-over';
  c.translate(750+157*u+tilt*3,337-51*u-11*sin(PI*u));
  c.globalAlpha=a*Math.min(1,(u-.04)*6,(.95-u)*6);
  c.fillStyle='#ffeed3';
  for(let i=0;i<3;i++){
    const wing=sin(11*t+2*i),x=-i*12,y=7*sin(i*4.8)+3*cos(4*t+2*i)+i*3,r=9.3-i*1.6;
    c.beginPath();c.moveTo(x-r,y-r*wing*.6);
    c.quadraticCurveTo(x-r*.43,y-r*wing*.67,x,y);
    c.quadraticCurveTo(x+r*.42,y-r*wing*.8,x+r,y-r*wing*.73);
    c.quadraticCurveTo(x+r*.37,y-r*wing*.37,x,y+2.5);
    c.quadraticCurveTo(x-r*.34,y-r*wing*.26,x-r,y-r*wing*.6);
    c.fill();
  }
  c.restore();
}

export function eclipse(c,t,tilt,fx){
  const {glass,path,light,spark,cycle,cascade,caustic,lamps}=fx;
  const sway=sin(1.13*t+.3),tide=cos(1.43*t),turn=tilt*6;
  glass(c,city,-3.8*sway-turn,2*tide,.98,1.043);
  glass(c,bridge,6*sway+turn,2.6*tide,.98,1.031);
  weather(c,t,tilt,fx);
  c.save();c.translate(-3.8*sway-turn,2*tide-4);
  lamps(c,spires,t);
  const rise=cycle(.33*t+.27);
  light(c,803+187*rise,207-20*rise,59,47,'#ffb64a',.64*sin(PI*rise));
  c.restore();
  transit(c,t,tilt,fx);
  flight(c,t,tilt,fx);
  // Follow the actual curvature of the near causeway, into the turn and
  // back towards the light. The trail length compresses with perspective.
  c.save();c.translate(6*sway+turn,2.6*tide+1);
  for(let i=0;i<4;i++){
    const p=cycle(t*.395+.16-i*.041),q=1-p;
    const x=813*q*q*q+3*928*q*q*p+3*1037*q*p*p+869*p*p*p;
    const y=418*q*q*q+3*384*q*q*p+3*388*q*p*p+347*p*p*p;
    const k=Math.min(1,6*p,6*q)*(1-.18*i);
    light(c,x,y,30-11*p,10,'#ff9742',.67*k);
    if(!i)spark(c,x,y,38,'#fff4bf',k);
    else light(c,x,y,6,4,'#fff6bb',k);
  }
  const cloud=cycle(t*.25);
  light(c,692+225*cloud,380+18*sin(cloud*8),74,32,'#d5e8ff',.57*sin(cloud*PI));
  light(c,730+170*cloud,374+18*sin(cloud*8),41,20,'#ffdecc',.55*sin(cloud*PI));
  c.restore();
  cascade(c,t,837,525,-2,60);
  cascade(c,t+.3,850,526,-4,43);
  const prism=.5+.5*sin(1.72*t+1.6*tilt);
  c.save();c.globalAlpha*=.18+.58*prism;
  c.fillStyle='#88e5ff';c.fill(path(prismatic));c.restore();
  spark(c,716,490,48,'#b6edff',(1-prism)**3);
  spark(c,933,147,49,'#ffd58b',prism**3);
  c.save();c.translate(922+65*prism,620-58*prism);c.rotate(-.71);
  light(c,0,-16,85,14,'#be78ff',.48);
  light(c,0,0,93,12,'#ffd991',.56);
  light(c,0,16,90,16,'#48faff',.52);
  c.restore();
  caustic(c,t,786,648,98,37,'#ffecca');
  caustic(c,t+.55,912,644,137,37,'#80f8ff');
}
