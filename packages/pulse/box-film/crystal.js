// Optical overlays on the D edition. Work in the coordinates of the original
// contact sheet so a glint stays on its cut even in a perspective projection.
import {windows as cuts} from './plate.js';
import {emerald} from './emerald.js';
import {eclipse} from './eclipse.js';
const {sin,cos,PI}=Math;
const cycle=n=>n-Math.floor(n);
const paths=new Map();
function path(d){
  if(!paths.has(d))paths.set(d,new Path2D(d));
  return paths.get(d);
}

// Only the bevels catch the moving band. The enclosed landscape, letterpress
// and denomination are excluded. Cache the silhouettes, never the animation.
const bevels=[null,
  'M125 909L238 857L273 890V1145L152 1214L125 1198Z M160 919L237 861V1129L160 1189Z',
  'M617 896C557 875 425 922 406 1011Q432 956 486 930Q531 902 563 896Z M617 896L604 921L598 901Z '+
  'M405 1037C410 1092 459 1127 530 1116Q491 1100 483 1059L489 1091Q418 1085 405 1037Z '+
  'M569 970C650 937 733 1008 713 1084Q706 974 569 970Z M714 1071C696 1161 575 1210 480 1192L488 1172Q614 1213 714 1071Z',
  'M908 889L944 891L1085 1130L1055 1179H786L767 1139Z M921 913L1055 1130H803Z M803 1131L1055 1131L1055 1177H788Z',
  'M301 48L504 354L298 651L90 354Z M301 130L437 354L298 592L161 354Z',
  'M630 316C644 217 798 94 937 138C1078 180 1080 352 966 465C906 524 897 529 845 606C808 658 720 644 732 573C747 502 869 509 865 448C854 399 777 470 729 454C684 439 708 397 666 380Q625 358 630 316Z '+
  'M642 334C680 212 805 132 921 143C1064 175 1042 345 959 443C891 520 867 533 839 590C813 636 736 633 746 574C754 520 892 515 875 440C862 385 771 451 739 443C710 434 709 394 671 374Q647 357 642 334Z '+
  'M725 321C726 236 924 149 927 259C922 348 744 423 725 321Z M736 321C743 250 917 187 917 268C908 347 742 410 736 321Z '+
  'M717 486Q630 506 650 550C679 593 745 488 717 486Z'
];
const hues=['','#c7f9ff','#c1ff25','#35baff','#12ffaa','#6bebff'];
function refract(c,l,x,y,t,tilt){
  const v=.5+.5*sin(t*1.78+tilt*1.4),prism=l===5;
  const at=x+(v-.5)*(l<4?330:515),ray=c.createLinearGradient(at-55,y-41,at+55,y+41);
  const hue=hues[l];
  ray.addColorStop(0,hue+'00');ray.addColorStop(.26,hue+'84');
  ray.addColorStop(.39,'#fff8');ray.addColorStop(.44,'#fffc');
  ray.addColorStop(.54,prism?'#aa89ff93':hue+'50');
  ray.addColorStop(.73,prism?'#ff90ed60':'#ffe48627');
  ray.addColorStop(1,'#fff0');
  c.fillStyle=ray;c.fill(path(bevels[l]),'evenodd');
}
// A shared unit-radius falloff for each tint. The current transform projects
// it at paint time, so a frame does not rebuild several dozen identical ramps.
const glows=new Map();
function light(c,x,y,w,h,color,k){
  if(k<=.002)return;
  c.save();c.translate(x,y);c.scale(w,h);c.globalAlpha*=k;
  if(!glows.has(color)){
    const g=c.createRadialGradient(0,0,0,0,0,1);
    g.addColorStop(0,color);g.addColorStop(.3,color+'7a');g.addColorStop(1,color+'00');
    glows.set(color,g);
  }
  c.fillStyle=glows.get(color);c.fillRect(-1,-1,2,2);c.restore();
}
function spark(c,x,y,r,tint,k){
  if(k<=.01)return;
  light(c,x,y,r*.52,r*.52,tint,k*.81);
  light(c,x,y,r,r*.057,'#fff9e7',k);
  light(c,x,y,r*.046,r*.48,'#fffceb',k*.84);
}
function cascade(c,t,x,y,dx,dy){
  const alpha=c.globalAlpha;
  c.fillStyle='#d1ffff';
  for(let i=0;i<7;++i){
    const u=cycle(t*(.77+i*.044)+i*.382),v=u*u;
    c.globalAlpha=alpha*.44*sin(PI*u);
    c.fillRect(x+(i-3)*1.34+dx*v,y+dy*v,1.2,dy*(1-v)*(.055+.36*v));
  }
  c.globalAlpha=alpha;
  light(c,x+dx,y+dy,23,11,'#d0fcff',.38+.14*sin(t*7));
}
// Short expanding crests on the pools below the portal.
function caustic(c,t,x,y,w,h,tint){
  const alpha=c.globalAlpha;
  c.fillStyle=tint;
  for(let i=0;i<9;i++){
    const p=cycle(i*.382+t*.54),r=w*(.13+.51*p);
    c.globalAlpha=alpha*(1-p)*(.29+.22*sin(i*5+t*3));
    c.fillRect(x-r*.5+w*p*.47*sin(i*13+t*1.6),y+h*p,r,1.5);
  }
  c.globalAlpha=alpha;
}
function lamps(c,positions,t){
  const alpha=c.globalAlpha;
  c.fillStyle='#ffdd80';
  for(let i=0;i<positions.length;i+=2){
    const x=positions[i],y=positions[i+1];
    c.globalAlpha=alpha*(.5+.5*cos(t*3.9-i*.42))**3;
    c.fillRect(x-2,y-3,4,7);c.fillRect(x-5,y,10,1);
  }
  c.globalAlpha=alpha;
}
// Refraction uses a second sample of the existing, stationary print. Clip
// before moving the image so the bevel stays fixed while the view changes.
// The film already has a 432x600 print. The gallery shares the CSS atlas.
const accents={light,spark,path,cycle,lamps,cascade,caustic,glass(){}};
const lenses=new WeakMap();
function optics(plate,level){
  if(!plate)return accents;
  let pair=lenses.get(plate);
  if(!pair){pair=[];lenses.set(plate,pair)}
  if(pair[level])return pair[level];
  const [x,y,w,h]=cuts[level];
  const atlas=plate.naturalWidth>0;
  const ox=level===4?300:844,oy=level===4?355:303;
  const sx=atlas?x:0,sy=atlas?y:0,sw=atlas?w:432,sh=atlas?h:600;
  function glass(c,shape,dx,dy,opacity=1,scale=1){
    if(opacity<=.002)return;
    c.save();c.clip(path(shape),'evenodd');
    c.globalCompositeOperation='source-over';
    c.globalAlpha*=opacity;
    c.drawImage(plate,sx,sy,sw,sh,
      x+(ox-x)*(1-scale)+dx,y+(oy-y)*(1-scale)+dy,w*scale,h*scale);
    c.restore();
  }
  return pair[level]={...accents,glass};
}

