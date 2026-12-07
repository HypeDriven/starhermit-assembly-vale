/* Assembly Vale engineering orders. The pure helpers also power the board's
 * inspection view, so the renderer reports the same supply and lock rules. */
(function(root,factory){
  var api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.AVWorks=api;
})(typeof self!=='undefined'?self:this,function(){
  'use strict';

  var TOOLS={
    pipe:{cost:8,network:true},
    power:{cost:10,network:true},
    haul:{cost:18,travel:2},
    lift:{cost:13},
    robot:{cost:24,travel:2}
  };
  var SIDES=[[1,0],[0,1],[-1,0],[0,-1]];
  function grid(cfg){
    return Array.from({length:cfg.board.rows},function(){
      return Array(cfg.board.cols).fill(null);
    });
  }
  function techCost(s, kind, recipe){
    var needs=s.cfg.works&&s.cfg.works.research;
    return needs&&(needs[recipe||kind]||0)||0;
  }
  function hasTool(s, kind){
    return !!(s.cfg.works&&s.cfg.works.tools.indexOf(kind)>=0);
  }
  function deck(s, level){return level===1?s.upper:s.grid;}
  function networkState(s, kind){
    var live=new Set(), queue=[], works=s.cfg.works;
    if(!works)return live;
    var root=works.supplies&&works.supplies[kind];
    if(!root)return live;
    var rootKey=root.x+','+root.y;
    live.add(rootKey);
    queue.push([root.x,root.y]);
    for(var i=0;i<queue.length;i++){
      var point=queue[i];
      SIDES.forEach(function(side){
        var x=point[0]+side[0],y=point[1]+side[1],key=x+','+y;
        if(live.has(key)||!s.utility[kind][key])return;
        live.add(key);queue.push([x,y]);
      });
    }
    return live;
  }
  function getsSupply(live,x,y){
    return live.has(x+','+y)||SIDES.some(function(side){return live.has((x+side[0])+','+(y+side[1]));});
  }
  function needSupply(s,r,x,y,level,networks){
    if(!s.cfg.works)return null;
    if(r.liquid&&!getsSupply(networks.pipe,x,y))return 'dry';
    if(s.cfg.works.power&&!getsSupply(networks.power,x,y))return 'unpowered';
    return null;
  }
  function inputs(recipe, cell){
    if(!cell.inBuf)return false;
    if(recipe.extraInput&&!cell.extraBuf)return false;
    if(!recipe.extraInput)return recipe.input===cell.inBuf.t||!!(recipe.paint&&recipe.paint[cell.inBuf.t]);
    return (recipe.input===cell.inBuf.t&&recipe.extraInput===cell.extraBuf.t)
       ||(recipe.extraInput===cell.inBuf.t&&recipe.input===cell.extraBuf.t);
  }
  function accepts(recipe,cell,item,strict){
    if(!cell.inBuf)return !strict||recipe.input===item.t||recipe.extraInput===item.t||!!(recipe.paint&&recipe.paint[item.t]);
    if(!recipe.extraInput||cell.extraBuf)return false;
    return (cell.inBuf.t===recipe.input&&item.t===recipe.extraInput)
       ||(cell.inBuf.t===recipe.extraInput&&item.t===recipe.input);
  }
  function stampTicks(n){return Math.ceil(n/3);}
  function cleanStamp(value){
    if(!Array.isArray(value)||!value.length||value.length>24)return null;
    var out=[],used=new Set();
    for(var p of value){
      if(!p||!Number.isInteger(p.x)||!Number.isInteger(p.y)||p.x<0||p.x>15||p.y<0||p.y>15||
         !['E','S','W','N'].includes(p.dir)||!['belt','machine','haul','lift','robot','pipe','power'].includes(p.kind))return null;
      if(p.kind==='machine'&&(typeof p.recipe!=='string'||!/^[a-z]+$/.test(p.recipe)))return null;
      if(p.level!=null&&(p.kind!=='machine'||!Number.isInteger(p.level)||p.level<1||p.level>3))return null;
      var key=p.x+','+p.y+(TOOLS[p.kind]?.network?','+p.kind:'');
      if(used.has(key))return null;
      used.add(key);
      out.push({x:p.x,y:p.y,kind:p.kind,dir:p.dir,...(p.recipe&&p.kind==='machine'?{recipe:p.recipe}:{}),...(p.level>1?{level:p.level}:{})});
    }
    return out;
  }
  return {TOOLS:TOOLS,grid:grid,techCost:techCost,hasTool:hasTool,deck:deck,networkState:networkState,
    needSupply:needSupply,inputs:inputs,accepts:accepts,stampTicks:stampTicks,cleanStamp:cleanStamp};
});
