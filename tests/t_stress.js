const d=process.argv[2]; ['core','eqdata','strategy','game','river_cfr','street_cfr','cfvn_leaf','pushfold_cfr','preflop_data','evaluate','table_br','session'].forEach(f=>require(d+'/js/'+f+'.js')); const PT=globalThis.PT;
const N=+process.argv[3]||300; PT.seed(+process.argv[4]||7);
const times=[[],[],[],[]], errs={}; let hands=0, decisions=0, bad=0, showdowns=0; const sits={};
const lossBy={}; const tables={};
for(let k=0;k<N;k++){
  const format=PT.rnd()<0.5?'cash':'mtt', tableSize=PT.pick([2,6,6,9]), stage=PT.pick(['chip','bubble','final']);
  const mode=PT.rnd()<0.25?'natural':'random';
  let G;
  try{
    if(mode==='natural'){ const key=format+tableSize+stage; tables[key]=tables[key]||PT.newTable({format,tableSize,stage,depth:100,villainType:'mix'}); G=PT.setupNatural(tables[key]); }
    else G=PT.setupSpot({mode,format,tableSize,stage,depth:PT.pick([40,100,100,200]),villainType:'mix'});
    if(G.meta.sit) sits[G.meta.sit]=(sits[G.meta.sit]||0)+1;
    const start=G.players.reduce((a,p)=>a+p.start,0);
    let guard=0;
    while(!G.over && guard++<200){
      const a=PT.stepAction(G);
      if(a){ PT.act(G,a.i,a.kind,a.to); continue; }
      const h=G.toAct; const t0=performance.now(); const E=PT.evaluate(G,h); const dt=performance.now()-t0; times[G.street].push(dt);
      if(E.opts.some((o,i)=>!isFinite(E.res.base[i].ev))) throw new Error('NaN EV '+E.opts.map(o=>o.label).join(','));
      let ch;
      const r=PT.rnd();
      if(r<0.5){ const gb=PT.grade(G,h,E,E.opts[0]); ch=E.opts[gb.bestI]; }
      else if(r<0.85) ch=PT.pick(E.opts);
      else { const L=PT.legal(G,h); if(L.canRaise){ ch={kind:'raise',to:Math.round(L.minTo+(L.maxTo-L.minTo)*PT.rnd()*0.5)}; } else ch=E.opts[0]; }
      const g=PT.grade(G,h,E,ch); decisions++;
      if(!(g.loss>=0)||g.idx<0) throw new Error('bad grade '+JSON.stringify(g));
      const c=PT.decisionContext(G,h); lossBy[c]=(lossBy[c]||0)+1;
      PT.act(G,h,ch.kind,ch.to);
    }
    if(!G.over) throw new Error('hand did not finish');
    const end=G.players.reduce((a,p)=>a+p.stack,0)+0;
    const net=G.results.net.reduce((a,b)=>a+b,0);
    if(Math.abs(net + (G.deadAnte||0)*0) > 0 && Math.abs(end - start) > (G.deadAnte||0)+1) { bad++; if(bad<4) console.log('chip mismatch', format, tableSize, start, end, G.deadAnte, net); }
    if(G.results.showdown) showdowns++;
    hands++;
  }catch(e){ const m=e.message.slice(0,90); errs[m]=(errs[m]||0)+1; if(errs[m]===1) console.log('ERR',format,tableSize,stage,mode,G&&G.meta&&G.meta.sit, e.stack.split('\n').slice(0,4).join(' | ')); }
}
const st=a=>a.length?('n='+a.length+' avg='+(a.reduce((x,y)=>x+y,0)/a.length).toFixed(1)+'ms max='+Math.max(...a).toFixed(0)+'ms'):'-';
console.log('hands',hands,'decisions',decisions,'showdowns',showdowns,'chip mismatches',bad);
['pre','flop','turn','river'].forEach((s,i)=>console.log(s,st(times[i])));
console.log('errors',errs); console.log('sits',JSON.stringify(sits)); console.log(JSON.stringify(lossBy));
