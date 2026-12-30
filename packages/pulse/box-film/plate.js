// Native coordinates of the approved 1122 × 1402 Worlds in Crystal print.
// All surfaces use these same inset windows. No probability or count in the art.
export const windows=[null,[26,819,343,549],[391,819,341,549],[753,819,344,549],
  [26,31,522,757],[571,31,526,757]];
const percent=(n,d)=>(100*n/d).toFixed(4)+'%';
export const views=windows.map(rect=>{
  if(!rect)return '';
  const [x,y,w,h]=rect;
  return '--view:'+percent(x,1122-w)+' '+percent(y,1402-h)+' / '+percent(1122,w)+' '+percent(1402,h);
});

// The printed footer is covered before setting type. Capacity is separate
// from the number of tokens awarded and the number of copies in this slot.
export function printCrystal(c,image,level,capacity) {
  const rare=level>=4;
  c.save();
  c.beginPath();c.roundRect(0,0,432,600,21);c.clip();
  c.drawImage(image,...windows[level],0,0,432,600);
  const edge=c.createLinearGradient(0,rare?494:469,0,rare?526:514);
  const shade=level===5?'#0a1020':level===4?'#02110e':'#050c12';
  edge.addColorStop(0,shade+'00');edge.addColorStop(1,shade);
  c.fillStyle=edge;c.fillRect(0,469,432,131);
  c.save();
  c.translate(216,rare?548:541);c.transform(1,0,-.23,1,0,0);
  c.textAlign='center';c.textBaseline='middle';c.fillStyle='#fffaf5';
  c.font='700 '+(level===5?48:level===4?52:56)+'px Rubik,sans-serif';
  c.letterSpacing='-1px';c.fillText(capacity+' A9',0,0,366);
  c.restore();
  const rim=c.createLinearGradient(0,0,387,600);
  const metal=level===5?['#fffee9','#97ebff','#c2a1ff','#ffe3ec','#8deaff']:
    level===4?['#feffe7','#b98a53','#ffe3ab','#8addb9','#ffe7bd']:
    ['#fff','#91b0be','#fff','#496072','#aec3db'];
  metal.forEach((col,i)=>rim.addColorStop(i/4,col));
  c.lineWidth=2.4;c.strokeStyle=rim;c.stroke();
  c.restore();
}
