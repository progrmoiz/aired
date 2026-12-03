/* aired homepage: the moving hero, the pictures in each section and the publish sheet.
   Colours are steps of Open Color; see DESIGN.md. */
(()=>{
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
const calm=matchMedia('(prefers-reduced-motion:reduce)').matches;
const P={claude:"m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",gpt:"M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.0719.0719 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.4069-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",gemini:"M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",cursor:"M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"};
const APPS={claude:{n:'Claude',d:P.claude,bg:'#faf9f5',ub:'#efece3',ac:'#d97757'},gpt:{n:'ChatGPT',d:P.gpt,bg:'#ffffff',ub:'#f3f3f4',ac:'#212529'},gemini:{n:'Gemini',d:P.gemini,bg:'#ffffff',ub:'#e9eef9',ac:'#3b7df0'},cursor:{n:'Cursor',d:P.cursor,bg:'#fbfbfb',ub:'#f0f0f1',ac:'#26251f'}};
/* report charts: one scale, 0 to 180 patients */
const M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep'],V=[96,108,104,124,131,142,151,163,171];
$('#bars').innerHTML=V.map((v,i)=>`<button type="button" class="${i==8?'last':''}" style="--h:${v/1.8}%;--n:${i}" aria-label="${M[i]}: ${v} new patients"><i></i><span>${v}</span></button>`).join('');
$('#mon').innerHTML=M.map(m=>`<span>${m}</span>`).join('');
$('#pb').innerHTML=V.map((v,i)=>`<i style="--h:${v/1.8}%;--n:${i}"></i>`).join('');

/* dock: each glyph is measured, then given a square viewBox round its true centre so all sit dead centre at one size */
const item=(k,label,g,cls='')=>`<div class="t ${cls}" data-k="${k}"><button type="button" aria-label="${label}"><svg viewBox="0 0 24 24">${g}</svg></button><span class="tip">${label}</span></div>`;
const path=d=>`<path d="${d}" fill="currentColor"/>`;
$('.dock').innerHTML=item('claude','Claude',path(P.claude),'ai cur')+item('gpt','ChatGPT',path(P.gpt),'ai')+item('gemini','Gemini',path(P.gemini),'ai')+item('aired','Publish a page with aired','<use href="#i-aired"/>','me')+item('cursor','Cursor',path(P.cursor),'ai')+item('browser','Open the report','<use href="#i-web"/>')+item('mail','Email the link','<use href="#i-mail"/>');
$$('.dock svg').forEach(s=>{const b=s.firstElementChild.getBBox(),st=s.querySelector('use')?2:0,z=Math.max(b.width,b.height)+st;s.setAttribute('viewBox',`${b.x+b.width/2-z/2} ${b.y+b.height/2-z/2} ${z} ${z}`)});
const dock=$('.dock');let base=44;
dock.addEventListener('pointermove',e=>{if(e.pointerType!='mouse'||calm)return;$$('.t',dock).forEach(t=>{const r=t.getBoundingClientRect(),d=Math.abs(e.clientX-(r.left+r.width/2))/k;t.style.setProperty('--s',base+22*Math.max(0,1-d/105)+'px')})});
dock.addEventListener('pointerleave',()=>$$('.t',dock).forEach(t=>t.style.removeProperty('--s')));
dock.addEventListener('click',e=>{const t=e.target.closest('.t');if(!t)return;const n=t.dataset.k;if(APPS[n]){setApp(n);unzoom();play()}else if(n=='aired')toStart();else{const w=W.find(x=>x.k==n);if(w&&!small)zoom(w)}});

/* layout, in design units. from = where a window starts before scroll brings it in */
const DESK={w:1360,h:800,o:{browser:{x:190,y:74,w:980,h:632,s0:1,s1:.86,z:1,at:-1},phone:{x:72,y:146,w:262,h:566,fx:-110,fy:46,z:4,at:.2},chat:{x:424,y:284,w:512,h:406,fx:0,fy:30,z:3,at:.12},mail:{x:976,y:176,w:326,h:356,fx:120,fy:22,z:2,at:.3},seen:{x:962,y:566,w:322,h:48,fx:60,fy:20,z:5,at:9}}};
const PHN={w:400,h:990,o:{browser:{x:0,y:0,w:980,h:632,at:9,z:1},phone:{x:124,y:386,w:248,h:470,at:-1,z:4},chat:{x:16,y:46,w:340,h:380,at:-1,z:3},mail:{x:0,y:0,w:326,h:332,at:9,z:2},seen:{x:39,y:864,w:322,h:48,at:9,z:5}}};
let L=DESK,k=1,small=false,p=0,seen=false,zoomed=null,scrollable=true;
const panel=$('.panel'),stage=$('.stage'),track=$('.track'),pin=$('.pin'),scrim=$('.scrim'),chip=$('.chip'),brow=$('.browser');
const W=$$('.w').map(el=>({el,k:el.dataset.w,dx:0,dy:0}));
function size(){small=innerWidth<=1000;L=small?PHN:DESK;base=small?40:44;
 const vh=document.documentElement.clientHeight,vw=document.documentElement.clientWidth;
 const pw=small?Math.min(vw-32,460):Math.min(vw-40,(vh-96)*L.w/L.h);k=pw/L.w;
 panel.style.width=pw+'px';panel.style.height=L.h*k+'px';stage.style.width=L.w+'px';stage.style.height=L.h+'px';stage.style.transform=`scale(${k})`;
 if(small)panel.style.margin='0 auto';else panel.style.margin='';
 W.forEach(w=>{const o=L.o[w.k];w.el.style.width=o.w+'px';w.el.style.height=o.h+'px';w.el.style.zIndex=o.z;if(small){w.dx=w.dy=0}});unzoom();stars();draw()}
let inView=true;function draw0(){draw()}
const ease=t=>1-Math.pow(1-t,2.2),clamp=(v,a=0,b=1)=>Math.min(b,Math.max(a,v));
function draw(){
 const r=track.getBoundingClientRect(),vh=innerHeight;
 if(small)p=1;else{const a=vh*.42,total=a+track.offsetHeight-vh;p=clamp((a-r.top)/total)}
 if(!small&&track.offsetHeight<vh*1.3)p=1;
 const e=ease(p),pr=panel.getBoundingClientRect();inView=pr.bottom>40&&pr.top<vh-40;
 panel.style.transform=small?'':`scale(${1-.045*clamp((p-.2)/.8)})`;
 const live=p>.13;if(live!=brow.classList.contains('live')){brow.classList.toggle('live',live);$('#u').textContent=live?'aired.sh/p/q3-northwind':'aired.sh';if(live)count()}
 const c=ease(clamp(p/.11));chip.style.transform=`translate(${748+(384-748)*c}px,${150+(150-150)*c}px) rotate(${6*(1-c)}deg) scale(${1-.08*c})`;$('.zone').classList.toggle('hot',c>.35&&!live);
 W.forEach(w=>{const o=L.o[w.k],on=w.k=='seen'?seen:p>=o.at;w.el.classList.toggle('on',on);if(zoomed===w)return;place(w,e)});
 $('.menubar').classList.toggle('on',p>.16);dock.classList.toggle('on',p>.26);
 const run=small?inView:(p>.12&&inView);if(run&&!playing){play()}else if(!run&&playing)stop();
}
function place(w,e=ease(p)){const o=L.o[w.k],s=o.s0?o.s0+(o.s1-o.s0)*e:1,q=1-e;w.el.style.transformOrigin='50% 50%';w.el.style.transform=`translate(${o.x+(o.fx||0)*q+w.dx}px,${o.y+(o.fy||0)*q+w.dy-(o.s0?26*e:0)}px) scale(${s})`}
/* click to zoom, drag to move */
function zoom(w){if(zoomed)unzoom();zoomed=w;const o=L.o[w.k],s=Math.min(L.h*.9/o.h,L.w*.82/o.w,1.75);w.el.classList.add('anim','zoom');scrim.classList.add('on');w.el.style.transform=`translate(${(L.w-o.w)/2}px,${(L.h-o.h)/2}px) scale(${s})`}
function unzoom(){if(!zoomed)return;const w=zoomed;zoomed=null;scrim.classList.remove('on');w.el.classList.remove('zoom');place(w);setTimeout(()=>w.el.classList.remove('anim'),500)}
scrim.addEventListener('click',unzoom);addEventListener('keydown',e=>{if(e.key=='Escape')unzoom()});
W.forEach(w=>{let s=null,moved=false;const inner=e=>e.target.closest('button,[data-go],a');
 w.el.addEventListener('pointerdown',e=>{if(small||e.button||inner(e))return;moved=false;s={x:e.clientX,y:e.clientY,dx:w.dx,dy:w.dy};if(e.pointerType=='mouse')w.el.setPointerCapture(e.pointerId)});
 w.el.addEventListener('pointermove',e=>{if(!s||zoomed===w||e.pointerType!='mouse')return;const x=e.clientX-s.x,y=e.clientY-s.y;if(!moved&&Math.hypot(x,y)<5)return;moved=true;w.el.classList.add('drag');const o=L.o[w.k];w.dx=clamp(s.dx+x/k,-o.x-o.w*.6,L.w-o.x-o.w*.4);w.dy=clamp(s.dy+y/k,36-o.y,L.h-o.y-80);w.el.style.zIndex=20;place(w)});
 const up=e=>{if(!s)return;s=null;w.el.classList.remove('drag');if(!moved&&e.type=='pointerup'&&w.k!='seen'){zoomed===w?unzoom():zoom(w)}};
 w.el.addEventListener('pointerup',up);w.el.addEventListener('pointercancel',up);
 w.el.addEventListener('keydown',e=>{if((e.key=='Enter'||e.key==' ')&&e.target===w.el&&!small){e.preventDefault();zoomed===w?unzoom():zoom(w)}})});
/* buttons */
const go=y=>scrollTo({top:y,behavior:calm?'auto':'smooth'}),topOf=()=>track.getBoundingClientRect().top+scrollY;
function toStart(){unzoom();go(Math.max(0,topOf()-innerHeight*.4))}
document.addEventListener('click',e=>{const g=e.target.closest('[data-go]');if(g){e.preventDefault();small?track.scrollIntoView({behavior:'smooth'}):go(topOf()+innerHeight*.32)}
 const c=e.target.closest('[data-copy]');if(c){const t=c.dataset.label||(c.dataset.label=c.textContent);const done=()=>{c.textContent='Copied';setTimeout(()=>c.textContent=t,1500)};navigator.clipboard?.writeText(c.dataset.copy).then(done,()=>{})}
 const a=e.target.closest('a[href="#"]');if(a)e.preventDefault()});
function count(){if(calm)return;const t0=performance.now();(function f(t){const q=ease(clamp((t-t0)/900));$$('.rep [data-n]').forEach(b=>b.textContent=(b.dataset.pre||'')+Math.round(+b.dataset.n*q).toLocaleString('en-US'));if(q<1)requestAnimationFrame(f)})(t0)}
/* the story: chat, then email, then Sam's phone, on a loop */
let playing=false,run=0,app='claude';
const log=$('#log'),ty=$('#ty'),mt=$('#mt'),scr=$('.scr'),snd=$('#send');
const AIR='<svg viewBox="0 0 32 32"><use href="#i-aired"/></svg>',LINK='aired.sh/p/q3-northwind';
const TICK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.500 4.500L19 7.500"/></svg>';
function setApp(n){app=n;const a=APPS[n],f=$('.chat').style;f.setProperty('--cbg',a.bg);f.setProperty('--cub',a.ub);f.setProperty('--cac',a.ac);$('#cicon').setAttribute('d',a.d);$('#cname').textContent=a.n;$$('.dock .ai').forEach(t=>t.classList.toggle('cur',t.dataset.k==n))}
function add(h,cls=''){const d=document.createElement('div');d.className='m '+cls;d.innerHTML=h;log.append(d);return d}
function reset(){log.innerHTML='<div class="hi"><svg viewBox="0 0 24 24"><path fill="currentColor" d="'+APPS[app].d+'"/></svg>What are we making?</div>';ty.textContent='Reply to '+APPS[app].n;ty.classList.add('e');mt.textContent='Hi Sam,';scr.dataset.s='inbox';scr.classList.remove('tap','press');snd.className='send';snd.textContent='Send';seen=false}
const ASK='Turn these numbers into a one-page report for Sam, and give me a link.',FILE='<br><span class="file"><i>X</i>Q3 numbers.xlsx</span>',
 CARD=`Done. Anyone with this link can open it. No app, no sign-up.<div class="lk"><span class="a">${AIR}</span><b>${LINK}</b><button type="button" data-copy="https://aired.sh/template-files/monthly-report">Copy link</button></div>`,
 BODY='Hi Sam,\n\nHere’s the Q3 report. It opens fine on your phone:\n',END='\n\nThanks,\nMaya',STEPS=['Read Q3 numbers.xlsx','Made the report','Published with aired'];
function finish(){reset();log.innerHTML='';add(ASK+FILE,'u');add(STEPS.map(s=>`<div class="step ok"><span class="d">${TICK}</span><span class="t">${s}</span></div>`).join(''),'steps');add(CARD);mt.innerHTML=BODY+`<u>${LINK}</u>`+END;scr.dataset.s='open';seen=true}
function stop(){playing=false;run++}
async function play(){const id=++run;playing=true;if(calm){finish();W.forEach(w=>w.k=='seen'&&w.el.classList.add('on'));return}
 const wait=ms=>new Promise((y,n)=>setTimeout(()=>id===run?y():n(0),ms));
 const type=async(el,t,sp,pre='')=>{for(let i=1;i<=t.length;i+=2){el.innerHTML=pre+t.slice(0,i)+'<span class="caret"></span>';await wait(sp)}el.innerHTML=pre+t};
 try{for(;;){reset();draw();await wait(500);
  ty.classList.remove('e');await type(ty,ASK,34);await wait(260);$('#go').classList.add('hit');await wait(130);$('#go').classList.remove('hit');
  ty.textContent='Reply to '+APPS[app].n;ty.classList.add('e');log.innerHTML='';add(ASK+FILE,'u');await wait(500);
  const box=add('','steps');for(const [i,s] of ['Reading Q3 numbers.xlsx','Making the report',app=='gpt'?'Getting the file ready':'Publishing with aired'].entries()){const d=document.createElement('div');d.className='step m';d.innerHTML=`<span class="d"><i class="spin"></i></span><span class="t">${s}</span>`;box.append(d);await wait(i==1?1050:800);d.classList.add('ok');d.innerHTML=`<span class="d">${TICK}</span><span class="t">${i==2&&app=='gpt'?'File ready to paste into aired':STEPS[i]}</span>`}
  await wait(200);add(app=='gpt'?CARD.replace('Done. Anyone with this link can open it. No app, no sign-up.','Paste it on aired and anyone with the link can open it.'):CARD);await wait(900);
  await type(mt,BODY.slice(7),22,'Hi Sam,');mt.innerHTML=BODY+`<u>${LINK}</u>`;await wait(300);mt.innerHTML+=END;await wait(650);
  snd.classList.add('hit');await wait(150);snd.className='send done';snd.textContent='Sent';await wait(500);
  scr.dataset.s='new';await wait(1200);scr.classList.add('tap');await wait(200);scr.dataset.s='letter';scr.classList.remove('tap');await wait(1700);scr.classList.add('press');await wait(170);scr.classList.remove('press');scr.dataset.s='open';await wait(900);seen=true;draw();await wait(9000)}}catch(_){}}
/* slow stars in the panel, like dust */
function stars(){const c=$('.stage canvas'),x=c.getContext('2d');c.width=L.w;c.height=L.h;x.clearRect(0,0,L.w,L.h);let s=7;const R=()=>(s=s*16807%2147483647)/2147483647;for(let i=0;i<34;i++){const y=L.h*(.45+.5*R());x.fillStyle=`rgba(255,255,255,${.25+.6*R()})`;x.beginPath();x.arc(R()*L.w,y,.8+1.5*R(),0,7);x.fill()}}
new IntersectionObserver(draw0,{threshold:[0,.2,.6]}).observe(panel);setInterval(draw0,1000);document.addEventListener('visibilitychange',draw0);addEventListener('pageshow',draw0);
const clock=()=>$('#clock').textContent=new Date().toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'}).replace(',','')+'  '+new Date().toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});clock();setInterval(clock,20000);
let tick=false;addEventListener('scroll',()=>{if(!tick){tick=true;requestAnimationFrame(()=>{tick=false;if(zoomed)unzoom();draw()})}},{passive:true});
setApp('claude');reset();addEventListener('resize',size);size();
})();

