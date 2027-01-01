// Original A9 optical plates. All motion is sampled from scene time so a
// paused frame, a slower device and the standard video use the same light.
const TAU = Math.PI * 2;
const {sin, cos} = Math;
function smooth(t, a, b) {
  const n = Math.min(1, Math.max(0, (t-a)/(b-a)));
  return n*n*(3-2*n);
}
function stops(gradient, list) {
  for (const [p, color] of list) gradient.addColorStop(p, color);
  return gradient;
}
function surface(w, h=w, alpha=true) {
  const canvas = document.createElement('canvas');
  canvas.width=w;
  canvas.height=h;
  return canvas.getContext('2d',{alpha});
}

// Nine brushed sectors share one light source. Their finish comes from the
// realm's casing, never from a hidden reward. Rasterise the machining once.
const chamber=['#ffac70','#7bcaff','#ffce65','#4dffb3'];
function trayPlate(tier,width,previous) {
  const height=Math.ceil(1408*width/540),tone=chamber[tier];
  const c=previous?previous.getContext('2d'):surface(width,height,false);
  if(previous){previous.width=width;previous.height=height}
  c.scale(width/540,width/540);c.translate(270,704);
  const radial=(x,y,r,stopsList)=>{
    c.fillStyle=stops(c.createRadialGradient(x,y,0,x,y,r),stopsList);
    c.fillRect(x-r,y-r,2*r,2*r);
  };
  c.fillStyle='#020709'; c.fillRect(-270,-704,540,1408);
  radial(-100,-223,560,[[0,'#143136'],[.42,'#0c1d22'],[1,'#08131c00']]);
  radial(95,123,560,[[0,'#163e38'],[.58,'#0c1d24'],[1,'#050e1700']]);
  radial(-42,-310,455,[[0,tone+'41'],[.73,tone+'09'],[1,tone+'00']]);
  // A folded curtain of light disappearing into the chamber. The two
  // lobes are deliberately asymmetric so the top reads as depth, not a HUD.
  c.save();c.globalCompositeOperation='lighter';
  for(const k of [-1,1]){
    c.save();c.scale(k,k);c.rotate(k===1?-.09:.14);
    c.strokeStyle=stops(c.createLinearGradient(-265,-220,245,-289),[
      [0,'#5fffff04'],[.24,tone+'dc'],[.5,'#60ffcd08'],[.81,tone+'39'],[1,'#57d3f200']]);
    for(let i=0;i<104;i++){
      const u=i/104;
      c.lineWidth=i%12?.88:1.46;c.globalAlpha=(.13+.49*(1-u)**2)*(k>0?1:.62);
      c.beginPath();c.moveTo(-388,-109-u*70);
      c.bezierCurveTo(-204,-228-u*312,-42+50*u,-404+u*75,372,-301-210*u);c.stroke();
    }
    c.restore();
  }
  let s=8721;const dice=()=>((s=(Math.imul(s,1664525)+1013904223)>>>0)/4294967296);
  for(let i=0;i<680;i++){
    const x=dice()*540-270,y=dice()*1200-600,r=dice()**5*1.13+.32;
    c.globalAlpha=(.1+dice()*.7)*(1-smooth(Math.abs(y),400,595));
    c.fillStyle=i%7?'#d3ffff':tone;c.fillRect(x,y,r,r);
  }
  c.restore();
  // The face of the iris sits under the cards. Alternating flats and hairline
  // bevels catch the light of the same diagonal softbox.
  const metal=stops(c.createLinearGradient(-235,-209,229,223),[
    [0,'#263338'],[.067,'#95b4b1'],[.116,'#3a5356'],[.26,'#091014'],
    [.48,'#283436'],[.58,'#55666b'],[.69,'#243434'],[.78,'#10171c'],[.905,'#496568'],[1,'#dae5dc']
  ]);
  function ring(r,line,stroke,start=0,end=TAU){
    c.lineWidth=line;c.strokeStyle=stroke;c.beginPath();c.arc(0,0,r,start,end);c.stroke();
  }
  radial(0,0,344,[[0,'#02070a'],[.83,'#061114'],[.9,'#020709ef'],[1,'#0000']]);
  ring(310,1.1,metal);ring(303,6,'#020609');ring(303,.6,tone+'42');
  ring(296,2,metal);ring(289,11,'#020709');ring(280,3.2,metal);
  ring(276,1.4,'#070b0e');ring(269,12,'#131d22');
  const sector=TAU/9;
  for(let i=0;i<9;i++){
    const a=-TAU/4+i*sector;
    ring(269,11.6,metal,a+.034,a+sector-.034);
    ring(269,9.6,'#0b161be0',a+.034,a+sector-.034);
    ring(273,.66,tone+'79',a+.039,a+sector-.061);
    ring(269,2.4,tone+'be',a-.018,a+.018);
    ring(258,1.1,metal,a+.033,a+sector-.033);
    ring(242,2.2,metal,a+.025,a+sector-.025);
    c.save();c.rotate(a);
    for(let j=0;j<20;j++){
      c.rotate(sector/20);c.fillStyle=j%5===4?tone+'8c':'#a6bdc44d';
      c.fillRect(286,-.6,j%5===4?7:3,1.2);
    }
    c.beginPath();c.arc(0,0,239,0,sector);
    c.bezierCurveTo(97,183,10,95,0,0);
    c.quadraticCurveTo(94,97,239,0);c.closePath();
    c.fillStyle=stops(c.createLinearGradient(193,154,156,24),[[0,'#03080c'],[.38,'#07161b'],[1,'#172a2d']]);
    c.fill();c.lineWidth=.92;c.strokeStyle='#34504d88';c.stroke();
    c.restore();
  }
  radial(0,0,250,[[0,'#02090c'],[.43,'#030a0ddc'],[.91,'#04121172'],[1,'#020b0d00']]);
  radial(0,0,286,[[0,tone+'25'],[.71,tone+'00'],[.828,tone+'07'],[.838,tone+'3a'],[1,tone+'00']]);
  for(const dir of [-1,1]){
    const x=dir*150,y=dir*215;
    radial(x,y,163,[[0,tone+'30'],[.25,tone+'19'],[1,tone+'00']]);
  }
  const tile=surface(96), pixels=tile.createImageData(96,96);
  for(let i=0;i<pixels.data.length;i+=4){
    pixels.data[i]=pixels.data[i+1]=pixels.data[i+2]=dice()*255;
    pixels.data[i+3]=6;
  }
  tile.putImageData(pixels,0,0);
  c.fillStyle=c.createPattern(tile.canvas,'repeat');c.fillRect(-270,-704,540,1408);
  c.fillStyle='#020709';tile.canvas.width=tile.canvas.height=1;
  return c.canvas;
}
// Angular facets. Broad, pearly cones and tight lines move independently.
// Their edges fade to zero before the boundary, including on tall displays.
function facets(detail) {
  const size=detail?524:344, r=size/2, c=surface(size);
  c.translate(r,r);
  const colors=['#50d9ff','#ff78e4','#ffbc61','#9464ff','#38c8ff','#ffd086','#a084ff','#60c1ff'];
  if(!detail){
    const light=c.createRadialGradient(0,0,0,0,0,r);
    c.fillStyle=stops(light,[[0,'#f8f6ff'],[.27,'#ffe7cfc0'],[.52,'#8d87cf64'],[.92,'#42357700']]);
    c.fillRect(-r,-r,size,size);
  }
  c.globalCompositeOperation='lighter';
  // Symmetric cones of dispersion with a different falloff on either side.
  for(let i=0;i<8;i++){
    c.save();
    c.rotate(i*TAU/8+.18*sin(i*3.83)+.08*cos(i*9.1));
    const color=colors[i], span=detail ? .16 : .34;
    const fan=c.createLinearGradient(0,-r*span,0,r*span);
    c.fillStyle=stops(fan,[[0,color+'00'],[.25,color+'14'],[.48,color+(detail?'75':'83')],
      [.51,detail?'#fff7d9b8':color+'98'],[.6,color+'45'],[1,color+'00']]);
    if(!detail)c.fillRect(0,-r*span,r,2*r*span);
    else{
      c.beginPath();c.moveTo(0,0);c.lineTo(r,-r*span);c.lineTo(r,r*span);c.closePath();c.fill();
    }
    if(detail){
      for(let j=0;j<7;j++){
        const s=sin(13*i+2.4*j);
        c.save();c.rotate(.22*s);
        const width=j===0 ? .002 : .003+.013*(.5+.5*sin(i+j*4));
        c.fillStyle=j===0?'#fff8da74':color+(j%2?'12':'28');
        c.beginPath();c.moveTo(0,0);c.lineTo(r,-r*width);c.lineTo(r,r*width);c.closePath();c.fill();
        c.restore();
      }
    }
    c.restore();
  }
  c.globalCompositeOperation='destination-in';
  c.fillStyle=stops(c.createRadialGradient(0,0,0,0,0,r),[
    [0,'#ffff'],[.23,'#ffff'],[.44,'#fffe'],[.67,'#fff6'],[.85,'#fff2'],[1,'#fff0']
  ]);
  c.fillRect(-r,-r,size,size);
  return c.canvas;
}

