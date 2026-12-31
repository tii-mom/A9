import {drawCrystal} from './crystal.js';

// One unmarked titanium die for the entire deal. Neither its finish nor its
// contact shadow depends on the hidden reward. Dimensions are in card widths.
const pi=Math.PI, tau=2*pi;
const clamp=t=>Math.max(0,Math.min(1,t));
function surface(w,h=w){
  const sheet=document.createElement('canvas');
  sheet.width=w;sheet.height=h;
  return sheet.getContext('2d');
}
function ramp(c,x,y,u,v,...stops){
  const g=c.createLinearGradient(x,y,u,v);
  stops.forEach((color,i)=>g.addColorStop(i/(stops.length-1),color));
  return g;
}
function round(c,x,y,w,h,r){
  c.beginPath();c.roundRect(x,y,w,h,r);
}

// Cut concentric grooves and a raised nickel 9 into a single satin plate.
// Prepaint the highlights and the grain once, at the largest intended scale.
function titanium(){
  const c=surface(640,896);
  c.scale(1.6,1.6);
  round(c,0,0,400,560,44);
  c.clip();
  const rim=ramp(c,24,0,370,549,'#56535c','#fffefc','#716f79','#292932','#978f91','#44434b','#fffefd','#625d62');
  c.fillStyle=rim;c.fillRect(0,0,400,560);
  function inset(d,color){
    c.fillStyle=color;round(c,d,d,400-2*d,560-2*d,44-d);c.fill();
  }
  c.fillStyle=ramp(c,0,0,0,560,'#ffffffac','#ffffff0d','#0000001c','#00000000','#fcefff60');
  c.fillRect(0,0,400,560);
  inset(3.7,'#1d1b21');
  inset(6.8,ramp(c,0,537,391,0,'#4a4547','#84848f','#28262d','#a9a8ac','#54535b'));
  inset(9.7,'#08080b');
  inset(13,rim);
  const steel=ramp(c,22,540,370,5,'#121117','#18181f','#131319','#202027','#33343f','#242433');
  inset(14.5,steel);
  c.save();c.clip();
  function reflection(x,y,r,color){
    const g=c.createRadialGradient(x,y,0,x,y,r);
    g.addColorStop(0,color);g.addColorStop(1,'#d3d8ff00');c.fillStyle=g;c.fillRect(0,0,400,560);
  }
  reflection(241,-5,185,'#e5e8ff3e');
  reflection(256,569,143,'#faf5ff3c');
  const grain=surface(147),p=grain.createImageData(147,147);
  let seed=971;
  for(let i=0;i<p.data.length;i+=4){
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    p.data[i]=p.data[i+1]=p.data[i+2]=seed&16?255:0;
    p.data[i+3]=(seed>>>28)*.89;
  }
  grain.putImageData(p,0,0);
  c.fillStyle=c.createPattern(grain.canvas,'repeat');c.fillRect(0,0,400,560);
  grain.canvas.width=grain.canvas.height=1;
  const rings=new Path2D();
  for(let n=1;n<=23;n++){rings.moveTo(407,274+22.5*n);rings.arc(407,274,22.5*n,pi*.5,pi*1.5)}
  c.strokeStyle='#01010791';c.lineWidth=1.4;c.stroke(rings);
  c.translate(.74,1.03);
  c.strokeStyle=ramp(c,183,12,219,551,'#f1eafccf','#c9ccde57','#a7aac52b','#8688a03a','#d1cede6b');
  c.lineWidth=1.2;c.stroke(rings);c.restore();
  reflection(219,0,58,'#fcfffe3d');
  reflection(219,560,38,'#fcfffe5c');

  const die=new Path2D('M162 349L205 295C155 321 128 279 156 240C178 208 223 200 245 220C266 241 252 267 237 287L190 349Z M175 273C181 289 214 276 226 255C240 225 209 225 189 242C177 252 172 265 175 273Z');
  const strike=(y,paint,edge)=>{
    c.save();c.translate(0,y);
    c.lineWidth=2.2;c.strokeStyle=edge;c.fillStyle=paint;
    c.stroke(die);c.fill(die,'evenodd');c.restore();
  };
  c.save();c.shadowBlur=22;c.shadowOffsetY=12;c.shadowColor='#000';
  strike(7,'#000','#020206');c.restore();
  strike(5,ramp(c,148,0,252,0,'#28272b','#a5a2a3','#3b3436','#e5dad9','#353138'),'#0c0909');
  strike(2,'#69636a','#9c9594');
  strike(0,ramp(c,175,215,222,347,'#f7f5f3','#d8d6dc','#aba9ac','#6a6871','#aca7ab','#dfd6d7'),
    ramp(c,182,215,196,348,'#fff','#d6cfd1','#4b4851','#f9e4da'));
  return c.canvas;
}

