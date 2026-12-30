// A card on the table represents a disjoint part of an already checked receipt.
// Presentation order is the only variable. Never draw new awards here.
export function deal(inventory, random = Math.random) {
  const piles = [];
  for (const [id,n] of inventory) {
    const level = Number(id);
    if (level >= 4) {
      for (let i=0; i<n; ++i) piles.push({level,count:1});
    } else piles.push({level,count:n});
  }
  while (piles.length < 5) {
    const big = piles.reduce((a,b)=>a.count>=b.count?a:b);
    if (big.count===1) break;
    const count = Math.floor(big.count/2);
    big.count -= count;
    piles.push({level:big.level,count});
  }
  for (let i=piles.length-1; i>0; --i) {
    const j = Math.floor(random()*(i+1));
    [piles[i],piles[j]]=[piles[j],piles[i]];
  }
  return piles;
}

// Seconds from release: first rotation, face-on, end of flourish.
// Each cue and its visual keyframes share this clock, including offline replays.
export const beats = [
  null,[.048,.293,.35],[.07,.36,.45],[.144,.562,.75],[.30,.91,1.35],[1.4,2.3,4.5],
];
// Give a fingertip release its own momentum. A one-tap cut stays brisk.
export const manualBeats = [
  null,[.078,.614,.78],[.085,.705,.90],[.108,.83,1.08],[.21,1.124,1.98],beats[5],
];
const layouts = [
  [], [[270,440,244]],
  [[151,440,208],[389,440,208]],
  [[102,433,151],[270,403,151],[438,433,151]],
  [[166,285,176],[374,285,176],[166,577,176],[374,577,176]],
  [[101,315,150],[270,272,150],[439,315,150],[179,581,150],[361,581,150]],
];
export function plan(inventory, start, reduced, random) {
  const slots = deal(inventory,random).map(({level,count},i,a)=>{
    const [x,y,w] = layouts[a.length][i];
    return {level,count,x,y,w,at:Infinity,end:Infinity};
  });
  const shots=[];
  let edge=start, hold=null, finish=Infinity, bulk=false;
  function add(slot,time,grip) {
    const {level}=slot;
    const previous=shots.at(-1);
    const twin=level===4 && shots.find(s=>s.level===4);
    const overlap=previous?.level<=2 && level<=3 && !previous.manual;
    const at=reduced?time:Math.max(time,edge-(overlap?previous.beat[2]-.1:0));
    const manual=!bulk, beat=(manual?manualBeats:beats)[level];
    const end=at+(reduced?0:beat[2]);
    // A reduced-motion board has a frozen clock, so it cannot fade out a
    // stored press. Discard pressure as soon as the face becomes visible.
    Object.assign(slot,{at,end,twin,beat,manual,grip:reduced?undefined:grip});
    shots.push(slot);
    edge=end;
    if (level===5&&!bulk&&!reduced) hold=slot;
  }
  function choose(time,index,grip) {
    if (bulk || hold || time<start || !slots[index] || Number.isFinite(slots[index].at)) return false;
    add(slots[index],time,grip);
    if (!hold && shots.length===slots.length) finish=edge;
    return true;
  }
  function resume(time) {
    if (!hold || time<hold.end) return false;
    hold.release=time;
    hold=null;
    edge=time+.38;
    if (shots.length===slots.length) finish=edge;
    return true;
  }
  function all(time) {
    if (bulk || time<start || Number.isFinite(finish)) return false;
    if (hold && !resume(time)) return false;
    bulk=true;
    for (const slot of slots.filter(s=>!Number.isFinite(s.at)).sort((a,b)=>a.level-b.level)) add(slot,time);
    finish=edge;
    return true;
  }
  return {slots,shots,choose,all,resume,start,
    get hold(){return hold},get bulk(){return bulk},get edge(){return edge},
    get finish(){return finish},get remaining(){return slots.length-shots.length}};
}
