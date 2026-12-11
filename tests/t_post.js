const d=process.argv[2]; ['core','eqdata','strategy','game','river_cfr','street_cfr','cfvn_leaf','pushfold_cfr','preflop_data','evaluate','table_br','session'].forEach(f=>require(d+'/js/'+f+'.js')); const PT=globalThis.PT;
function run(sit,hero,board,label){
  PT.seed(5);
  const G=PT.setupSpot({mode:'pick',format:'cash',tableSize:6,depth:100,sit,villainType:'reg',heroCards:PT.parseCards(hero),board:PT.parseCards(board)});
  let a,g=0; while(!G.over&&(a=PT.stepAction(G))&&g++<60) PT.act(G,a.i,a.kind,a.to);
  if(G.over){console.log(label,'hand over early');return;}
  const E=PT.evaluate(G,G.toAct);
  console.log('==',label,sit,PT.POS[G.n][G.toAct],hero,'board',G.board.map(PT.cardStr).join(''),'pot',(PT.potOf(G)/100).toFixed(1),'toCall',(E.toCall/100).toFixed(1),'eqNow',E.eqNow&&E.eqNow.toFixed(2));
  E.opts.forEach((o,k)=>console.log('   ',o.label.padEnd(22),E.res.base[k].ev.toFixed(2)));
}
run('riverValue','AhKh','Kd7c2s9h3d','TPTK river');
run('riverValue','7h7d','Kd7c2s9h3d','set river');
run('riverValue','QhJh','Kd7c2s9h3d','air river');
run('riverCatch','AhKh','Kd7c2s9h3d','TPTK vs bet');
run('riverCatch','4h4s','Kd7c2s9h3d','44 vs bet');
run('riverCatch','QhJh','Kd7c2s9h3d','air vs bet');
run('cbetIP','AhKh','Kd7c2s','TPTK cbet');
run('cbetIP','6h5h','Kd7c2s','air cbet');
run('vsCbet','JhTh','9h8c2h','combo draw vs cbet');
run('vsCbet','4c3d','KdQc9s','air vs cbet');
run('turnBarrel','AhQh','Kd7c2sJh','gutshot+nfd turn');
