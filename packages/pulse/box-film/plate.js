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

// Paint the moving highlights and stationary, faceted rim on the same path.
export const rareRims=[
  'M301 48L504 354L298 651L90 354Z M301 130L437 354L298 592L161 354Z',
  'M630 316C644 217 798 94 937 138C1078 180 1080 352 966 465C906 524 897 529 845 606C808 658 720 644 732 573C747 502 869 509 865 448C854 399 777 470 729 454C684 439 708 397 666 380Q625 358 630 316Z '+
  'M642 334C680 212 805 132 921 143C1064 175 1042 345 959 443C891 520 867 533 839 590C813 636 736 633 746 574C754 520 892 515 875 440C862 385 771 451 739 443C710 434 709 394 671 374Q647 357 642 334Z '+
  'M725 321C726 236 924 149 927 259C922 348 744 423 725 321Z M736 321C743 250 917 187 917 268C908 347 742 410 736 321Z '+
  'M717 486Q630 506 650 550C679 593 745 488 717 486Z'
];

// The printed footer is covered before setting type. Capacity is separate
// from the number of tokens awarded and the number of copies in this slot.
export function printCrystal(c,image,level,capacity) {
  const rare=level>=4;
  c.save();
  c.beginPath();c.roundRect(0,0,432,600,21);c.clip();
  if (image.naturalWidth===432 && image.naturalHeight===600) {
    c.drawImage(image,0,0);
    // Shared generated images carry no text. The original sheet already has
    // a rank. Type on the live layer here, the same way CSS does on a tile.
    c.save();c.translate(35,57);c.transform(1.14,0,-.23,1,0,0);
    c.textAlign='left';c.textBaseline='middle';c.fillStyle='#fffaf5';
    c.font='700 82px Rubik,sans-serif';c.letterSpacing='-4px';
    c.fillText('T'+level,0,0,133);c.restore();
  } else c.drawImage(image,...windows[level],0,0,432,600);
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
