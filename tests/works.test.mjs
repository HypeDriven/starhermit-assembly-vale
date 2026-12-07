import test from 'node:test';
import assert from 'node:assert/strict';
import C from '../js/content.js';
import R from '../js/rules.js';
import Store from '../js/store.js';

function order(i) {
 let s=R.createGame(C.workCfg(i));
 return {
  get s(){return s;},
  command(cmd){
   const r=R.applyCommand(s,cmd);
   assert.ok(r.ok,JSON.stringify(cmd)+': '+r.reason);
   s=r.state;
   return r.events;
  },
  place(x,y,kind='belt',dir='E',layer=0,recipe){
   return this.command({type:'place',x,y,kind,dir,layer,recipe});
  },
  run(n=1){const r=R.simulate(s,n);s=r.state;return r.events;},
  east(min,max,y,layer=0){for(let x=min;x<=max;x++)this.place(x,y,'belt','E',layer);},
 };
}

test('delivery unlocks paint, independent networks show stalled input, and traced water and power complete the order',()=>{
 const w=order(0);
 const paint={type:'place',x:3,y:2,kind:'machine',dir:'E',recipe:'painter'};
 assert.equal(R.applyCommand(w.s,paint).reason,'research-locked');
 w.east(1,6,0);w.place(7,0,'belt','S');
 w.run(18);
 assert.equal(w.s.progress.ore>=2,true);
 assert.equal(w.s.research,1);
 w.place(1,2);w.place(2,2);w.command(paint);w.east(4,6,2);w.place(7,2,'belt','N');
 w.run(5);
 assert.equal(R.machineStatus(w.s,3,2,0).reason,'dry');
 w.place(3,3,'pipe');
 w.run(3);
 assert.equal(R.machineStatus(w.s,3,2,0).reason,'unpowered');
 w.place(4,3,'power');w.place(4,2,'power');
 w.run(40);
 assert.ok(w.s.terminal?.won);
 assert.equal(w.s.progress.painted_plate,3);
 assert.equal(w.s.progress.plate,undefined);
});

test('a splitter emits both physical parts and a stacker waits for either missing piece',()=>{
 const w=order(1);
 w.place(1,1);w.place(2,1,'machine','E',0,'splitter');w.east(3,5,1);
 w.place(6,1,'machine','E',0,'stacker');
 w.run(14);
 assert.equal(R.machineStatus(w.s,2,1,0).reason,'jammed');
 assert.equal(R.machineStatus(w.s,6,1,0).reason,'waiting-part');
 w.east(2,5,2);w.place(6,2,'belt','N');
 w.run(37);
 assert.ok(w.s.terminal?.won);
 assert.equal(w.s.progress.panel,3);
});

test('paired haul pads carry ore over six disconnected tiles without bypassing travel ticks',()=>{
 const w=order(2);
 w.place(1,1,'haul');w.place(7,1,'haul');w.place(8,1);
 w.run(4);
 assert.equal(w.s.progress.ore,0);
 assert.ok(w.s.grid[1][1].itemRef);
 w.run(28);
 assert.equal(w.s.progress.ore,5);
 assert.ok(w.s.terminal?.won);
});

test('an upper belt carries wool through a cell used by the ground ore line',()=>{
 const w=order(3);
 w.east(1,6,1);
 w.place(3,2,'lift','N');w.place(3,1,'belt','N',1);w.place(3,0,'lift','E',1);
 w.east(4,6,0);w.place(7,0,'belt','S');
 assert.equal(w.s.grid[1][3].dir,'E');
 assert.equal(w.s.upper[1][3].dir,'N');
 w.run(45);
 assert.ok(w.s.terminal?.won);
 assert.ok(w.s.progress.wool>=4&&w.s.progress.ore>=4);
});

test('an expedition reserves its tile, unlocks a robot, and returns raw material for Glassworks',()=>{
 const w=order(4);
 assert.equal(R.applyCommand(w.s,{type:'expedition'}).reason,'research-locked');
 assert.equal(R.applyCommand(w.s,{type:'place',x:0,y:3,kind:'belt'}).reason,'expedition-pad');
 w.east(1,6,1);w.run(15);
 assert.equal(w.s.research,1);
 w.command({type:'expedition'});
 w.place(1,3,'robot');w.place(3,3,'machine','E',0,'glassworks');
 w.east(4,6,3);w.place(7,3,'belt','N');w.place(7,2,'belt','N');
 assert.equal(w.s.expedition.remaining,5);
 assert.equal(w.s.grid[3][0],null);
 w.run(4);
 assert.equal(w.s.grid[3][0],null);
 w.run(1);
 assert.equal(w.s.grid[3][0].item,'quartz');
 w.run(45);
 assert.ok(w.s.terminal?.won);
 assert.equal(w.s.progress.lens,3);
});

test('a stamp preserves directions, costs gold and ticks, and applies all or nothing',()=>{
 const w=order(3);
 w.place(1,0);w.place(2,0);w.place(3,0,'belt','S');
 const pieces=R.copyStamp(w.s,1,0,3,0,0);
 assert.equal(pieces.at(-1).dir,'S');
 const before=R.hashState(w.s);
 const rejected=R.applyCommand(w.s,{type:'stamp',x:2,y:0,pieces});
 assert.equal(rejected.reason,'cell-occupied');
 assert.equal(R.hashState(rejected.state),before);
 assert.deepEqual(R.stampQuote(w.s,pieces),{gold:18,ticks:1});
 const gold=w.s.gold,tick=w.s.tick;
 w.command({type:'stamp',x:1,y:1,pieces});
 assert.equal(w.s.gold,gold-18);assert.equal(w.s.tick,tick+1);
 assert.equal(w.s.grid[1][3].dir,'S');
 const progress=Store.fresh().progress,id=Store.saveStamp(progress,pieces,10);
 assert.ok(id);
 const saved=Store.fromData({v:1,progress});
 assert.deepEqual(Store.stamps(saved.progress)[0][1].pieces,pieces);
 Store.deleteStamp(progress,id,12);
 assert.deepEqual(Store.stamps(Store.mergeDocs(saved,{v:1,progress}).progress),[]);
});

test('classic Gorge and Crossroads fixed sources can now feed belts',()=>{
 for(const layout of ['gorge','crossroads']){
  const cfg=C.layoutToTerrain(layout);
  for(const source of cfg.sources){
   const [dx,dy]=R.DIRS[source.dir];
   assert.ok(!cfg.terrain.some(cell=>cell.x===source.x+dx&&cell.y===source.y+dy),layout+' '+source.item);
  }
 }
});

test('stamping an upgraded machine preserves its level and charges for the upgrades',()=>{
 const w=order(1);
 w.place(1,1,'machine','E',0,'splitter');
 w.command({type:'upgrade',x:1,y:1});
 const pieces=R.copyStamp(w.s,1,1,1,1,0);
 assert.equal(pieces[0].level,2);
 assert.deepEqual(R.stampQuote(w.s,pieces),{gold:59,ticks:1});
 w.command({type:'stamp',x:2,y:1,pieces});
 assert.equal(w.s.grid[1][2].level,2);
 assert.equal(w.s.gold,42);
});
