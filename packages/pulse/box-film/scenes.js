// Original A9 Worlds in Crystal, second lightweight edition. Pure scenic
// layers only. No typography, card values, prize logic or interaction state.
// Native artwork uses 360 x 500 units and the same coordinates for the moving
// glass as the film. Stable seeds keep architectural details fixed at rest.
import {rareRims} from './plate.js';

function landscape(c,t,W,H) {
 const col=['#ccecff','#d3ff52','#53bcff','#28ffad','#a6bcff'][t-1]
 const big=W>=216,full=W>=432
 c.scale(W/360,H/500)
 let seed=t*719
 const r=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296)
 const grad=(g,cs)=>{cs.forEach((v,i)=>g.addColorStop(i/(cs.length-1),v));return g}
 const L=(x,y,u,v,...cs)=>grad(c.createLinearGradient(x,y,u,v),cs)
 const V=(y,h,...cs)=>L(0,y,0,h,...cs)
 const rect=(x,y,u,v,f)=>{c.fillStyle=f;c.fillRect(x,y,u,v)}
 const path=(p,close=true)=>{if(typeof p==='string')return new Path2D(p);if(!Array.isArray(p))return p;const a=new Path2D();a.moveTo(...p[0]);for(let i=1;i<p.length;i++)a.lineTo(...p[i]);if(close)a.closePath();return a}
 const fill=(p,f)=>{c.fillStyle=f;c.fill(path(p),'evenodd')}
 const line=(p,f,b=1,close=false)=>{c.strokeStyle=f;c.lineWidth=b;c.stroke(path(p,close))}
 const clip=(p,fn)=>{c.save();c.clip(path(p),'evenodd');fn();c.restore()}
 const dot=(x,y,a,f,b=a)=>{c.fillStyle=f;c.beginPath();c.ellipse(x,y,a,b,0,0,Math.PI*2);c.fill()}
 const bloom=new Map()
 const glow=(x,y,a,f,b=a)=>{if(a<=0||b<=0)return;c.save();c.translate(x,y);c.scale(a,b);let g=bloom.get(f);if(!g){g=c.createRadialGradient(0,0,0,0,0,1);g.addColorStop(0,f);g.addColorStop(1,f.slice(0,7)+'00');bloom.set(f,g)}rect(-1,-1,2,2,g);c.restore()}
 const glint=(x,y,s,clr=col)=>{glow(x,y,s,clr+'84');glow(x,y,s*.46,'#fffefaef');glow(x,y,1.55*s,'#fffffff0',.9);glow(x,y,1.1,'#fffeefff',s*.72);dot(x,y,1.25,'#fff')}
 const scatter=(n,x,y,w,h,clr)=>{for(let i=0;i<n;i++){const X=x+r()*w,Y=y+r()*h;dot(X,Y,.14+r()**5*.87,clr)}}
 const mix=(p,q,u)=>[p[0]+(q[0]-p[0])*u,p[1]+(q[1]-p[1])*u]
 // Cut the polished bevels around each interior, splitting large panes into
 // smaller windows whose internal reflections travel in opposite directions.
 const diamond=(A,B,palette,shine='#e6faff',round=false)=>{
   if(!round)seed=t===4?4:1
   const n=A.length
   for(let i=0;i<n;i++){
     const a=A[i],b=A[(i+1)%n],d=B[i],e=B[(i+1)%n],m=mix(a,b,.4+r()*.24),k=mix(d,e,.25+r()*.5)
     const l=palette.length,j=Math.floor(r()*l),get=u=>palette[(u+j)%l]
     fill([a,b,e,d],L(...a,...e,get(1),get(3),get(0),get(2)))
     fill([a,m,d],L(...a,...d,get(3),get(2),get(0)))
     fill([m,k,d],L(...m,...d,get(1),get(4)))
     fill([b,k,e],L(...b,...k,get(2),get(0),get(3)))
     if(!round){
       const parts=[[a,m,d],[m,k,d],[b,k,e],[m,k,b]]
       for(const [x,y,z] of parts){
         const p=mix(x,y,r()*.7+.12),q=mix(y,z,.34+r()*.5)
         fill([p,q,z],L(...p,...z,shine+'80','#21155700'))
         fill([x,p,q],r()<.5?'#020e245a':'#fdffed33')
         line([p,z],shine+'88',.65)
       }
     }
     line([m,d,e],shine+'8a',.7)
     line([a,d],shine+'70',.7)
   }
   line(A,shine,1.15,true);line(B,shine,1,true)
 }
 const trace=(p,thick,palette,light)=>{
   seed=t*43+p.length
   const a=[],b=[],seq=p;p=[]
   for(let i=0;i<seq.length;i++){
     const prev=p.at(-1),q=seq[i]
     if(!i||Math.hypot(prev[0]-q[0],prev[1]-q[1])>thick*1.15)p.push(q)
   }
   if(Math.hypot(p[0][0]-p.at(-1)[0],p[0][1]-p.at(-1)[1])<thick)p.pop()
    for(let i=0;i<p.length;i++){
      const u=p[(i+p.length-1)%p.length],v=p[(i+1)%p.length],dx=v[0]-u[0],dy=v[1]-u[1],d=Math.hypot(dx,dy),k=thick*(.58+r()*.6)
      a.push([p[i][0]+dy*k/d,p[i][1]-dx*k/d]);b.push([p[i][0]-dy*k/d,p[i][1]+dx*k/d])
    }
    diamond(a,b,palette,light,true)
 }
 const curve=(a,sub=7)=>{
   const p=[a[0]]
   for(let i=1;i<a.length;i+=3){
     const x=a[i-1],y=a[i],z=a[i+1],q=a[i+2]
     for(let j=1;j<=sub;j++){const u=j/sub,v=1-u;p.push([0,1].map(k=>v**3*x[k]+3*v*v*u*y[k]+3*v*u*u*z[k]+u**3*q[k]))}
   }
   p.pop();return p
 }
 // A bright bank at the horizon and separate drifting layers within the arch.
 const clouds=(x,y,s,sky=false)=>{
   const base=sky?'#fff9e5':'#ebfbff',deep=sky?'#4e6389':'#486885',mid=sky?'#c5bdc6':'#b3cad2'
   glow(x,y,s*1.37,base+'62',s*.53)
   for(let j=0;j<2;j++){
     const count=full?24:14
     for(let i=0;i<count;i++){
       const a=i/count*2-1,z=(.075+.073*r())*s*(1-.42*Math.abs(a)),px=x+a*s,py=y+s*(j*.137+.22*Math.abs(a)+r()*.075+Math.sin(14*a+j)*.036)
       const g=V(py-z,py+z*1.1,base,sky?'#f9e0ccfb':'#ddecf6f0',mid+'c6',deep+'79',deep+'00')
       dot(px,py,z*1.26,g,z*1.17)
       if(full)for(let k=0;k<3;k++){
         const rad=z*(.13+r()*.33),X=px+(r()-.59)*z*1.35,Y=py-z*(.43+r()*.6)
         dot(X,Y,rad,V(Y-rad,Y+rad,base+'ea',mid+'93',deep+'00'),rad)
       }
     }
     glow(x,y+s*(.17+j*.15),1.2*s,deep+'cb',s*.26)
   }
   glow(x,y+s*.04,s*.92,sky?'#fff4e144':'#e4f6ff4a',s*.28)
 }
 const arch=(points,gold=false,lip=2)=>{
   const edge=gold?'#ffe292':'#fff6da'
   for(let i=1;i<points.length;i++){
     const [x,y]=points[i-1],[b,v]=points[i],a=b-x,d=Math.max(1.1,a*.14)
     const h=Math.min(a*1.4,24)
     const stone=L(x,0,b,0,...(gold?['#3d280c','#bf9d48','#573610','#463419','#edd18a']:['#353f52','#d4d2c0','#6b6e72','#303849','#c1b7a5']))
     const p=new Path2D()
     p.moveTo(x,y);p.lineTo(b,v);p.lineTo(b,v+72);p.lineTo(b-d,v+72);p.lineTo(b-d,v+h)
     p.bezierCurveTo(b-d,v+2.3,x+d,y+2.3,x+d,y+h);p.lineTo(x+d,y+72);p.lineTo(x,y+72);p.closePath()
     fill(p,stone);rect(x,y,.76,67,V(y,y+67,edge,'#fffced00'))
     line('M'+(x+d)+' '+(y+h)+' C'+(x+d)+' '+(y+1)+' '+(b-d)+' '+(v+1)+' '+(b-d)+' '+(v+h),edge+'c0',.88)
   }
   line(points,gold?'#4a371e':'#666e83',lip+2);line(points,edge,lip+.3)
   line(points.map(([x,y])=>[x,y-lip*.52]),'#fffaed',.86)
 }
 const spray=(x,y,l,w)=>{
   const mist=L(x,0,x+w,0,'#d0f4ff22','#d4f6ffb7','#ffffffd6','#89deff8a','#87c2ff00')
   rect(x,y,w,l,mist)
   for(let j=0;j<13;j++){
     const px=x+r()*w;line([[px,y],[px+r()*2-1,y+l]],V(y,y+l,'#ffffeda8','#abd9ff4d'),.4+r()*.76)
   }
   glow(x+w*.5,y+l,w*2.8,'#eaf7ffff',11)
 }
 const grove=(x,y,width,dy)=>{
   const tone=['#34461c','#273325','#83953a','#c6bf62','#6c771d','#14231c']
   for(let j=0;j<width;j++){
     const z=j/width,X=j+x,Y=y+z*dy+2*Math.sin(j*.4)+r()*3
     if(r()<.45)rect(X,Y,.7,2+17*r(),'#12241691')
     dot(X,Y,1+r()*3,tone[Math.floor(r()*3)],1+r()*1.6)
     rect(X,Y-1.8,r()*2+1,r()+.5,tone[r()>.44?3:4])
     if(full)rect(X,Y-3,.7,.82,'#ffe891')
   }
 }
 const band=(x,y,w,h,gold=false)=>{
   const n=Math.max(1,Math.round(w/15)),a=w/n
   for(let i=0;i<n;i++){
     const X=x+i*a,Y=y-i*h/n,k=Y-h/n
     const color=L(X,Y,X+a,Y,...(gold?['#61451e','#fdea9d','#c58930','#52391c']:['#465274','#fff4d6','#bbbed3','#3d4a72']))
     fill('M'+X+' '+Y+' l'+a+' '+(-h/n)+' v72 h-2 V'+(k+13)+' C'+(X+a-2)+' '+(k-2)+' '+(X+1)+' '+(Y+1)+' '+(X+1)+' '+(Y+13)+' v59 H'+X+'Z',color)
   }
   line([[x,y],[x+w,y-h]],gold?'#9b6830':'#8790a2',5)
   line([[x,y-2],[x+w,y-h-2]],'#fff5ce',2)
   line([[x,y-3],[x+w,y-h-3]],'#fffef1',.8)
 }
 const city=(x,y,w,h,gold)=>{
   for(let j=0;j<2;j++){
     for(let i=0;i<(big?29:16);i++){
       const a=(r()-.5)*w,X=x+a,H=h*(1-1.6*Math.abs(a)/w)*(.36+r()*.68)*(j?.61:1),Y=y-H,b=Math.max(1.6,(.025+r()*.058)*w)
       const shade=gold?['#6d481c','#e5ae4b','#fff3b6','#926331','#211c17']:['#3c5071','#8595b8','#ffefcc','#687293','#2f4165']
       rect(X,Y,b,H+2,L(X,0,X+b,0,...shade))
       fill([[X,Y+1],[X+b*.4,Y-b*1.2],[X+b,Y+1]],gold?'#ffd971':'#f7e4cc')
       rect(X+b*.39,Y-b*2,.7,2*b,'#ffebbe')
       rect(X+b*.39,Y,.6,H,'#fff8d0b0')
       if(big)for(let k=Y+3;k<y;k+=4)rect(X+.72*b,k,.85,1.85,r()>.55?'#ffdf81':'#0c172f88')
     }
     glow(x,y,w*.75,'#ffe3a8a8',h*.31)
   }
 }
 const cliff=(x,y,w,h,falls)=>{
   for(let i=0;i<24;i++){
     const X=x+w*i/24,Y=y+Math.sin(i*.33)*3+r()*3,H=h*(.54+r()*.48),b=w*(.04+.11*r())
     fill([[X,Y],[X+b,Y-2],[X+b*.55,Y+H],[X,Y+H*.72]],L(X,0,X+b,0,'#030f1a','#405247','#122c28','#101b21'))
     fill([[X,Y],[X+b,Y-2],[X,Y+H*.5]],V(Y,Y+H*.5,'#747e48','#0a202c00'))
     dot(X,Y,3+r()*6,V(Y-4,Y+4,'#c7dc48','#487321','#142f0e'),2+r()*4)
     if(big)scatter(6,X-4,Y-4,11,4,'#e3f76caa')
   }
   for(let i=0;i<(big?66:24);i++){
     const X=x+r()*w,Y=y+Math.sin((X-x)*8/w)*3+r()**3*h*.51
     line([[X,Y],[X+r()*2,Y+4+r()*9]],'#376a2d',1)
     dot(X,Y,1+r()*3.2,V(Y-2,Y+2,'#c0d43d','#385d23','#0c291e'),1+r()*1.5)
   }
   for(const [u,b,length] of falls){
     let X=x+u,Y=y+Math.sin(u/w*7.9)*3
     rect(X,Y,b,length,L(X,0,X+b,0,'#b7ffd777','#fcfff4','#9bdceb','#559ec8aa'))
     for(let i=0;i<b*1.6;i++){const px=X+r()*b;rect(px,Y-1,r()+.4,length*(.7+r()*.4),V(Y,Y+length,'#fcffef','#d2fff122'))}
     glow(X+b/2,Y+length,b*3,'#d5f8fcce',13);glow(X,Y,b*1.8,'#fffdbdbb',3)
   }
 }
 const fir=(x,y,h)=>{
   rect(x,y-h,2,h,'#2a2c1b')
   for(let i=0;i<25;i++){
     let X=x+(r()-.5)*h*.9,Y=y-h+Math.abs(X-x)*.64+r()*h*.22
     dot(X,Y,h*.16,V(Y-h*.1,Y+3,'#d1e54c','#507418','#0a2e1c'),h*.105)
   }
 }
 const peak=(x,y,w,h,bright)=>{
   const jag=(a,b,d,p)=>{if(!d){p.push(a);return}const m=mix(a,b,.4+r()*.2);m[1]+=(r()-.51)*(Math.abs(a[0]-b[0])*.4+Math.abs(a[1]-b[1])*.25);jag(a,m,d-1,p);jag(m,b,d-1,p)}
   const a=[x-w*.6,y+h],b=[x,y],q=[x+w*.6,y+h],p=[]
   jag(a,b,5,p);jag(b,q,5,p);p.push(q)
   fill([...p,[q[0],y+h+95],[a[0],y+h+95]],V(y,y+h,bright?'#e4f6ff':'#6491b3','#274c70','#0c243f'))
   for(let i=0;i<p.length-1;i++){
     const u=p[i],v=p[i+1],z=[u[0]+(r()-.86)*w*.58,y+h*(.7+r()*.6)]
     let face=i<32?['#effaff','#b3d1e5','#6893b9']:['#243f5a','#365a81','#183761']
     fill([u,v,z],L(...u,...z,face[Math.floor(r()*3)],'#16325144'))
     if(i<32||r()<.34)fill([u,v,mix(v,z,r()*.56)],L(...v,...z,'#ffffffea','#c4e6ff00'))
     if(big){const q=mix(u,z,.12+r()*.58);line([mix(q,v,.35),q,mix(z,q,.68)],'#b7d7ed8b',.58)}
   }
   line(p,'#fff9e6',.85)
 }
 const steps=(x,y,w,n,dir,gold)=>{
   for(let i=0;i<n;i++){
     let a=x+dir*(i*2.4+i*i*.22),b=y+i*2.7+i*i*.09,k=(w+i*1.5)
     fill([[a,b],[a+k,b],[a+k-3,b+67],[a+4,b+85]],L(a,b,a+k,b,...(gold?['#523d1d','#725221','#fae99c','#322813']:['#17233d','#6b87ad','#192c49','#071328'])))
     fill([[a,b],[a+k,b],[a+k+4,b+3],[a-2,b+3]],gold?'#fff3ae':'#faf9f7')
     rect(a-2,b+3,k+6,1.7,gold?'#b28336':'#9caecc')
   }
 }
 // The shoreline is continuous across the shared backplate and the cuts.
 const blue=['#bdf7ff','#4dc6ff','#0e4380','#091d41','#437ebb','#123266']
 const green=['#005f39','#021f17','#085540','#00130e','#69fcb8','#018e52','#d9bb54']
 const lime=['#ddff56','#57711e','#1a3f0c','#173208','#98d51b','#628304']
 const silver=['#8896a1','#263847','#f5faff','#23303a','#263745','#cbd5de']
 const side=t===5?'#0b162b':t===4?'#00110d':t===3?'#091e38':t===2?'#101e16':'#101923'
 const night=t===5?'#090e20':t===4?'#020e0e':'#060d15'
 rect(0,0,360,500,V(0,500,'#050b11',side,night))
 glow(177,207,200,col+(t===4||t===2?'0e':'23'),250)
 scatter(big?135:40,10,14,345,361,'#fffce3a6')
 const horizon=t===5?401:t===4?365:356
 if(t===5){
   c.save();c.translate(292,360);c.rotate(-.72)
   for(let i=0;i<6;i++)glow(0,i*3-10,149,['#df82ff','#ff9f76','#ffe57e','#60ffc8','#5cdcff','#8079ff'][i]+'93',11)
   c.restore()
   for(let i=0;i<5;i++)clouds(12+87*i,384-r()*12,57+r()*18,true)
   c.save();c.translate(72,92);c.rotate(-.75)
   glow(0,0,175,'#11ffb52d',16);glow(30,12,154,'#8570ff42',17);glow(0,0,155,'#19ffd033',5)
   c.restore()
 }else{
   for(let i=0;i<4;i++)glow(r()*360,horizon-34*r(),70+r()*64,col+'14',3+r()*16)
   for(let i=0;i<(full?102:42);i++){
     const x=r()*360,y=horizon-14-r()**2*44-15*Math.sin(.041*x)
     glow(x,y,8+r()*26,'#bbe9fe0f',6+r()*10)
   }
 }
 rect(0,horizon,360,500-horizon,V(horizon,448,side,night))
 glow(180,horizon,280,(t===4?'#98ff29':col)+'b3',2)
 for(let i=0;i<(big?340:100);i++){
   let y=horizon+r()*(444-horizon),x=r()*360
   rect(x,y,3+r()*36,r()*.9,col+(r()>.6?'25':'13'))
 }
 for(const [p,clr] of t===4?[[95,'#ffc858'],[186,'#92ff17'],[269,'#ffcd54']]:t===5?[[86,'#ffd995'],[133,'#88dfff'],[170,'#fffaee'],[196,'#527bff'],[268,'#ffaa7a']]:[[86,col],[176,t===1?'#fffaee':col],[265,col]]){
   glow(p,horizon+17,28,clr+'52',54)
   for(let i=0;i<49;i++)glow(p+(r()-.5)*28,horizon+r()*62,3+r()*17,clr+'a9',.4+r())
 }
 // Silver peak, twin valleys, blue stairway, emerald city and prismatic nine.
 if(t===1){
   const A=[[104,82],[222,35],[259,65],[259,297],[132,359],[104,345]],B=[[140,91],[222,38],[222,60],[222,282],[140,337],[140,324]]
   clip(B,()=>{
     rect(100,32,160,329,V(34,315,'#133452','#b7e6ff','#90a4b8','#132436'))
     peak(205,102,181,99,true);clouds(179,184,64)
     peak(151,184,149,89,false);clouds(190,233,61)
     peak(211,205,180,78,true);peak(133,215,133,110,false);clouds(195,274,57)
     peak(130,272,100,78,false);glow(182,190,10,'#89ffbf',178);rect(181,42,1.3,292,'#e2ffda');glint(182,173,13)
   })
   for(let i=0;i<A.length;i++){
     const a=A[i],b=A[(i+1)%6],d=B[i],e=B[(i+1)%6]
     fill([a,b,e,d],L(...a,...e,...(i%2?silver:[...silver].reverse())))
     line([a,b,e,d], '#effbff',1,true)
   }
   for(let i=0;i<35;i++){
     let x=105+r()*35,u=222+r()*33;rect(x,91,.47,230,'#f0fbff55');rect(u,66,.44,210,'#efffff50')
   }
   glint(122,201,27);glint(238,139,23);glint(170,317,18)
 }else if(t===2){
   const left=curve([[224,65],[127,38],[15,111],[21,191],[23,254],[75,275],[137,264],[41,218],[113,128],[210,89],[216,81],[220,72],[224,65]],10)
   const right=curve([[178,128],[280,98],[355,150],[325,240],[297,328],[176,358],[95,331],[98,321],[101,315],[105,310],[213,264],[319,178],[178,128]],10)
   for(const [i,p] of [left,right].entries()){
     clip(p,()=>{
       rect(0,38,360,327,V(i?124:48,i?334:263,'#2c5017','#f1ffd4','#4c7e49','#152f15'))
       if(!i){cliff(131,84,102,24,[]);clouds(138,112,50);band(71,133,68,5,true);cliff(19,144,108,88,[[81,10,61]]);fir(76,146,28);clouds(62,201,53);cliff(28,215,79,66,[])}
       else{clouds(255,163,42);band(261,199,57,0,true);cliff(148,226,155,104,[[72,13,74],[84,3,82]]);fir(291,198,35);clouds(219,282,61);cliff(108,315,158,55,[])}
     })
     trace(p,6.3,lime,'#e5ff85')
   }
   glint(111,69,15);glint(125,262,22);glint(224,323,24);glint(307,157,13)
 }else if(t===3){
   const A=[[162,64],[200,66],[347,283],[316,328],[35,328],[15,291]],B=[[175,86],[179,91],[316,283],[288,284],[76,284],[52,283]]
   clip(B,()=>{
     rect(14,58,340,266,V(74,280,'#1353ac','#b9dcff','#30598d','#142745'))
     glow(181,153,83,'#e9faff')
     peak(202,120,221,116,true);peak(173,166,154,98,false);peak(113,218,126,62,false);clouds(109,246,72)
     band(197,184,24,0);rect(196,176,26,5,'#ffecca');glow(209,193,13,'#fffbdf')
     steps(210,205,17,17,-1,false);clouds(245,279,86)
     glint(210,197,8,'#fffcc1')
   })
   diamond(A,B,blue,'#bceaff')
   clip([A[4],A[3],B[2],B[5]],()=>{peak(98,296,137,42,true);peak(167,303,102,31,false)})
   glint(131,123,25);glint(252,177,19);glint(44,302,21)
 }else if(t===4){
   const A=[[189.65,11.2],[329.65,213.34],[187.58,409.5],[44.14,213.34]],B=[[189.65,65.4],[283.45,213.34],[187.58,370.54],[93.1,213.34]]
   clip(B,()=>{
     rect(56,54,260,328,V(65,377,'#203b44','#fff5ce','#ffd17a','#73461d','#0b2423'))
     city(188,225,99,75,true);glow(186,167,53,'#fff4c6',122)
     city(144,210,81,106,true);city(231,215,80,101,true)
     for(const [x,y,w] of [[153,117,12],[140,125,13],[113,123,21],[211,137,10],[225,107,13],[241,103,14],[250,137,12]]){
       const a=x<180?[x,x+w]:[x+w,x]
       rect(x,y,w,131,L(a[0],0,a[1],0,'#261e11','#3e3523','#766039','#ffe79c'))
       line([[x,y],[x+w,y-6],[x+w,y+103]],'#ffe398',1.2)
       for(let i=0;i<7;i++){
         rect(x+2,y+i*13,1.8,8,'#211d15');rect(x+6,y+4+i*13,1,3.3,'#f8c44c')
       }
     }
     glow(189,179,29,'#fff6c5',130);glow(189,145,4,'#ffffff',102)
     for(const [x,y,w] of [[165,145,6],[170,159,7],[174,179,6],[197,163,7],[203,131,6],[211,124,9],[224,141,5],[148,117,8],[156,98,5]]){
       rect(x,y,w,216-y,L(x,0,x+w,0,'#67441bcb','#d5ac63e0','#7e5d31cf','#ffe699'))
       fill([[x,y],[x+w*.69,y-6],[x+w,y]],'#bb914e')
       for(let i=y+4;i<207;i+=7){rect(x+1,i,1.13,4,'#3b301e8c');rect(x+w-2,i,.8,3.2,'#fff6ac')}
     }
     glow(186,212,12,'#fffabbca',97)
     // A fluted colonnade catches the vertical beam behind the bridge.
     for (const x of [151,155,159,216,220,224]) {
       rect(x,158,2,54,L(x,158,x+2,158,'#28241b','#ffed99','#584626'))
       rect(x-.7,157,3.5,1,'#ffe596')
     }
     arch([[127,207],[151,209],[168,211],[207,213],[230,209]],true,2.1)
     arch([[103,148],[121,154],[144,161],[158,167]],true)
     arch([[197,191],[220,184],[242,177],[264,168]],true,3)
     glow(186,241,28,'#ffe489e3',63)
     cliff(75,187,82,102,[]);cliff(95,202,52,81,[])
     cliff(223,218,73,101,[]);cliff(238,203,52,64,[])
     glow(158,239,31,'#fff9bd9f',23)
     // Fine reflected streams and shafts of afternoon light.
     for (const [x,y] of [[120,210],[141,256],[236,250]]) {
       glow(x,y+31,12,'#bdedff77',27)
       glow(x+3,y+42,28,'#e5fffdb0',7)
     }
     grove(96,181,57,11);grove(116,206,52,13);grove(211,182,50,-14)
     spray(122,207,31,12);glow(147,241,33,'#fffbeae5',8)
     cliff(83,255,78,70,[]);cliff(221,241,51,88,[])
     grove(98,235,68,28);grove(211,247,63,-29)
     spray(139,260,32,11);spray(229,251,56,14)
     rect(119,303,137,78,V(303,377,'#2b361f','#163329','#010f0c'))
     glow(191,314,16,'#ffe88e',68)
     for(let i=0;i<78;i++)glow(189+r()*22-11,305+r()*63,2+r()*15,'#ffeb9899',1)
     arch([[166,288],[199,274],[216,266],[225,264]],true,3)
     line('M231 246 Q171 252 183 255 C191 259 264 262 178 278','#553b20',6)
     line('M231 245 Q171 249 183 254 C191 258 264 259 178 276','#ffe7a0',3.4)
     for(let i=0;i<11;i++){
       const X=179-3.57*i,Y=273+i*2.4+.071*i*i,W=14+i*1.5
       rect(X,Y,W,6,V(Y,Y+6,'#ffefa9','#645032','#211e18'))
       fill([[X+3,Y-2],[X+W+4,Y-2],[X+W,Y],[X,Y]],'#fff6c5')
     }
     glow(183,281,43,'#ffed9555',11);glint(189,127,12,'#ffe8ad')
     glow(172,315,35,'#152222ac',17)
     rect(100,90,186,270,L(112,0,273,0,'#03171390','#010f1737','#ffdb6e0d','#1e180e46','#0e1e1790'))
   })
   diamond(A,B,green,'#ffeb9c')
   const facets=rareRims[0]
   c.save();c.scale(360/522,500/757);c.translate(-26,-31)
   clip(facets,()=>{
     rect(89,46,420,610,L(140,290,363,415,'#0d1b1999','#011c1366','#003f2150','#011a1699'))
     const panes=[[[90,354],[209,199],[161,354],[181,298],[126,344]],[[301,48],[204,188],[179,227],[251,175],[283,116]],[[301,48],[302,129],[269,166],[291,84]],[[351,162],[431,298],[446,318],[395,284]],[[161,354],[126,366],[193,487],[179,414]],[[215,461],[266,573],[228,504],[207,501]],[[498,358],[451,392],[394,504],[438,390]],[[417,407],[372,524],[339,588],[370,464]],[[447,273],[504,354],[425,323],[442,354]],[[299,651],[263,559],[302,593],[338,580]]]
     for(const [i,pts] of panes.entries()){
       const [a,b,e,d]=pts
       fill(pts,L(...a,...e,'#fefde6c9',i===1?'#ffecca':'#01ef81bb','#01251e99'))
       fill([a,b,d],L(...a,...b,'#eaf9e4b3','#010c119a','#063a2355'))
       line([a,d,b],'#9dffcb8a',.85)
     }
     fill([[169,242],[223,159],[246,172]],L(169,242,246,172,'#ffba3a','#fffde6','#fffef048'))
     for(let k=0;k<36;k++){
       const i=r(),x=90+r()*390,y=48+i*580,dir=(y>354?1:-1)*(x>300?-1:1)
       fill([[x,y],[x+dir*25,y+42],[x+dir*(12+r()*38),y+60]],V(y,y+60,'#071b18b0','#18ffc751'))
     }
   })
   clip(facets,()=>{
     for(const [a,b,d] of [[[168,434],[197,518],[194,454]],[[413,438],[399,482],[427,398]],[[254,585],[225,525],[258,536]],[[352,162],[412,252],[399,267]],[[455,354],[492,335],[464,307]],[[247,130],[208,251],[229,209]]]){
       fill([a,b,d],L(...a,...b,'#001819','#00ff8e','#012813'))
     }
   })
   line(facets,'#ffdd78',1.5);c.restore()
   glint(190,65,21,'#ffdd7c');glint(44,213,23,'#ffdc75');glint(283,213,16,'#ffec90');glint(114,116,20,'#fff9d0')
   glint(188,409,34,'#7fff4d');glow(188,410,77,'#7dff4d8f',3)
   for(const dir of [-1,1]){
     c.save();c.translate(188,409);c.rotate(dir*.38);glow(0,0,57,'#bfff668f',2);c.restore()
   }
   glow(65,363,143,'#73ff30a3',2.5);glow(292,363,115,'#62ff33a3',2.5)
 }else{
   const [outer,inner,ring,hole,drop]=rareRims[1].split(' M').map((v,i)=>i?'M'+v:v)
   const bead='M714 492Q642 514 655 546C678 576 731 493 714 492Z'
   const glass=(p,fn)=>{c.save();c.scale(360/526,500/757);c.translate(-571,-31);c.clip(path(p),'evenodd');c.translate(571,31);c.scale(526/360,757/500);fn();c.restore()}
   glow(187,179.7,71,'#ffae5782');glow(187,179.7,35,'#ffc062');dot(187,179.7,23,'#ffe398');dot(188,180,22.5,V(159,204,'#080d1d','#152544'))
   glint(170,165,12,'#ffa04f');clouds(141,207,45,true)
   glass(outer+hole+drop,()=>{
     rect(0,55,360,370,V(69,404,'#162445','#697d9c','#b4c1d9','#586997','#193a63','#4b679a','#b6c9da'))
     glow(172,128,104,'#fff4d693',34)
     city(218,117,78,36,false)
     arch([[156,128],[178,120],[197,115],[215,111],[234,108],[255,108],[276,110],[298,117]],false,2.1)
     clouds(268,142,56,true);clouds(151,124,48,true);clouds(94,156,44,true)
     city(285,194,75,37,false);arch([[214,211],[236,204],[250,197],[264,192],[281,186],[299,183],[317,183]])
     glow(262,187,39,'#ffebc763',14)
     arch([[42,203],[57,192],[75,184],[89,185],[108,188]])
     grove(51,192,42,-8)
     clouds(75,209,47,true);clouds(277,216,53,true)
     arch([[65,228],[82,234],[95,239],[117,243],[138,247],[161,247]])
     clouds(121,251,55,true)
     arch([[179,209],[193,209],[205,209],[217,210],[232,212],[246,215],[256,219],[266,226],[269,231]],false,2)
     clouds(186,225,41,true)
     arch([[126,272],[144,266],[162,257],[185,252],[210,246],[233,241],[253,235],[266,228]],false,4.5)
     line('M204 209 C343 221 221 242 166 255','#fffcde',3.6)
     clouds(143,238,40,true);clouds(252,285,54,true)
     glow(200,213,43,'#fffae66b',27)
     arch([[105,363],[130,348],[150,341],[168,335],[184,325],[201,315],[216,311],[242,290]])
     cliff(143,338,44,48,[]);cliff(210,307,25,61,[])
     rect(122,299,130,85,V(299,381,'#a2c5df00','#94a3c76a','#d4dbefaa'))
     grove(137,345,45,-13);grove(217,311,27,-12)
     spray(181,327,46,9);spray(190,327,28,4)
     clouds(156,376,69,true);clouds(74,332,33,true)
     glow(238,110,106,'#ffe6bb56',30);glow(141,384,45,'#ffe6ca75',28)
   })
   const rim=outer+inner+ring+hole+drop+bead
   glass(rim,()=>{
     rect(30,55,309,360,L(61,77,182,409,'#fbd9ff','#74c6ff','#324971','#ccb0ff','#294774','#f6d89d','#5b87c2','#c4e6ff','#1f457e','#ebcdff','#75d9f8'))
     for(let i=0;i<220;i++){
       const x=r()*294+40,y=r()*350+57,w=r()*31+8,z=w*(r()-.62)*1.8
       const shades=['#20294f','#7bcdf9','#fbf8fa','#716ec8','#85f1ff','#ffd48e','#48567a']
       const j=Math.floor(r()*7)
       fill([[x,y],[x+w,y-z],[x+r()*w,y+21]],L(x,y,x+w,y-z,shades[j],shades[(j+2)%7],shades[(j+4)%7]))
     }
     for(const [x,y,u,v] of [[54,177,134,92],[183,63,250,82],[313,176,270,287],[125,226,166,228],[139,382,164,402],[75,213,103,270],[62,315,99,306]]){
       line([[x,y],[u,v]],L(x,y,u,v,'#a3ceff00','#fefff4','#8bffff57'),7)
     }
     // Secondary caustics skim the outer and inner cuts of the nine.
     for(const [x,y,a,b] of [[84,175,194,72],[238,69,299,164],[205,310,288,241],[112,232,195,242]]) {
       for(let j=0;j<3;j++)line([[x+j,y],[a+j,b]],L(x,y,a,b,'#c8e5ff00',['#ffb292','#fbf8ff','#81f6ff'][j],'#e9e8ff00'),1.2)
     }
     glow(96,127,58,'#bbecffae');glow(270,243,60,'#61f5ff76')
     fill([[66,326],[107,297],[78,347],[57,350]],L(62,323,86,344,'#1c2265','#fff6ba','#58c4ff'))
     for(const [x,y] of [[101,135],[143,94],[299,250],[275,269],[145,390],[162,272],[223,324],[109,211],[202,142],[67,337],[90,305],[250,126],[45,211],[134,169],[251,79]]){
       fill([[x-20,y+8],[x,y-16],[x+21,y-9]],L(x-20,y+8,x+21,y-9,'#151d5494','#ebebff','#fcad5b','#7197ff95'))
     }
   })
   c.save();c.scale(360/526,500/757);c.translate(-571,-31)
   line(outer+hole+drop,'#fffbf3',1.85);line(inner+ring+bead,'#ffe7d9',1.25)
   line('M647 264C702 169 844 99 952 145 M778 447Q829 411 861 438','#fffaff99',1.45)
   c.restore()
   glint(133,89,15,'#afffff');glint(301,215,17,'#8becff');glint(111,210,11,'#99dfff');glint(60,318,10,'#ffde99');glint(141,396,22,'#fff4cc')
 }
 rect(0,420,360,80,V(420,456,night+'00',night))
 glow(51,42,88,'#050a10e6',49)
}
// A shared, bounded bank of decoded stills. There are only three useful
// physical sizes per tier. The exact-pixel large print feeds the moving lens,
// the poster and the player's existing card compositor. Neither the UI nor
// a list row keeps a per-card drawing surface alive.
const stills=new Map();
const sizes=[144,288,432];
const placements=new WeakMap();
let resize,near;
function retire(entry) {
  if (entry.users || entry.idle) return;
  entry.idle=setTimeout(()=>{
    entry.idle=0;
    if (entry.users || stills.get(entry.key)!==entry) return;
    stills.delete(entry.key);
    entry.ready.then(image=>URL.revokeObjectURL(image.src),()=>{});
  },30000);
}
function remove(element) {
  const entry=placements.get(element);
  if (entry) {
    placements.delete(element);
    entry.users--;
    retire(entry);
  }
}
// Canvas PNG encoding can wait for a full second of idle time while the
// opening is running. Our local, opaque 32-bit print can use the browser's
// native lossless BMP decoder instead. Its size is bounded by 432×600×4.
// No image bytes are shipped, persisted or transmitted.
function still(c,w,h){
 const data=c.getImageData(0,0,w,h).data;
 // 32-bit BI_RGB. A negative height keeps the drawing's top-down row order.
 const header=new DataView(new ArrayBuffer(54));
 header.setUint16(0,0x4d42,true);
 for(const [offset,value] of [[2,54+data.byteLength],[10,54],[14,40],[18,w],[22,-h],[26,0x200001],[34,data.byteLength]])
   header.setInt32(offset,value,true);
 for(let i=0;i<data.length;i+=4){
   const r=data[i];data[i]=data[i+2];data[i+2]=r;
 }
 return new Blob([header,data],{type:'image/bmp'});
}
async function create(level,width) {
  // Yield between different prints. Even a dense vault needs at most
  // five draws per size. Prefer software raster for this one-way readback.
  if (globalThis.scheduler?.yield) await scheduler.yield();
  else await new Promise(done=>setTimeout(done,0));
  const sheet=document.createElement('canvas');
  sheet.width=width;
  sheet.height=Math.round(width/.72);
  let file;
  try {
    const c=sheet.getContext('2d',{alpha:false,willReadFrequently:true});
    landscape(c,level,width,sheet.height);
    file=still(c,width,sheet.height);
  } finally {
    sheet.width=sheet.height=0;
  }
  if(!file)throw Error('Card image unavailable');
  const image=new Image();
  image.src=URL.createObjectURL(file);
  try {
    await image.decode();
    return image;
  } catch (e) {
    URL.revokeObjectURL(image.src);
    throw e;
  }
}
function print(level,width) {
  if(!Number.isInteger(level)||level<1||level>5||!sizes.includes(width))throw TypeError('Invalid print');
  const key=level*1000+width;
  let entry=stills.get(key);
  if(!entry) {
    const ready=create(level,width).catch(error=>{
      if(stills.get(key)===entry)stills.delete(key);
      throw error;
    });
    entry={key,width,ready,users:0,idle:0};
    stills.set(key,entry);
  }
  clearTimeout(entry.idle);
  entry.idle=0;
  return entry;
}
// Quest is the only deterministic three-card landing view. Reuse the same
// promises when the initial layout arrives. Any unmounted print retires.
// On phones the stage caps these cards at 65cqw × 74% × .72.
// 288 physical pixels cover the entire fan below 415 CSS pixels at 2x.
function fanWidth() {
  return matchMedia('(max-width:415px)').matches && devicePixelRatio<=2 ? 288 : 432;
}
export function warmFan() {
  const width=fanWidth();
  for (const level of [2,1,3]) {
    const entry=print(level,width);
    entry.ready.catch(()=>{});
    retire(entry);
  }
}
export function fullPrint(level) {
  const entry=print(level,432);
  retire(entry);
  return entry.ready;
}
function apply(node,w) {
  if(!node.isConnected || w<=0)return;
  const pixels=w*Math.max(devicePixelRatio||1,2);
  const width=node.hasAttribute('data-large-print') ? 432 :
    node.closest('.quest-stage .fan') ? fanWidth() : sizes.find(n=>n>=pixels)??432;
  const old=placements.get(node);
  if(old?.width===width)return;
  const entry=print(Number(node.dataset.level),width);
  entry.users++;
  remove(node);
  placements.set(node,entry);
  entry.ready.then(image=>{
    if(placements.get(node)!==entry)return;
    node.style.setProperty('--pair-view','0 0 / 100% 100%');
    node.style.setProperty('--card-print','url("'+image.src+'")');
    node.dataset.print=width;
  },()=>{
    if(placements.get(node)!==entry)return;
    remove(node);
    node.fallback();
  });
}
export function mount(node) {
  if(!node.isConnected || node.release)return;
  // All copies share two observers. The callback reads the layout's
  // reported width, never a card's animated/perspective bounding box.
  resize??=new ResizeObserver(entries=>{
    for(const {target,contentRect} of entries)apply(target,contentRect.width);
  });
  const lazy=node.closest('.listing') && window.IntersectionObserver;
  if(lazy) {
    near??=new IntersectionObserver(entries=>{
      for(const {target,isIntersecting} of entries)if(isIntersecting && target.isConnected) {
        near.unobserve(target);
        resize.observe(target);
      }
    },{rootMargin:matchMedia('(max-height:710px)').matches?'192px 0px':'280px 0px'});
    near.observe(node);
  } else {
    // These three already have a width bucket, no forced layout required.
    if(node.closest('.quest-stage .fan'))apply(node,1);
    resize.observe(node);
  }
  node.release=release;
}
// The shared observers outlive the view. A closure over the first mounted
// node here could keep its entire detached list in the same lexical scope.
// disconnectedCallback invokes this as a method on the individual card.
function release() {
  resize.unobserve(this);
  near?.unobserve(this);
  remove(this);
  this.release=null;
}