// Sample a curved caustic once, across its width. The sharp ridge falls
// into broad coloured fringes, with no gaps between overlapping strokes.
function silkPlate(){
  const W=448,H=336,c=surface(W,H);
  const frame=c.createImageData(W,H), rgba=frame.data;
  const profile=new Float32Array(512);
  for(let i=0;i<profile.length;i++){
    const u=(i-256)/256;
    const band=(at,sharpness)=>Math.exp(-Math.abs(u-at)*sharpness);
    profile[i]=(.38*band(-.21,2.6)+.4*band(.02,8)+.51*band(.12,5)+
      .48*band(.17,68)+.23*band(-.41,12)+.09*band(-.6,72))*(1-smooth(Math.abs(u),.62,1));
  }
  for(let x=0;x<W;x++){
    const u=x/W, t=Math.sqrt(u), centre=.951-.625*Math.sqrt(u*(2-u))-.076*sin(6.7*u);
    const hw=.64*smooth(t,0,.83)+.045;
    const strength=smooth(t,0,.31)*(1-smooth(u,.71,1));
    const amber=1-smooth(u,.12,.35)+smooth(u,.53,.8);
    const cyan=smooth(u,.17,.48)*(1-smooth(u,.5,.67));
    const r=192+134*amber-142*cyan,g=78+75*amber+137*cyan,b=255-138*amber;
    for(let y=0;y<H;y++){
      const f=(y/H-centre)/hw;
      if(Math.abs(f)>=1)continue;
      const lum=profile[Math.floor(256+256*f)]*strength;
      const i=(y*W+x)*4;
      rgba[i]=r-88*f+58*lum;
      rgba[i+1]=g+86*f+82*lum;
      rgba[i+2]=b+70*f+45*lum;
      rgba[i+3]=255*lum*(1-smooth(Math.abs(y/H-.5),.4,.5));
    }
  }
  c.putImageData(frame,0,0);
  return c.canvas;
}