function contact(scale){
  const c=surface(180*scale,228*scale);
  c.scale(scale,scale);
  c.fillStyle='#000309';c.shadowColor='#000309';c.shadowBlur=11*scale;c.shadowOffsetY=6*scale;
  round(c,31,31,118,166,14);c.fill();
  return c.canvas;
}
function light(color,size){
  const r=size/2,c=surface(size),g=c.createRadialGradient(r,r,0,r,r,r);
  g.addColorStop(0,'#fff');g.addColorStop(.12,color);
  g.addColorStop(.4,color+'90');g.addColorStop(.76,color+'24');g.addColorStop(1,color+'00');
  c.fillStyle=g;c.fillRect(0,0,size,size);
  return c.canvas;
}

// Quantity only appears on grouped T1–T3. Never cover the city or its view.
function printFace(base,count){
  if(count===1)return base;
  const c=surface(432,600);
  c.drawImage(base,0,0,432,600);
  if(count>1){
    const w=count>=10?132:103;
    round(c,216-w*.5,14,w,62,16);
    c.fillStyle='#040a11ed';c.fill();
    c.strokeStyle=ramp(c,157,14,266,76,'#415663','#e3f8fc','#6c878b');c.lineWidth=3;c.stroke();
    c.fillStyle='#fff';c.textAlign='center';c.textBaseline='middle';
    c.font='660 50px Rubik, sans-serif';c.fillText('×'+count,216,45,w-14);
  }
  return c.canvas;
}