// The caller owns the clock, opacity and surface. No timers, readbacks,
// offscreen canvases or mutable simulation state survive a frame.
export function drawCrystal(c,level,time,tilt=0,power=1,plate){
  if(!cuts[level]||!Number.isFinite(time)||!(power>0))return;
  const [x,y,w,h]=cuts[level],t=time;
  c.save();c.scale(432/w,600/h);c.translate(-x,-y);
  c.globalAlpha*=Math.min(1,power);c.globalCompositeOperation='lighter';
  if(level>=4){
    const draw=level===4?emerald:eclipse;
    draw(c,t,tilt,optics(plate,level));
    // The specular reflection sits on the outer cut, above the city.
    refract(c,level,x+w*.5,y+h*.439,t,tilt);
    c.restore();
    return;
  }
  refract(c,level,x+w*.5,y+h*.439,t,tilt);
  if(level===3){
    const v=cycle(t*.61),k=sin(PI*v);
    spark(c,908,890,41,'#50caff',.58+.39*sin(4*t));
    light(c,892+109*v**.85,1127-77*v**1.42,29,10,'#77eaff',k*.88);
    caustic(c,t,940,1222,152,25,'#6dd6ff');
  }else if(level===2){
    cascade(c,t,490,976,0,61);cascade(c,t+.27,604,1071,-1,67);
    spark(c,616,896,41,'#eeff44',.5+.5*sin(4*t));
    spark(c,481,1192,40,'#eeff44',.5-.5*sin(4*t));
  }else{
    light(c,200,1028,12,148,'#64ff80',.37+.27*cos(4*t));
    spark(c,200,1028+126*sin(2*t),41,'#b7ffcf',.85);
    caustic(c,t,168,1218,123,35,'#a2eaff');
  }
  c.restore();
}