function fringePlate(){
  const c=surface(192,48);
  c.fillStyle=stops(c.createLinearGradient(0,0,0,48),[
    [0,'#865cff00'],[.32,'#7f32ff64'],[.44,'#50bbffff'],[.48,'#60ffe7'],
    [.53,'#fbff7e'],[.58,'#ff8859ef'],[.71,'#f064883d'],[1,'#ff757500']
  ]);
  c.fillRect(0,0,192,48);
  c.globalCompositeOperation='destination-in';
  c.fillStyle=stops(c.createLinearGradient(0,0,192,0),[[0,'#fff0'],[.4,'#ffff'],[.66,'#fff8'],[1,'#fff0']]);
  c.fillRect(0,0,192,48);
  return c.canvas;
}

function glintPlate() {
  const c=surface(192);
  c.translate(96,96);
  c.fillStyle=stops(c.createRadialGradient(0,0,0,0,0,96),[
    [0,'#fff'],[.06,'#fff5dded'],[.18,'#ffd9a884'],[.52,'#ffab8024'],[1,'#ff9e9500']
  ]);
  c.fillRect(-96,-96,192,192);
  c.globalCompositeOperation='lighter';
  for (let i=0;i<4;i++){
    c.rotate(Math.PI/4);
    const a=i%2===0?86:24;
    c.fillStyle=stops(c.createLinearGradient(-a,0,a,0),[[0,'#fff0'],[.5,i%2===0?'#fff8d369':'#fff2'],[1,'#fff0']]);
    c.beginPath();c.moveTo(-a,0);
    c.quadraticCurveTo(0,-.4,0,-1.7);c.lineTo(a,0);
    c.quadraticCurveTo(0,.4,0,1.7);c.fill();
  }
  return c.canvas;
}

