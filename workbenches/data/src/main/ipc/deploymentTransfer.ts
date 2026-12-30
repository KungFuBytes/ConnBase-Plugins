import {isDeepStrictEqual} from 'node:util';
import type {CreateParent,SqlSchemaCreate} from '@host/sdk/adapter';
import type {DeploymentPlan} from '@host/src/shared/types/schemaDeployment';
import type {TransferItem,TransferTable} from '@host/src/shared/types/transfer';
import {readDefinition,type CreatePlan} from './schemaCreate';

type Engine=DeploymentPlan['engine'];
type Creator=(table:TransferTable)=>SqlSchemaCreate;
type Check=()=>void;
const same=(a:TransferTable,b:TransferTable)=>a.connectionId===b.connectionId && a.database===b.database &&
  a.schema===b.schema && a.table===b.table;

export interface CreatedGuard {
  needsAtomic?:true;
  verify:(targets:string[],signal:AbortSignal,check:Check)=>Promise<void>;
  claim:()=>void;
}

// Keep the binding only inside the host's window-scoped receipt. The exported
// audit JSON must never include connection IDs, table definitions or write grants.
export async function captureCreated(engine:Engine,plans:CreatePlan[],created:Map<string,CreateParent>,
    creator:Creator,connected:Check,signal:AbortSignal,check:Check) {
  const readTarget=async(t:TransferTable,signal:AbortSignal)=>
    readDefinition(engine,t,engine==='sqlite'?'reference':'source',creator(t),signal);
  const snapshots=new Map<string,Awaited<ReturnType<typeof readTarget>>>();
  // Wait until all FK children exist. PostgreSQL can include incoming keys in a
  // parent's revision. SQLite's reference revision also binds the file generation.
  for(const plan of plans) {
    check();
    const table=plan.pair.target;
    const target=await readTarget(table,signal);
    if(!isDeepStrictEqual(target.definition,plan.definition) ||
        (engine!=='sqlite' && target.identity!==created.get(table.table)?.identity))throw Error();
    snapshots.set(table.table,target);
  }
  check();
  let claimed=false;
  return (items:TransferItem[],valid:Check):CreatedGuard=>{
    let mine=false;
    const current=()=>{
      valid();
      connected();
      if(claimed && !mine)throw Error();
    };
    current();
    const selected=new Map<string,CreatePlan>();
    let last=-1;
    for(const item of items) {
      const index=plans.findIndex(p=>same(p.pair.source,item.source) && same(p.pair.target,item.target));
      if(index<=last || item.mode!=='append' || Object.hasOwn(item,'filter'))throw Error();
      const plan=plans[index];
      const {columns,primaryKey}=plan.definition;
      if(!primaryKey.length || item.mapping.length!==columns.length ||
          !columns.every(({name},i)=>item.mapping[i]?.source===name && item.mapping[i].target===name))throw Error();
      last=index;
      selected.set(item.target.table,plan);
    }
    if(!selected.size)throw Error();
    let needsAtomic=false;
    for(const plan of selected.values())if(plan.cycle){
      if(!plan.cycle.every(name=>selected.has(name)))throw Error();
      needsAtomic=true;
    }
    return {
      ...(needsAtomic && {needsAtomic:true as const}),
      async verify(targets,signal,check) {
        const guard=()=>{check();signal.throwIfAborted();current();};
        guard();
        for(const name of targets) {
          const plan=selected.get(name);
          if(!plan)throw Error();
          const {source,target}=plan.pair;
          const fresh=await readDefinition(engine,source,'source',creator(source),signal);
          guard();
          if(!isDeepStrictEqual(fresh,plan.source))throw Error();
          const to=await readTarget(target,signal);
          guard();
          if(!isDeepStrictEqual(to,snapshots.get(name)))throw Error();
        }
      },
      // Competing previews are harmless until one reaches its first write.
      // Only a retry of that plan's unstarted suffix shares this claim.
      claim(){current();claimed=true;mine=true;},
    };
  };
}
