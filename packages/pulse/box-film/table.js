import {manualBeats} from './deal.js';
import {createDeckArt,deckBack} from './deck-art.js';
import {createSpectrum,tabletop} from './spectrum.js';

const clamp=n=>Math.min(1,Math.max(0,n));
const mix=(a,b,t)=>a+(b-a)*t;
function smooth(n,a,b) {
  if(a===Infinity)return 0;
  const u=clamp((n-a)/(b-a));
  return u*u*(3-2*u);
}
const bump=(t,a,b)=>Math.sin(Math.PI*clamp((t-a)/(b-a)))**2;

// One bounded set of immutable art across adjacent reveals. A new finish
// replaces the last one. Faces, quantities and moving lenses stay per board.
const plates=new Map();
function plate(key,paint,version) {
  const last=plates.get(key);
  if(last && last.version===version)return last.sheet;
  if(last){
    last.sheet.width=last.sheet.height=1;
    plates.delete(key);
  }
  const sheet=paint();
  plates.set(key,{version,sheet});
  return sheet;
}
export function releaseTablePrints(){
  for(const {sheet} of plates.values())sheet.width=sheet.height=1;
  plates.clear();
}
// Split the two large, independent raster jobs across tasks during decode.
export function warmTable(tier,width) {
  return [()=>deckBack(plate),()=>tabletop(plate,tier,width)];
}

// Slowly crossing edge-on makes the silhouette readable before the foil appears.
function rotation(t,start,end) {
  const u=clamp((t-start)/(end-start))*2-1;
  return .5+.5*Math.sign(u)*Math.abs(u)**1.38*(2.38-1.38*Math.abs(u));
}

