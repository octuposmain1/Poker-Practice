const d=process.argv[2]; ['core','eqdata','strategy','game','river_cfr','street_cfr','cfvn_leaf','pushfold_cfr','preflop_data','evaluate','table_br','session','runs'].forEach(f=>require(d+'/js/'+f+'.js')); const PT=globalThis.PT;
PT.initStrategy && PT.initStrategy();
PT.seed(+process.argv[3]||11);
const useEval = process.argv[4]==='eval';
function playHand(G, decs){
  let guard=0; const hiList=[];
  while(!G.over && guard++<300){
    const a=PT.stepAction(G);
    if(a){ PT.act(G,a.i,a.kind,a.to); continue; }
    const h=G.toAct; let ch;
    hiList.push(G.history.filter(x=>x.kind!=='post').length);
    if(useEval){ const E=PT.evaluate(G,h); const g=PT.grade(G,h,E,E.opts[0]); ch=E.opts[g.bestI]; decs.n++; }
    else { ch=PT.botDecide(G,h); decs.n++; }
    PT.act(G,h,ch.kind,ch.to);
  }
  if(!G.over) throw new Error('hand stuck');
  return hiList;
}
function runOne(c){
  const run=PT.createRun(c); const total=run.players.reduce((a,p)=>a+p.chips,0);
  let hands=0, t0=Date.now(), lastHand=null, lastHi=null, events=[];
  while(run.status==='live' && hands<3000){
    const G=PT.runSetupHand(run);
    const decs={n:0,loss:0,good:0};
    const hi=playHand(G,decs);
    if(hi.length){ lastHand=PT.handData(G); lastHi=hi; }
    const ev=PT.runAfterHand(run,G,decs); events.push(...ev);
    hands++;
    if(run.kind!=='cash'){ const s=run.players.reduce((a,p)=>a+p.chips,0); if(s!==total) throw new Error('chips not conserved '+s+' vs '+total+' hand '+hands); }
    // structural checks
    const seated=new Set(); for(const t of run.tables) for(const pid of t.seats) if(pid!=null){ if(seated.has(pid)) throw new Error('double seated '+pid); seated.add(pid); }
    for(const p of run.players) if(!p.out && run.kind!=='cash' && !seated.has(p.pid)) throw new Error('alive player not seated '+p.pid);
    if(run.kind!=='cash' && !run.players[0].out && !PT.heroTable(run)) throw new Error('hero not seated');
    const maxT=Math.max(...run.tables.map(t=>t.seats.filter(x=>x!=null&&!run.players[x].out).length)), minT=Math.min(...run.tables.map(t=>t.seats.filter(x=>x!=null&&!run.players[x].out).length));
    if(run.tables.length>1 && maxT-minT>1 && !run.players[0].out) throw new Error('unbalanced '+maxT+' '+minT);
  }
  const outs=run.players.filter(p=>p.out).map(p=>p.out).sort((a,b)=>a-b);
  const dup=outs.length!==new Set(outs).size;
  return {kind:c.kind, field:run.cfg.field, struct:c.struct, hands, ms:Date.now()-t0, status:run.status, place:run.place, prize:run.prize&&+run.prize.toFixed(3), level:run.level+1, left:PT.remaining(run), dupPlaces:dup, net:run.heroNet&&+run.heroNet.toFixed(1), events:events.length, sample:events.slice(-4), lastHand, lastHi};
}
const cases=[
 {kind:'cash',size:6,depth:100,hands:50,opp:'mix'},
 {kind:'sng',size:6,struct:'turbo',opp:'mix'},
 {kind:'sng',size:9,struct:'standard',opp:'mix'},
 {kind:'sng',size:9,struct:'hyper',opp:'mix'},
 {kind:'mtt',size:9,field:45,struct:'turbo',opp:'mix'},
 {kind:'mtt',size:6,field:180,struct:'hyper',opp:'mix'},
 {kind:'mtt',size:9,field:180,struct:'standard',opp:'mix'},
];
let keep=null;
for(const c of cases){ const r=runOne(c); keep=keep||r; const {lastHand,lastHi,...o}=r; console.log(JSON.stringify(o)); if(r.lastHand) keep=r; }
// drill reproduction
const h=keep.lastHand, rec={hand:h, sit:null, label:'x', dec:keep.lastHi.map(hi=>({hi}))};
for(const type of ['exact','newcards','newboard']){
  if(!PT.canDrill(rec,type)){ console.log(type,'not available'); continue; }
  for(let k=0;k<rec.dec.length;k++){
    const G=PT.drillHand(rec,type,k); let guard=0;
    while(!G.over && guard++<300){ const a=PT.stepAction(G); if(!a) break; PT.act(G,a.i,a.kind,a.to); }
    const at=G.history.filter(x=>x.kind!=='post').length;
    const ok = type==='newboard' ? (G.street>=1||G.over) : at===rec.dec[k].hi;
    const same = type==='exact' ? (JSON.stringify(G.players[G.hero].hand)===JSON.stringify(h.holes[h.hero]) && G.board.every((c,i)=>c===h.board[i])) : true;
    console.log(type,k,'hi',rec.dec[k].hi,'at',at,'toAct hero',G.toAct===G.hero,'street',G.street,ok&&same?'OK':'MISMATCH', type==='newboard'?'hero '+JSON.stringify(G.players[G.hero].hand)+' vs '+JSON.stringify(h.holes[h.hero]):'');
    if(type==='newboard') break;
  }
}
// replay
for(let s=0;s<=h.acts.length;s++){ const G=PT.replayState({hand:h},s); if(s===h.acts.length) console.log('replay end over',G.over,'board',G.board.length,'vs',h.board.length); }