const palette=['#fffaff','#c8dcf3','#4cff52','#59bdff','#ffa932','#33fbb4','#25eaff','#ac6eff','#ff71ba'];
export function deckBack(plate){
  const metal=plate('metal',titanium);
  const small=plate('small',()=>{
    const c=surface(320,448);
    c.drawImage(metal,0,0,320,448);
    return c.canvas;
  });
  return {metal,small};
}
export function createDeckArt(ctx,front,plate){
  // The compact raster uses prefiltered shadow and gate textures so
  // bright, fast-moving glows never change the sampling of the card print.
  const compact=ctx.canvas.width<=540;
  const {metal,small}=deckBack(plate);
  const shadow=plate('shadow',()=>contact(compact?2:1),compact),faces=new Map();
  const lights=palette.map((color,i)=>{
    const size=compact&&(i===4||i===5)?320:148;
    return plate('light'+i,()=>light(color,size),size);
  });
  // One shared turning surface per board, allocated before interacting.
  const lens=surface(432,600);
  function stock(level,count){
    const key=level*100+count;
    if(!faces.has(key))faces.set(key,printFace(front(level),count));
    return faces.get(key);
  }
  // Accumulate only the soft pools on a card-local surface. The camera,
  // sharp beams and all refracted detail stay at the original resolution.
  // Fold the opacity into each pass before additive saturation.
  const field=surface(224,312);
  const diffuse=field||ctx;
  function pools(){
    if(!field)return;
    field.setTransform(100,0,0,100,112,156);
    field.clearRect(-2,-2,4,4);
    field.globalCompositeOperation='lighter';
    field.globalAlpha=ctx.globalAlpha;
  }
  function projectPools(){
    if(!field)return;
    const a=ctx.globalAlpha;
    ctx.globalAlpha=1;
    // The soft field is already filtered. Keep the original sampler
    // for the fine detail that follows, including the moving crystal.
    const smooth=ctx.imageSmoothingEnabled;
    if(compact)ctx.imageSmoothingEnabled=false;
    ctx.drawImage(field.canvas,-1.12,-1.56,2.24,3.12);
    ctx.imageSmoothingEnabled=smooth;
    ctx.globalAlpha=a;
  }
  function glow(i,x,y,w,h,alpha,c=ctx){
    if(alpha<.003)return;
    const a=c.globalAlpha;c.globalAlpha=a*clamp(alpha);
    c.drawImage(lights[i],x-w,y-h,2*w,2*h);
    c.globalAlpha=a;
  }
  function star(x,y,r,level,alpha){
    glow(level,x,y,r*.52,r*.52,alpha*.68);
    glow(0,x,y,r,r*.02,alpha);
    glow(0,x,y,r*.022,r*.43,alpha);
  }
  // Light collects underneath the foil without revealing the printed side.
  // Directional pools follow the four corners of the compressed plate.
  function charge({x,y,w,level,tilt,t,alpha,steady=false}){
    if(alpha<.002)return;
    const a=steady?1:.42+.58*(1-Math.exp(-t*5));
    const color=['','#d5f0ff','#54ff61','#63ceff','#ffc864','#ffb4ff'][level];
    ctx.save();ctx.translate(x,y);ctx.rotate(tilt);ctx.scale(w,w);
    ctx.globalCompositeOperation='lighter';
    ctx.globalAlpha=clamp(alpha)*a;
    const base=ctx.globalAlpha;
    const pulse=.5+.5*Math.sin(5*t);
    const hues=level===5?[6,7,8,3]:level===4?[4,5,4,5]:[level,level,level,level];
    pools();
    for(let j=0;j<4;j++){
      const sx=j===0||j===3?-1:1, sy=j<2?-1:1;
      const d=.49+.15*a+.06*pulse;
      glow(hues[j],sx*.39,sy*.48,d,d*1.2,.78,diffuse);
      glow(hues[j],sx*.46,sy*.31,.28,.82,.74,diffuse);
      glow(hues[j],sx*.21,sy*.65,.51,.28,.9,diffuse);
    }
    projectPools();
    const ribbon=level===5?['#67faff','#bd8cff','#ff9fdd','#fff3ac','#7cfbef']:[color,'#fff',color];
    const light=ramp(ctx,-.38,-.7,.41,.7,...ribbon);
    round(ctx,-.496,-.692,.992,1.384,.106);
    ctx.strokeStyle=light;ctx.lineWidth=.018;ctx.stroke();
    ctx.save();
    ctx.setLineDash([.68,1.614]);
    ctx.lineDashOffset=-t*1.21;
    ctx.lineWidth=.009;ctx.strokeStyle='#fff';ctx.stroke();
    ctx.restore();
    if(!steady){
      const n=8+level*4;
      for(let j=0;j<n;j++){
        const angle=j*2.4+t*.23,k=(j*.618+t*(.38+.08*(j%5)))%1;
        const fade=Math.sin(k*pi);
        const r=.53+.47*(1-k)**2;
        const px=Math.cos(angle)*r,py=Math.sin(angle)*r*1.38;
        ctx.globalAlpha=base*fade;
        glow(hues[j%4],px,py,.012+fade*.027,.018+fade*.027,.9);
      }
      for(const s of [-1,1])star(s*(pulse-.5)*.75,s*.7,.35+.31*a,level,.8);
    }
    ctx.restore();
  }

  // The green waterline on the print opens into a wider gate. Its two
  // edges refract in opposite directions, meeting the hit on the front.
  function gate(age,face,amount,pair){
    const u=clamp(age/face),surge=amount*(.68+.32*Math.cos((age-face)*7));
    const r=pair?298:216, h=pair?244:298;
    ctx.save();ctx.translate(270,448);
    ctx.globalCompositeOperation='lighter';ctx.globalAlpha=amount;
    if(compact)ctx.imageSmoothingEnabled=false;
    for(const dir of [-1,1]){
      const y=dir*h*(1.06-.14*u);
      glow(5,0,y,314,248,.39);
      glow(4,0,y,144,70,surge*.49);
      star(0,y,117,4,surge*.73);
      ctx.save();ctx.scale(dir,1);
      // Bright cut, darker return, then a hairline of gold on the edge.
      ctx.strokeStyle=ramp(ctx,0,y,0,-y,'#fff7a6','#2bf59455','#4efaae','#ffc36680','#009768');
      for(let i=0;i<3;i++){
        const v=r+i*(5+u*9);
        ctx.beginPath();ctx.moveTo(0,y-31*dir);ctx.lineTo(v,0);ctx.lineTo(0,-y+31*dir);
        ctx.lineWidth=i===0?4.8:1.4;
        ctx.globalAlpha=amount*(i===0?.32:.86);ctx.stroke();
      }
      ctx.restore();
    }
    const level=pair?155:211;
    glow(5,0,level,425,14,surge);
    for(let i=0;i<3;i++){
      const p=(age*1.13+i/3)%1;
      ctx.globalAlpha=amount*(1-p)*.85;
      ctx.beginPath();ctx.ellipse(0,level+48*p,58+284*p,4+26*p,0,0,tau);
      ctx.strokeStyle=i===1?'#f5da78':'#59ffc4';ctx.lineWidth=1.3;ctx.stroke();
    }
    ctx.restore();
  }

  function card({x,y,w,turn=0,tilt=0,sweep=0,level,count=1,alpha=1,press=0,world,energy=1}){
    if(alpha<.001||w<.2)return;
    const face=turn>.5;
    let src=face?stock(level,count):w<212?small:metal;
    const yaw=clamp(turn)*pi,sin=Math.sin(yaw),cos=Math.abs(Math.cos(yaw));
    const moving=face&&Number.isFinite(world)&&energy>.002&&cos>.1;
    const view=moving?Math.max(-1,Math.min(1,tilt*6-sin)):0;
    // Project the light and the image through *one* lens during the turn.
    // At rest draw directly, avoiding a large readback or a hidden redraw.
    if(moving&&sin>=.035){
      lens.clearRect(0,0,432,600);lens.drawImage(src,0,0);
      drawCrystal(lens,level,world,view,energy*clamp(2*cos),src);
      src=lens.canvas;
    }
    const side=face?-1:1,span=w*(1-.039*press);
    ctx.save();ctx.translate(x,y+press*3);ctx.rotate(tilt);ctx.scale(span,span);
    ctx.globalAlpha*=clamp(alpha);
    const opacity=ctx.globalAlpha,sw=.18+.82*cos;
    ctx.globalAlpha=opacity*(.72-.4*press)*cos*cos*(1-.74*clamp((span-248)/72));
    if(ctx.globalAlpha>=.002){
      const smooth=ctx.imageSmoothingEnabled;
      if(compact)ctx.imageSmoothingEnabled=false;
      ctx.drawImage(shadow,-.75*sw,-.91,1.5*sw,1.9);
      ctx.imageSmoothingEnabled=smooth;
    }
    ctx.globalAlpha=opacity;

    // A lens with a fixed 1380px focal length. Both sheet width and the
    // projected height vary with depth, including the instant seen edge on.
    const k=side*sin*span/1380,depth=side*.011*sin;
    const project=u=>(u*cos+depth)/(1+u*k);
    if(sin>.03){
      const edge=-side*.5,ex=project(edge),eh=(.692-.084*cos)/(1+edge*k);
      const a=ex-depth,b=.7/(1+edge*k);
      const rail=ramp(ctx,a,-b,a,b,'#5d5a5d','#fffef9','#969398','#28262b','#9a9baf','#efebeb','#423f42');
      ctx.fillStyle=rail;
      round(ctx,a-Math.abs(depth)-.004,-eh,Math.abs(depth)*2+.008,2*eh,.009);ctx.fill();
      if(cos<.28)glow(0,a,.84*(turn-.5),.043,.78,(1-cos/.28)*.73);
    }
    if(cos>.006){
      if(sin<.035){
        ctx.drawImage(src,-cos*.5,-.7,cos,1.4);
        if(moving){
          ctx.save();ctx.translate(-cos*.5,-.7);ctx.scale(cos/432,1.4/600);
          drawCrystal(ctx,level,world,view,energy,src);
          ctx.restore();
        }
      }
      else {
        // The outer bevel is one continuous projected curve. Scanlines of
        // matching depth slightly overscan it to avoid a stair-step silhouette.
        const point=(u,v)=>[project(u),v/(1+u*k)];
        ctx.save();ctx.beginPath();
        for(const s of [-1,1]){
          const top=point(-.4*s,.699*s);
          if(s<0)ctx.moveTo(...top);else ctx.lineTo(...top);
          ctx.lineTo(...point(.4*s,.699*s));
          ctx.quadraticCurveTo(...point(.499*s,.699*s),...point(.499*s,.6*s));
          ctx.lineTo(...point(.499*s,-.6*s));
          ctx.quadraticCurveTo(...point(.499*s,-.699*s),...point(.4*s,-.699*s));
        }
        ctx.closePath();ctx.clip();
        ctx.fillStyle='#57565d';ctx.fill();
        // In the compact raster the projected edge occupies only a few
        // pixels. Avoid redrawing many overlapping subpixel columns.
        const strips=compact ? Math.min(24,Math.ceil(6+span*sin/22))
          : Math.min(32,Math.ceil(7+span*sin/12));
        for(let j=0;j<strips;j++){
          const u=j/strips-.5,v=(j+1)/strips-.5;
          const start=project(u),end=project(v),h=(1.4+1.65*Math.abs(k)/strips)/(1+k*(u+v)*.5);
          const overlap=j===strips-1?0:Math.min(.72/span,(end-start)*.2);
          ctx.drawImage(src,j*src.width/strips,0,src.width/strips,src.height,start,-h*.5,end-start+overlap,h);
        }
        ctx.lineWidth=.008;ctx.strokeStyle=ramp(ctx,0,-.7,0,.7,'#efede8','#656369','#8b8e9f','#f9f5fc');ctx.stroke();
        ctx.restore();
      }
      // Keep the sparse, travelling softbox below the contrast of printed ink.
      if(cos>.15&&(sin>.03||sweep>.04&&sweep<.96)){
        ctx.save();ctx.translate(depth,0);ctx.scale(cos,1);
        round(ctx,-.499,-.691,.998,1.382,.106);
        if(sin>.03){
          ctx.fillStyle='#000317';ctx.globalAlpha=opacity*.38*sin*sin;
          ctx.fill();
        }
        const beam=sin>.03?.46*sin*side:sweep*2.12-1.06;
        ctx.globalAlpha=opacity*(sin>.03?.39*sin:face?.13:.068);
        ctx.fillStyle=ramp(ctx,beam-.25,-.11,beam+.25,.11,'#fff0','#e3fbff45','#fff','#e2f5ff27','#fff0');
        ctx.fill();ctx.restore();
      }
    }
    ctx.restore();
  }

  function halo({x,y,w,level,age,duration,alpha=1}){
    if(alpha<=.001||age<0||level<1||level>4||w<1)return;
    ctx.save();ctx.translate(x,y);ctx.scale(w,w);
    ctx.globalAlpha*=clamp(alpha);ctx.globalCompositeOperation='lighter';
    const a=ctx.globalAlpha,t=clamp(age/duration);
    // Gather the off-axis reflections along the edge as it turns.
    const beat=Math.sin(t*pi),r=.84+.27*beat,fold=1-.91*beat**3;
    pools();
    glow(level,0,0,r,1.36*r,.73,diffuse);
    for(const s of [-1,1]){
      glow(level,.46*s*fold,-.26*s,.38,.81,.57,diffuse);
      glow(level,.16*s*fold,.62*s,.48,.28,.53*fold,diffuse);
    }
    if(level===4)glow(5,0,0,.83,1.27,.43,diffuse);
    projectPools();
    if(level===1){
      star(.88*t-.43,-.7,.49,1,beat);
    }else if(level===2){
      for(const p of [t,t-.19]){
        if(p<0||p>.8)continue;
        ctx.globalAlpha=a*(1-p/.8);
        ctx.lineWidth=.009;ctx.strokeStyle='#9dff94';
        ctx.beginPath();ctx.arc(0,0,.5+p*.68,0,tau);ctx.stroke();
      }
    }else if(level===3){
      ctx.rotate(-.37+.48*t);
      ctx.strokeStyle=ramp(ctx,-.92,0,.92,0,'#74f6ff','#209aff14','#eeffff','#78baff12','#82e5ff');
      ctx.lineWidth=.009;ctx.beginPath();ctx.ellipse(0,0,.847,.57,0,0,tau);ctx.stroke();
      for(let i=0;i<17;i++){
        const p=(i*.618)%1,r=.45+(.36+.44*p)*Math.sqrt(t);
        ctx.save();ctx.rotate(i*2.4+t*.54);ctx.translate(r,0);ctx.rotate(i+.98*t);
        ctx.globalAlpha=a*(.24+.76*beat);
        ctx.fillStyle=i%2?'#a6fbff':'#5baeff';
        ctx.beginPath();ctx.moveTo(-.015,0);ctx.lineTo(.016,.016);ctx.lineTo(.03,.038+.096*p);ctx.closePath();ctx.fill();
        ctx.restore();
      }
      star(.842,0,.45,3,1);star(-.842,0,.37,3,.86);
    }else{
      if(compact)ctx.imageSmoothingEnabled=false;
      const wave=clamp((t-.18)/.76);
      const rays=(1-wave)*.64;
      for(let i=0;i<36;i++){
        const phase=t*.4+i*2.4,drift=(i*.618034)%1;
        const d=.43+wave*(.29+drift*.54),p=Math.cos(phase),q=Math.sin(phase);
        if(rays>=.003){
          ctx.save();ctx.rotate(phase);
          glow(i%4?4:5,d,0,.32+drift*.21,.004+.012*drift,rays);
          ctx.restore();
        }
        glow(i%3?4:0,p*d,q*d,.015,.015,.82*beat);
      }
      const radius=.44+.75*wave;
      ctx.strokeStyle='#ffeb99';ctx.globalAlpha=a*(1-wave)*.5;
      ctx.beginPath();ctx.arc(0,0,radius,0,tau);ctx.lineWidth=.008;ctx.stroke();
      ctx.globalAlpha=a;
      for(const s of [-1,1])star(s*.487*fold,s*(t-.5),.54,4,.74);
    }
    ctx.restore();
  }

  function link(x1,y1,x2,y2,age,alpha=1){
    const dx=x2-x1,dy=y2-y1,w=Math.hypot(dx,dy);
    if(w<1||alpha<.001||age<0)return;
    ctx.save();ctx.translate(x1,y1);ctx.rotate(Math.atan2(dy,dx));
    ctx.globalAlpha*=clamp(alpha);ctx.globalCompositeOperation='lighter';
    const e=clamp(age/.39),p=1-(1-e)**3,mid=p*w;
    glow(4,mid*.5,0,mid*.53,26,.66);
    const seam=ramp(ctx,0,0,w,0,'#37fda7','#ffbf51','#fffae6','#ffbc4d','#58f297');
    for(let i=0;i<4;i++){
      const h=11*Math.sin(age*5+i*pi*.5);
      ctx.strokeStyle=seam;ctx.lineWidth=i===0?2.1:.72;
      ctx.beginPath();ctx.moveTo(0,0);
      ctx.bezierCurveTo(mid*.29,h,mid*.67,-h,mid,0);ctx.stroke();
    }
    star(mid,0,57,4,1);ctx.restore();
  }

  function dispose(){
    // Quantity overlays are private copies. The single-card faces belong
    // to the player's shared print cache and must survive a quick replay.
    for(const [key,face] of faces)if(key%100>1)face.width=face.height=1;
    faces.clear();
    if(field)field.canvas.width=field.canvas.height=1;
    lens.canvas.width=lens.canvas.height=1;
  }
  return {stock,card,gate,halo,charge,link,dispose};
}
