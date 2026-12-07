/* Assembly Vale — pure deterministic rules engine.
 * No rendering, no DOM, no Date.now(): every transition derives from
 * (state, command) only. Usable from browser (window.AVRules) and Node.
 *
 * Core loop: raw goods spawn at sources, ride conveyors (belts), are
 * transformed by machines along recipe chains, and are sold at the
 * Exchange. Delivering goods earns gold to fund more buildings;
 * fulfilling every contract before the tick limit wins the round.
 *
 * Commands: place / rotate / remove / upgrade (building, any time),
 * tick (advance the simulation one step), resign.
 */
(function (root, factory) {
  var RNG = (typeof module === 'object' && module.exports) ? require('./rng.js') : root.AVRNG;
  var Works = (typeof module === 'object' && module.exports) ? require('./works.js') : root.AVWorks;
  var api = factory(RNG, Works);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AVRules = api;
})(typeof self !== 'undefined' ? self : this, function (RNG, Works) {
  'use strict';

  var STATE_VERSION = 1;
  var CONTRACT_BONUS = 150;  // per contract line completed
  var SPEED_PT = 2;          // win bonus per tick under the limit
  var REFUND_RATIO = 0.5;    // floor(cost/2) refunded on remove
  var MAX_LEVEL = 3;
  var LEVEL_TIME = [1, 0.66, 0.5]; // process-time multiplier per machine level

  var TERMINAL = {
    CONTRACTS: 'contracts-complete',
    TIME: 'time-up',
    RESIGN: 'resigned'
  };

  var INVALID = {
    ENDED: 'game-ended',
    BAD_CMD: 'unknown-command',
    BAD_SHAPE: 'malformed-command',
    OUT_OF_BOUNDS: 'out-of-bounds',
    BLOCKED: 'cell-blocked',
    OCCUPIED: 'cell-occupied',
    NOT_BUILDING: 'not-a-building',
    NO_GOLD: 'insufficient-gold',
    RECIPE_LOCKED: 'recipe-locked',
    MAX_LEVEL: 'max-level',
    UPGRADES_OFF: 'upgrade-disabled',
    BUILD_LIMIT: 'build-limit',
    RESEARCH: 'research-locked',
    RESERVED: 'expedition-pad',
    TOO_LATE: 'not-enough-ticks'
  };

  var DIRS = { E: [1, 0], S: [0, 1], W: [-1, 0], N: [0, -1] };
  var DIR_ORDER = ['E', 'S', 'W', 'N'];

  // ---------- helpers ----------

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // Stable stringify: object keys sorted recursively → canonical hashing.
  function stableStringify(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) {
      var out = '[';
      for (var i = 0; i < v.length; i++) out += (i ? ',' : '') + stableStringify(v[i]);
      return out + ']';
    }
    var keys = Object.keys(v).sort(), s = '{';
    for (var k = 0; k < keys.length; k++) {
      s += (k ? ',' : '') + JSON.stringify(keys[k]) + ':' + stableStringify(v[keys[k]]);
    }
    return s + '}';
  }

  function hashState(state) {
    var copy = clone(state);
    delete copy.events;
    return RNG.hashString(stableStringify(copy));
  }

  function inBounds(cfg, x, y) {
    return Number.isInteger(x) && Number.isInteger(y) &&
      x >= 0 && x < cfg.board.cols && y >= 0 && y < cfg.board.rows;
  }

  function cellAt(state, x, y, level) {
    var grid = Works.deck(state, level);
    return grid && inBounds(state.cfg, x, y) ? grid[y][x] : undefined;
  }
  function hasDeck(s, level) { return level === 0 || level === 1 && !!s.upper; }
  function reserved(s,x,y,level) {
    var w=s.cfg.works,p=w&&w.expedition;
    if(level!==0||!w)return false;
    return p&&p.x===x&&p.y===y || Object.values(w.supplies||{}).some(function(point){return point.x===x&&point.y===y;});
  }

  function recipeById(cfg, id) {
    for (var i = 0; i < cfg.recipes.length; i++) if (cfg.recipes[i].id === id) return cfg.recipes[i];
    return null;
  }

  function allowedRecipe(cfg, id) {
    return cfg.allowedRecipes.indexOf(id) >= 0;
  }

  function processTime(recipe, level) {
    return Math.max(1, Math.ceil(recipe.time * LEVEL_TIME[level - 1]));
  }

  function machineCost(state, recipe) {
    return Math.ceil(recipe.cost * (state.cfg.costScale || 1));
  }
  function beltCost(state) {
    return Math.ceil(state.cfg.beltCost * (state.cfg.costScale || 1));
  }
  function upgradeCost(state, machine) {
    return state.cfg.upgradeCosts[machine.level - 1];
  }

  function contractsComplete(state) {
    var need = state.cfg.contracts;
    for (var t in need) if ((state.progress[t] || 0) < need[t]) return false;
    return true;
  }

  // ---------- game creation ----------

  // cfg: { id, version, kind, seed, board:{cols,rows},
  //        terrain:[{x,y,k:'rock'|'water'}],
  //        sources:[{x,y,item,dir,every}], sink:{x,y},
  //        goods:{type:value}, recipes:[{id,name,input,output,time,cost}],
  //        allowedRecipes:[ids], beltCost, upgradeCosts:[l2,l3],
  //        gold, contracts:{good:count}, tickLimit, buildLimit,
  //        upgrades:true, mechanics:{undo,hint}, par:{ticks,builds},
  //        theme, costScale }
  function createGame(cfg) {
    if (!cfg || !cfg.board || !cfg.board.cols || !cfg.board.rows) {
      throw new Error('cfg.board with cols/rows is required');
    }
    var grid = [], x, y;
    for (y = 0; y < cfg.board.rows; y++) {
      var row = [];
      for (x = 0; x < cfg.board.cols; x++) row.push(null);
      grid.push(row);
    }
    (cfg.terrain || []).forEach(function (t) {
      if (inBounds(cfg, t.x, t.y)) grid[t.y][t.x] = { k: t.k };
    });
    (cfg.sources || []).forEach(function (src) {
      if (!inBounds(cfg, src.x, src.y)) throw new Error('source out of bounds');
      grid[src.y][src.x] = {
        k: 'source', item: src.item, dir: src.dir || 'E',
        every: Math.max(1, src.every || 4), itemRef: null
      };
    });
    if (!cfg.sink || !inBounds(cfg, cfg.sink.x, cfg.sink.y)) {
      throw new Error('cfg.sink in bounds is required');
    }
    grid[cfg.sink.y][cfg.sink.x] = { k: 'sink' };

    var state = {
      v: STATE_VERSION,
      cfg: clone(cfg),
      seed: cfg.seed >>> 0,
      tick: 0,
      nextId: 1,
      grid: grid,
      gold: cfg.gold,
      builds: 0,
      progress: {},        // good -> units delivered (contract accounting)
      sold: {},            // good -> units delivered (all sales)
      contractDone: {},    // good -> true once bonus awarded
      score: { goods: 0, contractBonus: 0, goldLeft: 0, speedBonus: 0, total: 0 },
      elapsedMs: 0,
      terminal: null,
      events: []
    };
    for (var t in cfg.contracts) state.progress[t] = 0;
    if(cfg.works){
      state.research=0;
      state.utility={pipe:{},power:{}};
      if(cfg.works.deck)state.upper=Works.grid(cfg);
      if(cfg.works.expedition)state.expedition={status:'ready',remaining:0};
    }
    return state;
  }

  // ---------- legality ----------

  function buildingCost(state,kind,recipe) {
    if(kind==='belt')return beltCost(state);
    if(kind==='machine')return machineCost(state,recipe);
    return Math.ceil(Works.TOOLS[kind].cost*(state.cfg.costScale||1));
  }

  function checkPlace(state,x,y,kind,recipeId,level) {
    level=level??0;
    if(state.terminal)return INVALID.ENDED;
    if(!hasDeck(state,level)||!inBounds(state.cfg,x,y))return INVALID.OUT_OF_BOUNDS;
    if(kind!=='belt'&&kind!=='machine'&&!Works.hasTool(state,kind))return INVALID.BAD_SHAPE;
    if((state.research||0)<Works.techCost(state,kind,recipeId))return INVALID.RESEARCH;
    var network=Works.TOOLS[kind]?.network,cell=cellAt(state,x,y,level);
    if(network){
      if(level!==0)return INVALID.BLOCKED;
      if(cell&&(cell.k==='rock'||cell.k==='water'))return INVALID.BLOCKED;
      if(state.utility[kind][x+','+y])return INVALID.OCCUPIED;
    }else if(cell)return cell.k==='rock'||cell.k==='water'?INVALID.BLOCKED:INVALID.OCCUPIED;
    if(reserved(state,x,y,level)){
      var point=state.cfg.works.supplies?.[kind];
      if(!network||point&&point.x===x&&point.y===y)return INVALID.RESERVED;
    }
    if(state.cfg.buildLimit&&state.builds>=state.cfg.buildLimit)return INVALID.BUILD_LIMIT;
    var recipe=kind==='machine'&&recipeById(state.cfg,recipeId);
    if(kind==='machine'&&(!recipe||!allowedRecipe(state.cfg,recipeId)))return INVALID.RECIPE_LOCKED;
    if(state.gold<buildingCost(state,kind,recipe))return INVALID.NO_GOLD;
    return null;
  }

  function movableBuilding(cell) {
    return cell&&['belt','machine','lift','haul','robot'].includes(cell.k);
  }
  function checkRotate(state,x,y,level) {
    if(state.terminal)return INVALID.ENDED;
    if(!hasDeck(state,level||0)||!inBounds(state.cfg,x,y))return INVALID.OUT_OF_BOUNDS;
    return movableBuilding(cellAt(state,x,y,level))?null:INVALID.NOT_BUILDING;
  }

  function checkRemove(state,x,y,level,network) {
    if(state.terminal)return INVALID.ENDED;
    if(!hasDeck(state,level||0)||!inBounds(state.cfg,x,y))return INVALID.OUT_OF_BOUNDS;
    if(network)return level!==1&&state.utility?.[network]?.[x+','+y]?null:INVALID.NOT_BUILDING;
    return checkRotate(state,x,y,level);
  }

  function checkUpgrade(state,x,y,level) {
    if(state.terminal)return INVALID.ENDED;
    if(!state.cfg.upgrades)return INVALID.UPGRADES_OFF;
    if(!hasDeck(state,level||0)||!inBounds(state.cfg,x,y))return INVALID.OUT_OF_BOUNDS;
    var cell=cellAt(state,x,y,level);
    if(!cell||cell.k!=='machine')return INVALID.NOT_BUILDING;
    if(cell.level>=MAX_LEVEL)return INVALID.MAX_LEVEL;
    if(state.gold<upgradeCost(state,cell))return INVALID.NO_GOLD;
    return null;
  }

  // Cells where some building could legally be placed right now.
  function legalBuildCells(state) {
    var cells = [];
    if (state.terminal) return cells;
    for (var y = 0; y < state.cfg.board.rows; y++)
      for (var x = 0; x < state.cfg.board.cols; x++) {
        if (!state.grid[y][x] &&
            (!state.cfg.buildLimit || state.builds < state.cfg.buildLimit)) {
          cells.push({ x: x, y: y });
        }
      }
    return cells;
  }

  // Build palette with per-option affordability (drives UI and hints).
  function buildCatalog(state) {
    var out = [{ kind: 'belt', cost: beltCost(state), afford: state.gold >= beltCost(state) }];
    state.cfg.allowedRecipes.forEach(function (id) {
      var r = recipeById(state.cfg, id);
      if (r) out.push({ kind: 'machine', recipe: id, input: r.input, output: r.output,
                        cost: machineCost(state, r), afford: state.gold >= machineCost(state, r), research: Works.techCost(state,'machine',id) });
    });
    if(state.cfg.works)state.cfg.works.tools.forEach(function(kind){
      var cost=buildingCost(state,kind,null);
      out.push({kind:kind,cost:cost,afford:state.gold>=cost,research:Works.techCost(state,kind)});
    });
    return out;
  }

  // ---------- delivery ----------

  function deliver(state, item, x, y) {
    var value = state.cfg.goods[item.t] || 0;
    state.gold += value;
    state.score.goods += value;
    state.sold[item.t] = (state.sold[item.t] || 0) + 1;
    if (state.cfg.contracts[item.t] != null) {
      state.progress[item.t] = (state.progress[item.t] || 0) + 1;
      if (!state.contractDone[item.t] && state.progress[item.t] >= state.cfg.contracts[item.t]) {
        state.contractDone[item.t] = true;
        state.score.contractBonus += CONTRACT_BONUS;
        state.events.push({ type: 'contract-complete', item: item.t });
        if(state.cfg.works){
          state.research++;
          state.events.push({type:'research',value:state.research});
        }
      }
    }
    state.events.push({ type: 'deliver', item: item.t, value: value, x: x, y: y });
  }

  // ---------- simulation tick ----------

  function stepSimulation(s) {
    var cfg=s.cfg, claimed=new Set(), layers=s.upper?[0,1]:[0];
    var pipe=Works.networkState(s,'pipe'),power=Works.networkState(s,'power');

    function visit(fn){
      layers.forEach(function(z){
        var grid=Works.deck(s,z);
        for(var y=0;y<cfg.board.rows;y++)for(var x=0;x<cfg.board.cols;x++){
          if(grid[y][x])fn(grid[y][x],x,y,z);
        }
      });
    }
    function key(x,y,z){return z+','+x+','+y;}
    function transfer(item,x,y,z,landed){
      var target=cellAt(s,x,y,z),id=key(x,y,z);
      if(!target||claimed.has(id))return false;
      if(target.k==='sink'){deliver(s,item,x,y);return true;}
      if(['belt','source','haul','lift','robot'].includes(target.k)&&!target.itemRef){
        target.itemRef=item;
        if(target.k==='haul')target.landed=!!landed;
      }else if(target.k==='machine'&&Works.accepts(recipeById(cfg,target.recipe),target,item,!!cfg.works)){
        if(!target.inBuf)target.inBuf=item;
        else target.extraBuf=item;
      }else return false;
      claimed.add(id);
      return true;
    }
    function forward(cell,x,y,z,field,dir){
      var d=DIRS[dir||cell.dir];
      if(cell[field]&&transfer(cell[field],x+d[0],y+d[1],z,false))cell[field]=null;
    }
    function send(cell,x,y,z){
      var d=DIRS[cell.dir],target;
      if(cell.k==='lift'){
        if(transfer(cell.itemRef,x+d[0],y+d[1],1-z,false))cell.itemRef=null;
        return;
      }
      if(cell.k==='haul'){
        if(cell.landed)return;
        for(var dist=2;dist<=6;dist++){
          var tx=x+d[0]*dist,ty=y+d[1]*dist;
          if(cellAt(s,tx,ty,z)?.k==='haul'){target={x:tx,y:ty};break;}
        }
      }else target={x:x+d[0]*2,y:y+d[1]*2};
      if(!target)return;
      if(cell.eta===null){cell.eta=Works.TOOLS[cell.k].travel;return;}
      if(cell.eta>0)cell.eta--;
      if(cell.eta===0&&transfer(cell.itemRef,target.x,target.y,z,cell.k==='haul')){
        cell.itemRef=null;cell.eta=null;
      }
    }

    // Finished machine output and lifts are considered before ordinary belts.
    visit(function(cell,x,y,z){
      if(cell.k!=='machine')return;
      forward(cell,x,y,z,'outBuf');
      if(cell.sideBuf)forward(cell,x,y,z,'sideBuf',DIR_ORDER[(DIR_ORDER.indexOf(cell.dir)+1)%4]);
    });
    visit(function(cell,x,y,z){
      if(cell.itemRef&&['haul','robot','lift'].includes(cell.k)&&!claimed.has(key(x,y,z)))send(cell,x,y,z);
    });

    // Move each original conveyor item no more than one square. Recheck
    // blocked belts until downstream vacancy stops propagating backwards.
    var pending=[];
    visit(function(cell,x,y,z){
      if(cell.itemRef&&(cell.k==='belt'||cell.k==='source'||cell.k==='haul'&&cell.landed))pending.push({cell:cell,x:x,y:y,z:z});
    });
    var advanced=true;
    while(advanced&&pending.length){
      advanced=false;
      for(var i=pending.length-1;i>=0;i--){
        var m=pending[i],cell=m.cell,d=DIRS[cell.dir],x=m.x+d[0],y=m.y+d[1];
        if(inBounds(cfg,x,y)){
          if(!transfer(cell.itemRef,x,y,m.z,false))continue;
        }else s.events.push({type:'spoil',item:cell.itemRef.t,x:m.x,y:m.y,layer:m.z||undefined});
        cell.itemRef=null;pending.splice(i,1);advanced=true;
      }
    }

    visit(function(cell,x,y,z){
      if(cell.k!=='machine'||!cell.inBuf||cell.outBuf||cell.sideBuf)return;
      var recipe=recipeById(cfg,cell.recipe);
      if(cfg.works&&(!Works.inputs(recipe,cell)||Works.needSupply(s,recipe,x,y,z,{pipe:pipe,power:power})))return;
      cell.prog++;
      if(cell.prog<processTime(recipe,cell.level))return;
      var output=recipe.paint?recipe.paint[cell.inBuf.t]:recipe.output;
      cell.outBuf={id:s.nextId++,t:output};
      if(recipe.sideOutput)cell.sideBuf={id:s.nextId++,t:recipe.sideOutput};
      cell.inBuf=null;
      if(recipe.extraInput)cell.extraBuf=null;
      cell.prog=0;
      s.events.push({type:'craft',recipe:recipe.id,item:output,x:x,y:y,layer:z||undefined});
    });

    visit(function(cell,x,y,z){
      if(cell.k!=='source'||(s.tick-1)%cell.every!==0||cell.itemRef||claimed.has(key(x,y,z)))return;
      cell.itemRef={id:s.nextId++,t:cell.item};
      s.events.push({type:'spawn',item:cell.item,x:x,y:y});
    });
    if(s.expedition?.status==='travel'&&--s.expedition.remaining<=0){
      var e=cfg.works.expedition;
      s.grid[e.y][e.x]={k:'source',item:e.good,dir:e.dir,every:e.every,itemRef:null};
      s.expedition.status='returned';
      s.events.push({type:'expedition-return',item:e.good,x:e.x,y:e.y});
    }
  }

  function machineStatus(state,x,y,level,nets){
    var cell=cellAt(state,x,y,level);
    if(!cell||cell.k!=='machine')return null;
    var recipe=recipeById(state.cfg,cell.recipe),reason='waiting';
    function blocked(item,dir){
      if(!item)return false;
      var d=DIRS[dir],target=cellAt(state,x+d[0],y+d[1],level);
      if(!target)return true;
      if(target.k==='sink')return false;
      if(target.k==='machine')return !Works.accepts(recipeById(state.cfg,target.recipe),target,item,!!state.cfg.works);
      return !['source','belt','haul','robot','lift'].includes(target.k)||!!target.itemRef;
    }
    if(cell.outBuf||cell.sideBuf){
      var right=DIR_ORDER[(DIR_ORDER.indexOf(cell.dir)+1)%4];
      reason=blocked(cell.outBuf,cell.dir)||blocked(cell.sideBuf,right)?'jammed':'ready';
    }else if(cell.inBuf){
      reason=state.cfg.works&&!Works.inputs(recipe,cell)?(recipe.extraInput?'waiting-part':'wrong-input'):Works.needSupply(state,recipe,x,y,level,nets||{
        pipe:Works.networkState(state,'pipe'),power:Works.networkState(state,'power')
      })||'working';
    }
    return {reason:reason,progress:cell.prog,time:processTime(recipe,cell.level)};
  }

  // ---------- commands ----------

  function noteTime(s, cmd) {
    if (typeof cmd.atMs === 'number' && isFinite(cmd.atMs) && cmd.atMs >= 0) {
      s.elapsedMs = Math.floor(cmd.atMs / 100) * 100; // quantized, replay-safe
    }
  }

  function finalizeScore(s) {
    if (s.terminal && s.terminal.won) {
      s.score.goldLeft = s.gold;
      if (s.cfg.tickLimit && s.tick < s.cfg.tickLimit) {
        s.score.speedBonus = (s.cfg.tickLimit - s.tick) * SPEED_PT;
      }
    }
    s.score.total = s.score.goods + s.score.contractBonus + s.score.goldLeft + s.score.speedBonus;
  }

  function checkTerminal(s) {
    if (s.terminal) return;
    if (contractsComplete(s)) {
      s.terminal = { reason: TERMINAL.CONTRACTS, won: true };
      s.events.push({ type: 'win', reason: TERMINAL.CONTRACTS });
      finalizeScore(s);
      return;
    }
    if (s.cfg.tickLimit && s.tick >= s.cfg.tickLimit) {
      s.terminal = { reason: TERMINAL.TIME, won: false };
      s.events.push({ type: 'lose', reason: TERMINAL.TIME });
      finalizeScore(s);
    }
  }

  function applyCommand(state, cmd) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
      return { ok: false, reason: INVALID.BAD_SHAPE, state: state, events: [] };
    }
    var type = cmd.type;

    if (type === 'resign') {
      if (state.terminal) return { ok: false, reason: INVALID.ENDED, state: state, events: [] };
      var rs = clone(state);
      rs.tick++;
      noteTime(rs, cmd);
      rs.terminal = { reason: TERMINAL.RESIGN, won: false };
      rs.events = [{ type: 'lose', reason: TERMINAL.RESIGN }];
      finalizeScore(rs);
      return { ok: true, state: rs, events: rs.events };
    }

    if (type === 'tick') {
      if (state.terminal) return { ok: false, reason: INVALID.ENDED, state: state, events: [] };
      var ts = clone(state);
      ts.events = [];
      ts.tick++;
      noteTime(ts, cmd);
      stepSimulation(ts);
      checkTerminal(ts);
      return { ok: true, state: ts, events: ts.events };
    }

    var level=cmd.layer??0;
    if(level!==0&&level!==1)return {ok:false,reason:INVALID.BAD_SHAPE,state:state,events:[]};

    if(type==='expedition'){
      var expedition=state.cfg.works?.expedition;
      var fail=state.terminal?INVALID.ENDED:!expedition||state.expedition?.status!=='ready'?INVALID.BAD_SHAPE:
        state.research<expedition.research?INVALID.RESEARCH:state.gold<expedition.cost?INVALID.NO_GOLD:null;
      if(fail)return {ok:false,reason:fail,state:state,events:[]};
      var es=clone(state);
      es.tick++;es.gold-=expedition.cost;noteTime(es,cmd);
      es.expedition={status:'travel',remaining:expedition.travel};
      es.events=[{type:'expedition-send',value:expedition.travel,x:expedition.x,y:expedition.y}];
      checkTerminal(es);
      return {ok:true,state:es,events:es.events};
    }

    if(type==='stamp'){
      var stamp=state.cfg.works?.stamps&&Works.cleanStamp(cmd.pieces);
      if(!stamp||!inBounds(state.cfg,cmd.x,cmd.y))return {ok:false,reason:INVALID.BAD_SHAPE,state:state,events:[]};
      var duration=Works.stampTicks(stamp.length);
      if(state.cfg.tickLimit&&state.tick+duration>state.cfg.tickLimit)
        return {ok:false,reason:INVALID.TOO_LATE,state:state,events:[]};
      var plan=clone(state);plan.events=[];
      for(var piece of stamp){
        var x=cmd.x+piece.x,y=cmd.y+piece.y;
        var problem=checkPlace(plan,x,y,piece.kind,piece.recipe,level);
        if(piece.level>1&&!plan.cfg.upgrades)problem=INVALID.UPGRADES_OFF;
        if(!problem&&plan.gold<stampPieceCost(plan,piece))problem=INVALID.NO_GOLD;
        if(problem)return {ok:false,reason:problem,state:state,events:[]};
        build(plan,x,y,level,piece,piece.level);
      }
      plan.tick+=duration;noteTime(plan,cmd);
      plan.events.push({type:'stamp',value:stamp.length});
      checkTerminal(plan);
      return {ok:true,state:plan,events:plan.events};
    }

    if(type==='place'){
      var reason=checkPlace(state,cmd.x,cmd.y,cmd.kind,cmd.recipe,level);
      if(reason)return {ok:false,reason:reason,state:state,events:[]};
      var ps=clone(state);ps.events=[];ps.tick++;noteTime(ps,cmd);
      build(ps,cmd.x,cmd.y,level,cmd);checkTerminal(ps);
      return {ok:true,state:ps,events:ps.events};
    }

    if (type === 'rotate') {
      var rreason = checkRotate(state, cmd.x, cmd.y, level);
      if (rreason) return { ok: false, reason: rreason, state: state, events: [] };
      if (cmd.dir != null && !DIRS[cmd.dir]) return { ok: false, reason: INVALID.BAD_SHAPE, state: state, events: [] };
      var rots = clone(state);
      rots.events = [];
      rots.tick++;
      noteTime(rots, cmd);
      var rcell = cellAt(rots,cmd.x,cmd.y,level);
      if(rcell.eta!==undefined)rcell.eta=null;
      if (cmd.dir) {
        rcell.dir = cmd.dir;
      } else {
        rcell.dir = DIR_ORDER[(DIR_ORDER.indexOf(rcell.dir) + 1) % 4];
      }
      rots.events.push({ type: 'rotate', x: cmd.x, y: cmd.y, dir: rcell.dir, layer: level||undefined });
      checkTerminal(rots);
      return { ok: true, state: rots, events: rots.events };
    }

    if (type === 'remove') {
      var dreason = checkRemove(state, cmd.x, cmd.y, level, cmd.network);
      if (dreason) return { ok: false, reason: dreason, state: state, events: [] };
      var ds = clone(state);
      ds.events = [];
      ds.tick++;
      noteTime(ds, cmd);
      var dcell=cmd.network?{k:cmd.network}:cellAt(ds,cmd.x,cmd.y,level);
      var cost=buildingCost(ds,dcell.k,recipeById(ds.cfg,dcell.recipe));
      ds.gold+=Math.floor(cost*REFUND_RATIO);
      ['itemRef','inBuf','extraBuf','outBuf','sideBuf'].forEach(function(k){
        if(dcell[k])ds.events.push({type:'spoil',item:dcell[k].t,x:cmd.x,y:cmd.y,layer:level||undefined});
      });
      if(cmd.network)delete ds.utility[cmd.network][cmd.x+','+cmd.y];
      else Works.deck(ds,level)[cmd.y][cmd.x]=null;
      ds.events.push({type:'remove',kind:dcell.k,x:cmd.x,y:cmd.y,layer:level||undefined});
      checkTerminal(ds);
      return { ok: true, state: ds, events: ds.events };
    }

    if (type === 'upgrade') {
      var ureason = checkUpgrade(state, cmd.x, cmd.y, level);
      if (ureason) return { ok: false, reason: ureason, state: state, events: [] };
      var us = clone(state);
      us.events = [];
      us.tick++;
      noteTime(us, cmd);
      var ucell=cellAt(us,cmd.x,cmd.y,level);
      us.gold -= upgradeCost(us, ucell);
      ucell.level++;
      ucell.prog = 0;
      us.events.push({ type: 'upgrade', x: cmd.x, y: cmd.y, level: ucell.level, layer: level||undefined });
      checkTerminal(us);
      return { ok: true, state: us, events: us.events };
    }

    return { ok: false, reason: INVALID.BAD_CMD, state: state, events: [] };
  }

  function stampPieceCost(s,piece){
    var base=buildingCost(s,piece.kind,recipeById(s.cfg,piece.recipe));
    return base+s.cfg.upgradeCosts.slice(0,(piece.level||1)-1).reduce(function(sum,cost){return sum+cost;},0);
  }

  function build(s,x,y,level,piece,machineLevel){
    var kind=piece.kind,dir=DIRS[piece.dir]?piece.dir:'E',recipe=recipeById(s.cfg,piece.recipe);
    s.gold-=machineLevel?stampPieceCost(s,piece):buildingCost(s,kind,recipe);
    s.builds++;
    if(Works.TOOLS[kind]?.network)s.utility[kind][x+','+y]=true;
    else {
      var cell=kind==='machine'?{k:kind,recipe:piece.recipe,dir:dir,level:machineLevel||1,prog:0,inBuf:null,outBuf:null}:{k:kind,dir:dir,itemRef:null};
      if(kind==='haul'||kind==='robot')cell.eta=null;
      Works.deck(s,level)[y][x]=cell;
    }
    s.events.push({type:'place',kind:kind,recipe:piece.recipe||null,x:x,y:y,dir:dir,layer:level||undefined});
  }

  function copyStamp(s,x1,y1,x2,y2,level){
    if(!s.cfg.works?.stamps||!hasDeck(s,level)||!inBounds(s.cfg,x1,y1)||!inBounds(s.cfg,x2,y2))return null;
    var pieces=[],left=Math.min(x1,x2),top=Math.min(y1,y2);
    for(var y=top;y<=Math.max(y1,y2);y++)for(var x=left;x<=Math.max(x1,x2);x++){
      var cell=cellAt(s,x,y,level);
      if(movableBuilding(cell))pieces.push({x:x-left,y:y-top,kind:cell.k,dir:cell.dir,recipe:cell.recipe,level:cell.level});
      if(level===0)['pipe','power'].forEach(function(kind){
        if(s.utility[kind][x+','+y])pieces.push({x:x-left,y:y-top,kind:kind,dir:'E'});
      });
    }
    return Works.cleanStamp(pieces);
  }

  function stampQuote(s,pieces){
    var stamp=Works.cleanStamp(pieces);
    if(!stamp)return null;
    var gold=0;
    for(var piece of stamp){
      var r=recipeById(s.cfg,piece.recipe);
      if(piece.kind==='machine'&&(!r||!allowedRecipe(s.cfg,piece.recipe)))return null;
      if(piece.kind!=='belt'&&piece.kind!=='machine'&&!Works.hasTool(s,piece.kind))return null;
      if(piece.level>1&&!s.cfg.upgrades)return null;
      gold+=stampPieceCost(s,piece);
    }
    return {gold:gold,ticks:Works.stampTicks(stamp.length)};
  }

  // Advance the simulation n ticks (helper for tests, replays, fast-forward).
  function simulate(state, ticks) {
    var s = state, events = [];
    for (var i = 0; i < ticks && !s.terminal; i++) {
      var res = applyCommand(s, { type: 'tick' });
      s = res.state;
      events = events.concat(res.events);
    }
    return { state: s, events: events };
  }

  // ---------- hints (same legality surface as play) ----------

  function hint(state) {
    if (state.terminal) return null;
    var cfg = state.cfg;
    var x, y, cell;

    // 1) a stalled machine (finished good with nowhere to go) → rotate or
    //    place a belt in front of it.
    for (y = 0; y < cfg.board.rows; y++) for (x = 0; x < cfg.board.cols; x++) {
      cell = state.grid[y][x];
      if (cell && cell.k === 'machine' && cell.outBuf) {
        var d = DIRS[cell.dir], tx = x + d[0], ty = y + d[1];
        if (inBounds(cfg, tx, ty)) {
          var tgt = state.grid[ty][tx];
          if (tgt && tgt.k !== 'sink' && tgt.k !== 'belt' && tgt.k !== 'machine') {
            return { cmd: { type: 'rotate', x: x, y: y }, why: 'stalled-machine' };
          }
          if (!tgt && !checkPlace(state, tx, ty, 'belt')) {
            return { cmd: { type: 'place', kind: 'belt', x: tx, y: ty, dir: cell.dir }, why: 'unblock-output' };
          }
        }
      }
    }

    // 2) a contract good with no matching machine → place one next to flow.
    for (var good in cfg.contracts) {
      if ((state.progress[good] || 0) >= cfg.contracts[good]) continue;
      var recipe = null;
      for (var i = 0; i < cfg.recipes.length; i++) {
        if (cfg.recipes[i].output === good && allowedRecipe(cfg, cfg.recipes[i].id)) { recipe = cfg.recipes[i]; break; }
      }
      if (!recipe) continue;
      var haveMachine = false;
      for (y = 0; y < cfg.board.rows && !haveMachine; y++)
        for (x = 0; x < cfg.board.cols && !haveMachine; x++) {
          cell = state.grid[y][x];
          if (cell && cell.k === 'machine' && cell.recipe === recipe.id) haveMachine = true;
        }
      if (!haveMachine) {
        var spot = bestMachineCell(state, recipe);
        if (spot) {
          return { cmd: { type: 'place', kind: 'machine', recipe: recipe.id,
                          x: spot.x, y: spot.y, dir: spot.dir }, why: 'need-' + good };
        }
      }
    }

    // 3) extend any open belt end one step toward the sink.
    for (y = 0; y < cfg.board.rows; y++) for (x = 0; x < cfg.board.cols; x++) {
      cell = state.grid[y][x];
      if (cell && cell.k === 'belt') {
        var bd = DIRS[cell.dir], bx = x + bd[0], by = y + bd[1];
        if (inBounds(cfg, bx, by) && !state.grid[by][bx] &&
            !checkPlace(state, bx, by, 'belt')) {
          return { cmd: { type: 'place', kind: 'belt', x: bx, y: by, dir: cell.dir }, why: 'extend-line' };
        }
      }
    }
    return null;
  }

  // Score empty cells for a machine: prefer cells adjacent to belts/sources
  // (input supply) whose facing side can be freed toward the sink.
  function bestMachineCell(state, recipe) {
    var cfg = state.cfg;
    var best = null, bestScore = -1;
    for (var y = 0; y < cfg.board.rows; y++) for (var x = 0; x < cfg.board.cols; x++) {
      if (checkPlace(state, x, y, 'machine', recipe.id)) continue;
      var score = 0, dir = 'E';
      for (var k = 0; k < DIR_ORDER.length; k++) {
        var d = DIRS[DIR_ORDER[k]];
        var nx = x + d[0], ny = y + d[1];
        if (!inBounds(cfg, nx, ny)) continue;
        var n = state.grid[ny][nx];
        if (n && (n.k === 'belt' || n.k === 'source')) {
          score += 2;
          if (n.k === 'belt' && ((n.dir === 'E' && d[0] === 1) || (n.dir === 'W' && d[0] === -1) ||
              (n.dir === 'S' && d[1] === 1) || (n.dir === 'N' && d[1] === -1))) {
            score += 3; // belt feeds this side
            dir = DIR_ORDER[(k + 2) % 4]; // face away from the feeder
          }
        }
        if (n && n.k === 'sink') score += 2;
        if (!n) score += 1;
      }
      // crude distance-to-sink tiebreak
      score -= (Math.abs(x - cfg.sink.x) + Math.abs(y - cfg.sink.y)) * 0.05;
      if (score > bestScore) { bestScore = score; best = { x: x, y: y, dir: dir }; }
    }
    return best;
  }

  // ---------- validation (network / replay boundary) ----------

  function validateCommandShape(cmd, maxLen) {
    if (!cmd || typeof cmd !== 'object') return INVALID.BAD_SHAPE;
    if (JSON.stringify(cmd).length > (maxLen || (cmd.type==='stamp'?2200:512))) return INVALID.BAD_SHAPE;
    var ok = ['place', 'rotate', 'remove', 'upgrade', 'tick', 'resign', 'stamp', 'expedition'];
    if (ok.indexOf(cmd.type) < 0) return INVALID.BAD_CMD;
    if (cmd.id != null && (typeof cmd.id !== 'string' || cmd.id.length > 64)) return INVALID.BAD_SHAPE;
    if (cmd.type === 'place') {
      if (cmd.kind !== 'belt' && cmd.kind !== 'machine' && !Works.TOOLS[cmd.kind]) return INVALID.BAD_SHAPE;
      if (!Number.isInteger(cmd.x) || !Number.isInteger(cmd.y)) return INVALID.BAD_SHAPE;
      if (cmd.kind === 'machine' && typeof cmd.recipe !== 'string') return INVALID.BAD_SHAPE;
    }
    if (cmd.type === 'rotate' || cmd.type === 'remove' || cmd.type === 'upgrade') {
      if (!Number.isInteger(cmd.x) || !Number.isInteger(cmd.y)) return INVALID.BAD_SHAPE;
      if (cmd.type === 'rotate' && cmd.dir != null && !DIRS[cmd.dir]) return INVALID.BAD_SHAPE;
    }
    if(cmd.type==='stamp'&&(!Number.isInteger(cmd.x)||!Number.isInteger(cmd.y)||!Works.cleanStamp(cmd.pieces)))return INVALID.BAD_SHAPE;
    if(cmd.layer!=null&&cmd.layer!==0&&cmd.layer!==1)return INVALID.BAD_SHAPE;
    return null;
  }

  // ---------- serialization ----------

  function serialize(state) { return JSON.stringify(state); }
  function deserialize(json) {
    var s = JSON.parse(json);
    if (s.v !== STATE_VERSION) throw new Error('unsupported state version ' + s.v);
    return s;
  }

  return {
    STATE_VERSION: STATE_VERSION,
    TERMINAL: TERMINAL,
    INVALID: INVALID,
    DIRS: DIRS,
    MAX_LEVEL: MAX_LEVEL,
    CONTRACT_BONUS: CONTRACT_BONUS,
    createGame: createGame,
    applyCommand: applyCommand,
    simulate: simulate,
    checkPlace: checkPlace,
    checkRotate: checkRotate,
    checkRemove: checkRemove,
    checkUpgrade: checkUpgrade,
    legalBuildCells: legalBuildCells,
    buildCatalog: buildCatalog,
    contractsComplete: contractsComplete,
    processTime: processTime,
    beltCost: beltCost,
    machineCost: machineCost,
    upgradeCost: upgradeCost,
    recipeById: recipeById,
    cellAt: cellAt,
    inBounds: inBounds,
    hint: hint,
    hashState: hashState,
    stableStringify: stableStringify,
    serialize: serialize,
    deserialize: deserialize,
    clone: clone,
    validateCommandShape: validateCommandShape,
    machineStatus: machineStatus,
    networkState: Works.networkState,
    copyStamp: copyStamp,
    cleanStamp: Works.cleanStamp,
    stampQuote: stampQuote
  };
});