(()=>{const q=(s,r=document)=>[...r.querySelectorAll(s)];

})();
(()=>{const q=(s,r=document)=>[...r.querySelectorAll(s)],calm=matchMedia('(prefers-reduced-motion:reduce)').matches;
const seen=(el,f,o)=>new IntersectionObserver((e,ob)=>{if(e.at(-1).isIntersecting){f();ob.disconnect()}},o||{threshold:.4}).observe(el);
/* problem: flips to the fix once, then it is yours */
const pb=document.querySelector('.pbs');let mine=false;const set=v=>{pb.dataset.on=v;q('[data-pb]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.pb==v))};
q('[data-pb]').forEach(b=>b.addEventListener('click',()=>{mine=true;set(b.dataset.pb)}));seen(pb,()=>setTimeout(()=>mine||set('b'),2600));
const gl=document.querySelector('[data-globe]');seen(gl,()=>gl.classList.add('in'),{threshold:.25});setTimeout(()=>{if(gl.getBoundingClientRect().top<0)gl.classList.add('in')},1500);
/* panels */
q('[data-pn]').forEach(p=>{const t=q('.tabs button',p),x=q('.ptx',p),s=q('.psc',p);let n=0,tm,on=false,own=false;
const show=i=>{n=i;t.forEach((b,k)=>b.setAttribute('aria-pressed',k==i));x.forEach((b,k)=>b.classList.toggle('on',k==i));s.forEach((b,k)=>b.classList.toggle('on',k==i))};
const run=()=>{clearTimeout(tm);const go=on&&!own&&!calm&&innerWidth>760;p.classList.toggle('auto',go);if(go)tm=setTimeout(()=>{show((n+1)%t.length);run()},5500)};
t.forEach((b,i)=>b.addEventListener('click',()=>{own=true;show(i);run()}));
p.querySelector('.pl').addEventListener('focusin',()=>{own=true;run()});
new IntersectionObserver(e=>{const v=e.at(-1).isIntersecting;if(v!=on){on=v;run()}},{threshold:.45}).observe(p)});
const bar=document.querySelector('[data-bar]'),pns=q('[data-pn]'),ln=q('a',bar),top=document.querySelector('.top');
const tick=()=>{const a=pns[0].getBoundingClientRect(),z=pns.at(-1).getBoundingClientRect(),h=innerHeight*.5,P=Math.max(0,Math.min(1,(h-a.top)/(z.bottom-a.top)));bar.style.setProperty('--p',P);let k=0;pns.forEach((p,i)=>{if(p.getBoundingClientRect().top<h)k=i});ln.forEach((l,i)=>l.classList.toggle('on',i==k));
const b=bar.getBoundingClientRect();top.style.visibility=b.top<64&&z.bottom>80?'hidden':'';bar.style.opacity=z.bottom<60?0:1;bar.style.pointerEvents=z.bottom<60?'none':''};
addEventListener('scroll',()=>requestAnimationFrame(tick),{passive:true});addEventListener('resize',tick);tick();
/* deck */
const d=document.querySelector('[data-tdeck]'),c=q('.dk',d),ch=q('.chs button');let m=0,hold=false,vis=false;
const pick=i=>{m=i;c.forEach((e,k)=>{const r=(k-i+c.length)%c.length;e.style.setProperty('--k',r);e.classList.toggle('top',r==0);e.tabIndex=r?-1:0});ch.forEach((b,k)=>b.setAttribute('aria-pressed',k==i))};
ch.forEach((b,i)=>b.addEventListener('click',()=>{hold=true;pick(i)}));pick(0);new IntersectionObserver(e=>vis=e.at(-1).isIntersecting,{threshold:.4}).observe(d);
d.addEventListener('pointerenter',()=>hold=true);if(!calm)setInterval(()=>{if(vis&&!hold)pick((m+1)%c.length)},3800);
})();
(()=>{const q=(s,r=document)=>[...r.querySelectorAll(s)],calm=matchMedia('(prefers-reduced-motion:reduce)').matches;
/* pictures start when their panel is on screen, and replay when a tab opens */
q('[data-pn]').forEach(p=>{let tms=[];const later=(f,m)=>tms.push(setTimeout(f,m));
const play=()=>{tms.forEach(clearTimeout);tms=[];if(calm||!p.classList.contains('live'))return;const s=p.querySelector('.psc.on');
q('[data-ty]',s).forEach(u=>{const t=u.dataset.t||(u.dataset.t=u.textContent);u.textContent='';[...t].forEach((c,i)=>later(()=>u.textContent=t.slice(0,i+1),+u.dataset.ty+i*55))});
q('[data-cnt]',s).forEach(u=>{const n=+u.dataset.cnt;for(let i=0;i<=n;i++)later(()=>u.textContent=i,400+i*90)});
q('[data-ex]',s).forEach(x=>{const it=q('i',x),l=s.querySelector('[data-exl]'),set=i=>{it.forEach((e,k)=>e.classList.toggle('on',k==i));l.textContent=it[i].dataset.x};set(0);[1,2,4,2].forEach((k,n)=>later(()=>set(k),900+n*1050))})};
new IntersectionObserver(e=>{const v=e.at(-1).isIntersecting;if(v&&!p.classList.contains('live')){p.classList.add('live');play()}},{threshold:.22}).observe(p);
const mo=new MutationObserver(m=>{if(m.some(x=>x.target.classList.contains('on')))play()});q('.psc',p).forEach(s=>mo.observe(s,{attributes:true,attributeFilter:['class']}))});
/* problem: keeps switching until someone clicks */
const pb=document.querySelector('.pbs');let vis=false,mine=false;q('[data-pb]').forEach(b=>b.addEventListener('click',()=>mine=true));new IntersectionObserver(e=>vis=e.at(-1).isIntersecting,{threshold:.4}).observe(pb);
if(!calm)setInterval(()=>{if(vis&&!mine){const v=pb.dataset.on=='a'?'b':'a';pb.dataset.on=v;q('[data-pb]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.pb==v))}},5200);
/* net of dots on the colour band */
const c=document.querySelector('.n-net'),x=c.getContext('2d');let W,H,D,on=false,n=[];
const size=()=>{D=Math.min(2,devicePixelRatio||1);W=c.clientWidth;H=c.clientHeight;c.width=W*D;c.height=H*D;n=[];const m=W<800?18:52;for(let i=0;i<m;i++){const L=i%2,s=Math.random();n.push({x:L?W*(.02+.22*s):W*(.76+.22*s),y:H*(.02+.62*Math.random()),a:Math.random()*6.3,v:.1+.22*Math.random(),r:1.2+3*Math.random()*Math.random()})}};
const draw=()=>{x.setTransform(D,0,0,D,0,0);x.clearRect(0,0,W,H);for(let i=0;i<n.length;i++){const p=n[i];if(!calm){p.a+=(Math.random()-.5)*.09;p.x+=Math.cos(p.a)*p.v;p.y+=Math.sin(p.a)*p.v;const l=p.x<W/2?0:W*.74,h=p.x<W/2?W*.26:W;if(p.x<l||p.x>h)p.a=Math.PI-p.a;if(p.y<0||p.y>H*.66)p.a=-p.a;p.x=Math.max(l,Math.min(h,p.x));p.y=Math.max(0,Math.min(H*.66,p.y))}
for(let j=i+1;j<n.length;j++){const o=n[j],d=Math.hypot(p.x-o.x,p.y-o.y);if(d<120){x.strokeStyle='rgba(255,255,255,'+.28*(1-d/120)+')';x.lineWidth=1;x.beginPath();x.moveTo(p.x,p.y);x.lineTo(o.x,o.y);x.stroke()}}
x.fillStyle='rgba(255,255,255,.6)';x.beginPath();x.arc(p.x,p.y,p.r,0,7);x.fill()}};
const loop=()=>{if(!on)return;draw();requestAnimationFrame(loop)};size();draw();addEventListener('resize',()=>{size();draw()});
new IntersectionObserver(e=>{const v=e.at(-1).isIntersecting;if(v&&!on&&!calm){on=true;loop()}else if(!v)on=false}).observe(c);
/* hero dust drifts */
const h=document.querySelector('.stage canvas');if(h&&!calm){const k=h.getContext('2d'),s=Array.from({length:38},()=>({x:Math.random(),y:.42+.55*Math.random(),r:.8+1.6*Math.random(),o:.25+.6*Math.random(),v:.00004+.0001*Math.random(),w:Math.random()*6}));let go=true;new IntersectionObserver(e=>{const v=e.at(-1).isIntersecting;if(v&&!go){go=true;f()}else if(!v)go=false}).observe(h);
const f=()=>{if(!go)return;k.clearRect(0,0,h.width,h.height);const t=performance.now()/1000;for(const d of s){d.y-=d.v;if(d.y<.38)d.y=.98;k.fillStyle='rgba(255,255,255,'+d.o*Math.min(1,(d.y-.38)*8)+')';k.beginPath();k.arc((d.x+.006*Math.sin(t*.4+d.w))*h.width,d.y*h.height,d.r,0,7);k.fill()}requestAnimationFrame(f)};f()}
})();

(()=>{document.querySelectorAll('[data-reveal-row]').forEach(r=>[...r.children].forEach((c,i)=>c.style.setProperty('--i',i)));
const o=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting||e.boundingClientRect.top<0){e.target.classList.add('in');o.unobserve(e.target)}}),{rootMargin:'0px 0px -8% 0px'});
document.querySelectorAll('[data-reveal],[data-reveal-row]').forEach(e=>o.observe(e))})();

/* Publish sheet: opens the site's own form (app.js does the publishing). Any
   [data-publish] button, the box in the hero, a pasted page or a dropped file opens it. */
(() => {
  const d = document.getElementById("pub"), box = document.getElementById("html-input"), file = document.getElementById("file-input"), card = document.getElementById("result-card");
  if (!d || !box) return;
  const open = () => { if (!d.open) d.showModal(); setTimeout(() => (card.style.display === "none" ? box : document.getElementById("copy-url-btn")).focus(), 60); };
  const fresh = () => { if (card.style.display !== "none") document.getElementById("new-btn").click(); };
  document.addEventListener("click", (e) => {
    const t = e.target.closest && e.target.closest('[data-publish],.pbox .zone,.pbox [data-go],.pbox .row span:first-child');
    if (!t || (t.href && (e.metaKey || e.ctrlKey || e.shiftKey))) return;
    e.preventDefault(); e.stopImmediatePropagation(); open();
  }, true);
  /* the hero window zooms on press, so the box claims its own presses first */
  for (const k of ["pointerdown", "pointerup"]) document.addEventListener(k, (e) => { if (e.target.closest && e.target.closest(".pbox .zone")) e.stopPropagation(); }, true);
  d.querySelector("[data-close]").addEventListener("click", () => d.close());
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  /* after publishing, show only the link */
  new MutationObserver(() => d.classList.toggle("done", card.style.display !== "none")).observe(card, { attributes: true, attributeFilter: ["style"] });
  let depth = 0;
  const files = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  const zone = (on) => { document.querySelector(".pbox .zone")?.classList.toggle("hot", on); d.classList.toggle("over", on); };
  addEventListener("dragenter", (e) => { if (files(e)) { e.preventDefault(); depth++; zone(true); } });
  addEventListener("dragover", (e) => { if (files(e)) e.preventDefault(); });
  addEventListener("dragleave", (e) => { if (files(e) && --depth <= 0) { depth = 0; zone(false); } });
  addEventListener("drop", (e) => {
    if (!files(e)) return;
    depth = 0; zone(false);
    if (e.target.closest && e.target.closest(".paste-area")) return; /* app.js handles its own box */
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (!f) return;
    open(); fresh();
    const dt = new DataTransfer(); dt.items.add(f); file.files = dt.files; file.dispatchEvent(new Event("change"));
  });
  addEventListener("paste", (e) => {
    if (e.target.closest && e.target.closest("input,textarea")) return;
    const text = e.clipboardData.getData("text");
    if (!/<[a-z!][\s\S]*>/i.test(text)) return;
    e.preventDefault(); open(); fresh(); box.value = text; box.dispatchEvent(new Event("input"));
  });
  const hash = () => { if (location.hash === "#publish") open(); };
  addEventListener("hashchange", hash); hash();
})();