// Only the angle changes on the two brushed highlights. Paint one arc
// at the original print density and rotate it around the dial on both sides.
function rimPlate(tone){
  const c=surface(84,504);
  c.scale(2,2);c.translate(-232,126);
  for(let j=0;j<3;j++){
    const r=269-j*5,len=.47-j*.13;
    c.beginPath();c.arc(0,0,r,-len,len);
    c.strokeStyle=stops(c.createLinearGradient(0,-r*len,0,r*len),[
      [0,tone+'00'],[.46,tone+'63'],[.5,'#fcffec'],[.54,tone+'9d'],[1,tone+'00']]);
    c.lineWidth=j===0?1.82:.62;c.stroke();
  }
  return c.canvas;
}

export function tabletop(plate,tier,width) {
  const sheet=plate('tray',()=>trayPlate(tier,width),tier+'/'+width);
  return sheet.width===1?trayPlate(tier,width,sheet):sheet;
}
export function createSpectrum(screen,tier,plate,backing) {
  const rim=plate('rim',()=>rimPlate(chamber[tier]),tier);
  let field,ambient,ambientTop,ambientBottom;
  let tray, broad, narrow, silk, glint, fringe;
  const width=screen.canvas.width;
  function prepare({top,bottom},hero){
    tray=tabletop(plate,tier,width);
    glint=plate('glint',glintPlate);
    if(!hero)return;
    const scale=width<600?2/5:8/15;
    field=surface(Math.ceil(540*scale),Math.ceil((bottom-top)*scale));
    if(!field)throw Error('Missing optical field');
  }
  // The opening needs the tray, but not the T5 optics. Warm their prints
  // after the first frames and also cover a seek straight into the light.
  function prepareOptics(){
    if(!field || broad)return;
    broad=plate('broad',()=>facets(false));
    narrow=plate('narrow',()=>facets(true));
    silk=plate('silk',silkPlate);
    fringe=plate('fringe',fringePlate);
  }
  function image(ctx,plate,x,y,w,h,opacity){
    if(opacity<=.001)return;
    ctx.globalAlpha=Math.min(opacity,1);
    ctx.drawImage(plate,x,y,w,h);
  }
  function table({time=0,top=0,bottom=960,opening=0,settled=false}){
    if(time>.3)prepareOptics();
    const ctx=screen;
    ctx.save();
    // Once the zoom ends, the device-aligned print replaces the large
    // opening texture. Restore the deterministic source only on resize,
    // context loss or replay. Never resample a previously filtered print.
    const fixed=settled && backing && backing(top,c=>{
      if(tray.width===1)trayPlate(tier,width,tray);
      c.fillStyle='#020709';c.fillRect(0,top,540,bottom-top);
      c.translate(270,432);
      c.drawImage(tray,-270,-704,540,tray.height*540/tray.width);
      tray.width=tray.height=1;
    });
    if(!fixed && tray.width===1)trayPlate(tier,width,tray);
    if(!fixed && (top < -272 || bottom > 1136)){
      ctx.fillStyle='#020709';ctx.fillRect(0,top,540,bottom-top);
    }
    ctx.translate(270,432);
    const zoom=1+opening*.046;
    ctx.scale(zoom,zoom);
    if(!fixed && !opening && screen.canvas.width===tray.width){
      // Once the lid is gone the tray is fixed. Blit opaque device pixels
      // without rescaling a full-screen print on every frame.
      ctx.save();
      const scale=tray.width/540, offset=(-272-top)*scale;
      ctx.scale(1/scale,1/scale);
      ctx.drawImage(tray,-tray.width/2,-704*scale+Math.round(offset)-offset);
      ctx.restore();
    }else if(!fixed)ctx.drawImage(tray,-270,-704,540,tray.height*540/tray.width);
    ctx.globalCompositeOperation='lighter';
    // A moving caustic travels along the machined rim, followed by its reflection.
    for(const k of [-1,1]){
      const a=k*1.57+.31*sin(.49*time)+.42*opening;
      ctx.save();ctx.rotate(a);
      ctx.drawImage(rim,232,-126,42,252);
      star(ctx,269,0,39+opening*30,.05,.64);
      ctx.restore();
    }
    // Dust is sparse and deterministic. No particle allocations while idle.
    ctx.fillStyle='#b1fff0';
    for(let i=0;i<39;i++){
      const y=550-((time*(7+i%9)+i*127.41)%1100);
      const x=244*sin(i*5.76)+12*sin(i+time*.73);
      ctx.globalAlpha=(.22+.21*cos(i*67+time*1.5))*(1-smooth(Math.abs(y),400,550));
      ctx.fillRect(x,y,1.4,1.4);
    }
    ctx.restore();
  }
  function anticipation(level,t,intensity) {
    // A T5 press wakes the rim. All other slots remain in the dark.
    if(level!==5||intensity<.001)return;
    const ctx=screen;
    ctx.save();ctx.translate(270,432);
    ctx.globalCompositeOperation='lighter';
    const g=ctx.createConicGradient(t*.66,0,0);
    const bands=['#47eaff','#bf94ff','#ffa6df','#ffc582','#8fffdc','#47eaff'];
    bands.forEach((v,i)=>g.addColorStop(i/5,v));
    ctx.strokeStyle=g;
    for(const [r,d,a] of [[271,34,.065],[271,14,.10],[269,2,.87],[258,1,.45],[296,1,.63]]){
      ctx.globalAlpha=intensity*a;
      ctx.lineWidth=d;ctx.beginPath();ctx.arc(0,0,r,0,TAU);ctx.stroke();
    }
    for(let i=0;i<9;i++){
      const angle=i*TAU/9+t*.78;
      star(ctx,269*cos(angle),269*sin(angle),28,-angle,intensity*.81);
    }
    ctx.restore();
  }
  function star(ctx,x,y,size,angle,alpha){
    if(alpha<=.001)return;
    ctx.save();ctx.translate(x,y);ctx.rotate(angle);
    image(ctx,glint,-size,-size,2*size,2*size,alpha);ctx.restore();
  }
  // The nine iris blades unfold into a cut-glass corona. The silhouette
  // contracts while the card is edge-on, then opens into a second wave.
  const color=['#95fffd','#c29eff','#ff9deb','#ffd694','#eefffe','#67bdff','#95fffd'];
  let ring;
  function corona(ctx,t,x,y,alpha) {
    const turn=smooth(t,.38,1.35), pinch=smooth(t,1.4,1.83);
    const release=smooth(t,2.01,2.47), settle=smooth(t,2.47,3.64);
    const burst=release*(1-settle);
    const visible=alpha*turn;
    if(visible<.003)return;
    const r=270-98*pinch+102*release+74*burst+10*sin(t*1.71);
    ctx.save();ctx.translate(x,y);ctx.rotate(turn*.56+.22*t+.91*release);
    ctx.globalCompositeOperation='lighter';
    if(!ring){
      ring=ctx.createConicGradient(.12,0,0);
      color.forEach((v,i)=>ring.addColorStop(i/6,v));
    }
    ctx.strokeStyle=ring;
    for(const d of [0,7,29]){
      ctx.globalAlpha=visible*(d===0?.66:.33);
      ctx.lineWidth=d===0?1.7:.86;
      ctx.beginPath();ctx.arc(0,0,r+d,0,TAU);ctx.stroke();
    }
    for(let i=0;i<9;i++){
      ctx.rotate(TAU/9);
      const peak=.6+.38*cos(i*1.7+t*2);
      const lift=53+34*peak+burst*92;
      ctx.save();ctx.translate(r,0);
      // Bevel, shadowed facet, lateral flash. Render at device resolution.
      ctx.fillStyle=color[i%6];
      ctx.globalAlpha=visible*(.12+.21*peak);
      ctx.beginPath();ctx.moveTo(-18,0);ctx.lineTo(lift,13);ctx.lineTo(8,31);ctx.closePath();ctx.fill();
      ctx.globalAlpha=visible*.46;ctx.fillStyle='#e9fcff';
      ctx.beginPath();ctx.moveTo(-18,0);ctx.lineTo(lift,13);ctx.lineTo(5,4);ctx.closePath();ctx.fill();
      ctx.globalAlpha=visible*.58;ctx.strokeStyle='#fbfaff';ctx.lineWidth=.94;
      ctx.beginPath();ctx.moveTo(3,27);ctx.lineTo(lift+23,13);ctx.lineTo(0,3);ctx.stroke();
      for(let k=0;k<5;k++){
        ctx.globalAlpha=visible*.45;
        ctx.fillRect(-15+k*4,-13,1,4+k*2);
      }
      star(ctx,0,0,19+38*peak,.18*t,visible*(.46+.38*peak));
      ctx.restore();
    }
    ctx.restore();
    // A short diffraction ring travels all the way out of the viewport.
    if(t>2.24 && t<3.14){
      const u=(t-2.24)/.9;
      ctx.save();ctx.translate(x,y);
      ctx.globalCompositeOperation='lighter';
      ctx.globalAlpha=alpha*(1-u)**2;
      for(let j=0;j<3;j++){
        ctx.strokeStyle=color[j];ctx.lineWidth=1.7+j*1.5;
        ctx.beginPath();ctx.arc(0,0,128+675*(1-(1-u)**2)-j*5,0,TAU);ctx.stroke();
      }
      ctx.restore();
    }
  }

  function scatter(ctx,t,x,y,alpha) {
    const launch=smooth(t,2.18,2.7), impact=launch*(1-smooth(t,2.74,3.63));
    const strength=alpha*smooth(t,.32,.95);
    if(strength<.001)return;
    ctx.save();ctx.globalCompositeOperation='lighter';
    const samples=screen.canvas.width<600?36:64;
    for(let i=0;i<samples;i++){
      const seed=i*.618033989%1, phase=i*2.39996;
      const a=phase+(.42-.15*launch)*t+seed*.34;
      const k=(seed+t*(.058+.026*(i%4)))%1;
      const hot=.43+.46*cos(4*t+i*7);
      const r=164+265*k+impact*(48+156*seed)-93*smooth(t,1.26,1.83)*(1-launch);
      const px=x+cos(a)*r,py=y+sin(a)*r*1.45;
      // Include the rotating glint as well as the shard.
      const reach=i%5===0 ? 70 : 8;
      if(px < -reach || px > 540+reach)continue;
      const power=strength*Math.sin(Math.PI*k);
      const sz=(i%7?.9:2.2)+seed*1.5+impact*1.3;
      ctx.globalAlpha=power*.87;
      ctx.fillStyle=i%2?'#c9fbff':'#fff2bf';
      ctx.beginPath();ctx.moveTo(px-sz,py);ctx.lineTo(px,py-2.7*sz);ctx.lineTo(px+sz,py);ctx.lineTo(px,py+sz*1.81);ctx.fill();
      if(i%5===0)star(ctx,px,py,12+hot*22+13*impact,phase+.37*t,power*(.45+hot*.58));
    }
    ctx.restore();
  }

  // At the thinnest point of the turn a dark sun eclipses the chamber.
  // The gold limb contracts to the eye of the printed nine as it faces up.
  function eclipse(t,x,y,w,alpha){
    if(t<=1.42||t>=2.29)return;
    const close=smooth(t,1.42,1.81), reveal=smooth(t,1.91,2.29);
    const r=w*(.37-.305*reveal), power=alpha*close*(1-reveal);
    const c=screen;
    c.save();c.translate(x+w*.019*reveal,y-w*.19*reveal);
    c.globalAlpha=power;
    const light=c.createRadialGradient(0,0,r*.93,0,0,2*r);
    c.fillStyle=stops(light,[[0,'#fffddd'],[.08,'#ffb756'],[.18,'#ff8c3560'],[.42,'#ffbc4d22'],[1,'#ffa65100']]);
    c.fillRect(-2*r,-2*r,4*r,4*r);
    const disc=c.createRadialGradient(0,0,r*.49,0,0,r);
    c.fillStyle=stops(disc,[[0,'#040612'],[.81,'#0a101e'],[.96,'#3e2e2a'],[1,'#ffefae']]);
    c.beginPath();c.arc(0,0,r,0,TAU);c.fill();
    c.globalCompositeOperation='lighter';
    const a=2.18+1.6*close+.82*reveal;
    star(c,r*cos(a),r*sin(a),r*1.24,-.12,power);
    c.restore();
  }

  function behind({age:t,x,y,w,cover=0,alpha=1,top=0,bottom=960}){
    if(alpha<=.001||t<=0)return;
    // Volumetric light contains no hard edges or glyphs. Composite this
    // layer once on a small sensor to bound overdraw at high pixel ratios.
    prepareOptics();
    const scale=screen.canvas.width<600 ? 2/5 : 8/15;
    const frame=Math.ceil((bottom-top)*scale);
    const width=Math.ceil(540*scale);
    if(field.canvas.height!==frame||field.canvas.width!==width){
      if(field.canvas.width!==width)field.canvas.width=width;
      if(field.canvas.height!==frame)field.canvas.height=frame;
    }
    field.setTransform(scale,0,0,scale,0,-top*scale);
    // Leave a generous margin around the bevel, rotation, pressure and
    // bilinear footprint. The full-resolution corona remains untouched.
    const radius=cover*w, half=cover>.4 ? .595*w : .55*w;
    if(cover){
      // Keep the cut inside the opaque area. Integral sensor coordinates
      // avoid a partial coverage mask on each pass through the light field.
      const l=Math.ceil((x-radius)*scale),r=Math.floor((x+radius)*scale);
      const a=Math.ceil((y-half-top)*scale),b=Math.floor((y+half-top)*scale);
      field.save();field.beginPath();
      field.rect(-4,top-4,548,bottom-top+8);
      if(r>l)field.rect(l/scale,top+a/scale,(r-l)/scale,(b-a)/scale);
      field.clip('evenodd');
    }
    light(field,t,x,y,w,top,bottom);
    if(cover)field.restore();
    screen.save();
    const power=screen.globalAlpha*alpha*smooth(t,0,.25);
    // On the compact raster, skip the fully hidden
    // centre during enlargement too. Use a fixed 32-pixel-aligned origin
    // at the right to keep the bilinear samples stable as the card moves.
    const right=416;
    if(cover && screen.canvas.width===540 && power>.001 && x+radius>=right && x-radius<270){
      const left=Math.ceil(x-radius);
      const a=Math.ceil(y-half-top),b=Math.floor(y+half-top);
      screen.globalAlpha=power;
      function part(left,offset,w,h){
        screen.save();screen.beginPath();screen.rect(left,top+offset,w,h);screen.clip();
        screen.drawImage(field.canvas,0,top,540,bottom-top);screen.restore();
      }
      part(0,-2,540,a+2);
      part(0,b,540,screen.canvas.height-b+2);
      part(0,a,left,b-a);
      part(right,a,540-right,b-a);
    }else image(screen,field.canvas,0,top,540,bottom-top,power);
    corona(screen,t,x,y,alpha*.84);
    scatter(screen,t,x,y,alpha);
    eclipse(t,x,y,w,alpha);
    screen.restore();
  }
  function light(ctx,t,x,y,w,top,bottom){
    const dawn=smooth(t,.24,.8), fill=smooth(t,.7,1.45);
    const open=smooth(t,2.18,2.52), wave=open*(1-smooth(t,2.5,3.32));
    ctx.save();
    ctx.globalAlpha=1;
    ctx.fillStyle='#060813';ctx.fillRect(0,top,540,bottom-top+3);
    // The optical field extends above and below the 9:16 film on tall phones.
    // A soft spill reaches the corners even when a narrow facet faces away.
    if(dawn>.001){
      if(!ambient || top!==ambientTop || bottom!==ambientBottom){
        ambientTop=top;ambientBottom=bottom;
        ambient=stops(ctx.createLinearGradient(0,top,0,bottom),
          [[0,'#352481'],[.16,'#43215c'],[.44,'#080f27'],[.74,'#12254b'],[1,'#08546c']]);
      }
      ctx.globalAlpha=dawn*(.86+.14*cos(t*1.24));ctx.fillStyle=ambient;
      ctx.fillRect(0,top,540,bottom-top+3);
      ctx.globalAlpha=1;
    }
    const pinch=smooth(t,1.46,1.82)*(1-smooth(t,1.92,2.28));
    if(dawn>.001){
      const lens=ctx.createRadialGradient(x,y,17,x,y,537+99*wave);
      ctx.fillStyle=stops(lens,[[0,'#fffeee'],[.22,'#ffb775aa'],[.42,'#b24bdd86'],[.61,'#4846cc78'],[.82,'#17c5d845'],[1,'#295fff00']]);
      ctx.globalAlpha=dawn*(.63+.34*wave)*(1-.93*pinch);ctx.fillRect(0,top,540,bottom-top+2);
    }
    if(dawn>.001){
      const scale=.66+.34*fill+.18*wave+.025*sin(t*1.79);
      const size=764*scale;
      ctx.translate(x,y);ctx.rotate(-.39+.33*fill+.2*sin(t*.76));
      ctx.globalCompositeOperation='lighter';
      image(ctx,broad,-size,-size,size*2,size*2,(.28*dawn+.14*fill-.11*open+.13*wave)*(1-.7*pinch));
      if(t>.4){
        ctx.rotate(.23-.27*fill-.27*open+.22*cos(1.2*t));
        image(ctx,narrow,-size,-size,size*2,size*2,(.26*smooth(t,.4,.8)+.24*fill+.12*wave-.14*open)*(1-.53*pinch));
      }
    }
    ctx.restore();
    if(dawn<.001)return;
    ctx.save();
    ctx.globalCompositeOperation='lighter';
    // Opposing colours take the long way around the aperture before the turn.
    for(const dir of [-1,1]){
      ctx.save();ctx.translate(x,y);
      ctx.rotate((dir===1?0:Math.PI)-.6+1.44*fill+.42*open+.12*sin(t*1.2));
      ctx.scale(1-.77*pinch,1);
      image(ctx,silk,-172,-585,810,489,dawn*(.56-.33*open));
      image(ctx,silk,-75,-450,611,331,dawn*(.32-.22*open));
      ctx.restore();
    }
    const sides=1-smooth(t,1.27,1.57)+smooth(t,2.15,2.42);
    // The folded prism lines up with the card edge at 1.85 s.
    const cut=smooth(t,1.37,1.78)*(1-smooth(t,1.92,2.32));
    if(cut>0){
      star(ctx,x,y,w*.84,0,cut*.59);
      ctx.save();
      ctx.translate(x,y);ctx.scale(.09,1.4);
      star(ctx,0,0,w*1.55,.7854,cut);
      ctx.restore();
    }
    for(let dir=-1;dir<=1;dir+=2){
      const X=x+dir*w*.46, Y=y+dir*w*.66;
      const fire=dawn*sides;
      star(ctx,X,Y,w*(.43+.21*wave),-.35+.2*dir*sin(t),fire*.66);
      star(ctx,x-dir*w*.43,Y,w*.54,.45,fire*(.46+.13*open));
      for(const angle of [-.98,.06,1.04]){
        const axis=angle+.086*sin(1.31*t+angle*4+dir);
        const radius=292+35*sin(1.98*t+angle*7+dir)+148*wave;
        ctx.save();ctx.translate(x,y);ctx.rotate(axis);
        ctx.scale(dir,dir);
        image(ctx,fringe,radius-97,-11,194,22,dawn*(.55+.19*sin(1.7*t+dir))*(1-.57*open));
        ctx.restore();
      }
      // Each corner fans into two caustics as the foil comes into view.
      if(t>1.54){
        const release=smooth(t,1.78,2.54);
        const sweep=1-release;
        ctx.save();ctx.translate(X,Y);
        ctx.rotate((dir===1?Math.PI:0)+.16*sweep+.12*sin(.96*t+dir));
        const height=363+16*dir+42*wave;
        image(ctx,silk,-10,-height+20,550+44*dir,height,release*.78);
        ctx.rotate(-.61-.22*sweep+.093*cos(1.1*t+dir));
        image(ctx,silk,-11,-290,436+dir*67,308,release*.68);
        ctx.restore();
        ctx.save();
        ctx.translate(x+dir*23,y-dir*61);
        ctx.rotate((dir===1?0:Math.PI)-.19+.19*cos(.83*t-dir));
        image(ctx,silk,0,-145,363,159,release*.77);
        ctx.restore();
      }
    }
    ctx.restore();
  }
  // Corner glints stay at the actual display resolution.
  function above({age:t,x,y,w,alpha=1}){
    const ctx=screen;
    const dawn=smooth(t,.23,.61);
    if(alpha<=.001||dawn<.001)return;
    ctx.save();
    const base=ctx.globalAlpha*alpha*dawn;
    ctx.globalCompositeOperation='lighter';
    const uptake=1-smooth(t,1.24,1.52), settle=smooth(t,2.22,2.4);
    const blow=settle*(1-smooth(t,2.4,3.04));
    for(let dir=-1;dir<=1;dir+=2){
      const glow=(.76+.2*sin(3.2*t+dir))*(uptake+settle)+.24*blow;
      star(ctx,x+dir*w*.469,y+dir*w*.673,w*(.23+.09*blow),-.5+.2*sin(t*.93),base*glow);
    }
    ctx.restore();
  }
  function dispose(){
    if(field)field.canvas.width=field.canvas.height=1;
    tray=broad=narrow=silk=glint=fringe=field=null;
  }
  return {prepare,table,anticipation,behind,above,dispose};
}