export function tableScene(ctx,board,targets,front,reduced,bounds,tier,backing) {
  const ink=createDeckArt(ctx,front,plate),light=createSpectrum(ctx,tier,plate,backing);
  const {slots,start}=board;
  const hero=slots.find(v=>v.level===5);
  const leaves=[];
  for(const target of targets) {
    let copy=0;
    for(const slot of slots.filter(s=>s.level===target.id)){
      for(let i=0;i<slot.count;i++){
        leaves.push({slot,target,index:copy++,phase:(i*2.4+slot.x)*1.1});
      }
    }
  }
  // Render the frozen result before playback. The moving coins pass in front
  // and behind this layer without re-projecting 33 tickets on each frame.
  const still=document.createElement('canvas');
  still.width=ctx.canvas.width;
  still.height=Math.ceil(still.width*.59);
  const stock=still.getContext('2d');
  stock.scale(still.width/540,still.width/540);
  stock.translate(0,-211);
  function print(c,id,x,y,w,r,shade) {
    c.save();c.translate(x,y);c.rotate(r);
    const h=w*1.4;
    c.drawImage(front(id),-w/2,-h/2,w,h);
    if(shade){
      c.fillStyle='#06112080';c.beginPath();c.roundRect(-w/2,-h/2,w,h,w*.098);c.fill();
      c.lineWidth=.86;c.strokeStyle='#d7f5ef81';c.stroke();
    }
    c.restore();
  }
  function gather(t) {
    for(let i=leaves.length-1;i>=0;--i){
      const {slot,target,index,phase}=leaves[i];
      const u=smooth(t,.004*(index%9),.64+.009*(index%8));
      const depth=index/Math.max(1,target.n-1);
      const curve=Math.sin(Math.PI*u),fan=curve*curve;
      const bend=depth*target.lift;
      const x=mix(slot.x,target.x+bend*.14,u)+Math.sin(phase)*fan*(44+depth*52);
      const y=mix(slot.y,target.y-bend,u)-curve*(37+71*depth)+Math.cos(phase)*fan*65;
      const w=mix(slot.w,target.w,u)*(1-.39*fan);
      print(t===Infinity?stock:ctx,target.id,x,y,w,target.roll*u+.3*curve*Math.cos(phase),index>0 && u>.57);
    }
  }
  gather(Infinity);
  // Preallocate exactly the surfaces used by the live scene. Rendering
  // a complete offscreen T5 here also rasterised invisible moving effects.
  for(const slot of slots)ink.stock(slot.level,slot.count);
  light.prepare(bounds,hero && !reduced);

  function backdrop(time) {
    light.table({time,...bounds,settled:time>=start-.26,opening:bump(time,start-1.24,start-.26)});
  }
  function draw(time,touch,backLayer) {
    const now=reduced?0:time;
    const surface=reduced?1:smooth(time,start-.72,start-.26);
    if(!surface)return 0;
    const t=hero?time-hero.at:-Infinity;
    const release=hero?.release??(board.hold?Infinity:hero?.end-.38);
    const rise=t>=0&&!reduced?smooth(t,.04,.76)*(1-smooth(time,release,release+.38)):0;
    const heroActive=rise>.001;
    if(reduced || (time>=start-.26 && !(t>=.25 && time<=release)))backdrop(now);
    backLayer?.();
    const since=time-board.finish;
    if(since>=.73 || (reduced && since>=0)) {
      ctx.drawImage(still,0,211,540,540*still.height/still.width);
      return 0;
    }
    if(since>=0) {
      gather(since);
      return 0;
    }
    const second=board.shots.find(s=>s.twin && time>=s.at && time<s.end);
    const link=second&&!reduced?bump(time-second.at,.16,second.beat[2]):0;
    const lifting=board.shots.find(s=>s.level===4&&time>=s.at&&time<s.end);
    // Let the viewer see the city face-on before putting it back. In a
    // pair, preserve left-to-right order even with shuffled card positions.
    const liftAge=lifting?time-lifting.at:0;
    const focus=lifting&&!reduced?smooth(liftAge,.04,lifting.beat[1]-.16)
      *(1-smooth(liftAge,lifting.beat[2]-.32,lifting.beat[2])):0;
    const first=second?.twin;
    const left=first&&(first.x<second.x||first.x===second.x&&first.y<second.y)?first:second;
    const focusX=s=>!second?270:s===left?146:394;
    const held=touch?.slot;
    const active=held||board.shots.find(s=>s.grip && time>=s.at && time<s.at+.26);
    const shade=active ? (held?1:1-smooth(time,active.at,active.at+.26))*.32:0;
    if(focus||shade) {
      ctx.fillStyle='rgba(0,5,8,'+Math.max(shade,focus*.48)+')';
      ctx.fillRect(0,bounds.top,540,bounds.bottom-bounds.top);
    }
    if(active&&!reduced){
      const clock=time-(held?touch:active.grip).since;
      light.anticipation(active.level,clock,shade*3*smooth(clock,.04,.62));
    }
    if(focus>0)ink.gate(liftAge,lifting.beat[1],focus,!!second);
    const dim=1-smooth(rise,0,.76);
    if(link) {
      const a=second.twin;
      const ax=mix(a.x,focusX(a),focus),ay=mix(a.y,448,focus);
      ink.link(ax,ay,mix(second.x,focusX(second),focus),mix(second.y,448,focus),time-second.at,link);
      ink.halo({x:ax,y:ay,w:mix(a.w,228,focus),level:4,alpha:link,age:time-second.at,duration:second.beat[2]});
    }
    function card(slot,i) {
      if(!dim && slot!==hero)return;
      const {level,count}=slot,age=time-slot.at;
      const reveal=age>=0;
      const [begin,end,duration]=slot.beat||manualBeats[level];
      const appear=reduced?1:clamp((time-start+.687-i*.043)/.515);
      const expand=1-(1-appear)**3;
      const grip=held===slot?touch:slot.grip;
      const heldFor=grip?Math.max(0,Math.min(time,slot.at)-grip.since):0;
      const charged=grip?1-smooth(age,0,level===5?.42:.23):0;
      const pressure=reduced?0:charged*(.49+.51*smooth(heldFor,0,.17));
      const bend=grip&&!reduced?grip.tilt*charged:0;
      const active=!reduced&&reveal&&age<duration;
      const bloom=active?bump(age,0,duration):0;
      const turn=reveal?(reduced?1:rotation(age,begin,end)):0;
      const motion=(1-smooth(time-board.finish,-.12,0));
      const drift=reduced?0:Math.sin(now*1.74+i*1.12)*2.6*motion;
      const isHero=slot===hero;
      const approach=slot===lifting||slot===first?focus:0;
      const zoom=(isHero?rise:approach);
      const x=mix(mix(270,slot.x,expand),isHero?270:focusX(slot),zoom);
      const y=mix(mix(429,slot.y,expand)+drift-51*bump(appear,0,1),448,zoom)
        -pressure*smooth(heldFor,.07,.48)*8
        -(isHero?5*bump(age,2.3,3.03):bloom*11);
      const w=mix(slot.w*(.31+.69*expand),isHero?364:second?228:314,zoom)
        *(1+.087*pressure*smooth(heldFor,.07,.55)+(.046*bump(appear,.54,1))+(isHero?.045*bump(age,2.24,2.78):level===4?.032*bump(age,end-.07,end+.2):.082*bloom));
      const tilt=(1-expand)*(i-2)*.46+bend+.004*drift+(isHero?-.041*bump(age,.21,1.84):.025*bloom)
        +(second&&approach?(slot===left?-1:1)*.046*approach:0);
      const sweep=reduced?1:charged?(time*1.1)%1:reveal?smooth(age,end-.08,end+.49):(.5+.5*Math.sin(.81*time+i*.32));
      const press=grip?pressure:active?.78*bump(age,0,level===5?.26:.096):0;
      const alpha=surface*smooth(appear,0,.29)*(isHero?1:dim)*(1-(approach?0:focus*.97))*(held===slot?1:1-shade);
      if(!alpha)return;
      const p={x,y,w,age,level,alpha,duration};
      if(charged)ink.charge({...p,tilt,t:reduced?0:time-grip.since,alpha:charged,steady:reduced});
      if(isHero && heroActive){
        // Only the opaque core can hide light. For the large, unpressed
        // card, tighten the inset at rest and follow the narrower side
        // through the turn. Leave room for the bevel and perspective.
        const square=turn===0 || turn===1;
        const opaque=alpha===1 && Math.abs(tilt)<.08;
        let cover=0;
        if(opaque && !press && w>=320 && Math.abs(tilt)<.055){
          cover=square ? .425 : Math.max(0,.42*Math.abs(Math.cos(Math.PI*turn))-.095);
        }else if(opaque && square)cover=.39;
        light.behind({...p,...bounds,cover,alpha:1-smooth(time,release,release+.38)});
      }
      else if(active && level<5)ink.halo({...p,alpha:1-smooth(age,duration*.64,duration)});
      // The chamber comes into view just before the face is square. Once
      // the hero covers the board, hidden cards do not repaint their worlds.
      const world=!reduced&&turn>.5&&alpha>.055?age-end:undefined;
      const energy=motion*(level>=4?1:1-.76*smooth(age,end,end+.66));
      ink.card({...p,count,turn,tilt,sweep,press,world,energy});
      if(isHero && heroActive)light.above({...p,alpha:1-smooth(time,release,release+.38)});
    }
    const over=heroActive?hero:held||lifting||active;
    for(let i=0;i<slots.length;i++)if(slots[i]!==over&&slots[i]!==first)card(slots[i],i);
    if(first&&first!==over)card(first,slots.indexOf(first));
    if(over)card(over,slots.indexOf(over));
    return rise*smooth(t,.32,1.26);
  }
  return {draw,backdrop,dispose(){
    ink.dispose();light.dispose();still.width=still.height=1;
  }};
}
