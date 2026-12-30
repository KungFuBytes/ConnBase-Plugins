import type { DeploymentReport, DeploymentTable, SchemaPair } from '@host/src/shared/types/schemaDeployment';
import {getApi} from '@host/src/renderer/services/api';
import {validateStructure,type DiffTable} from './tableStructureDiff';
import {inspectMapping,matchingFields,type TransferDraft} from './TransferMappingPanel';

// The validated receipt has no source addresses. Match the approved steps to
// their original pairs, excluding unchecked tables and existing parent references.
export function createdPairs(report:DeploymentReport, chosen:DeploymentTable[],pairs:SchemaPair[]) {
  if(report.steps.some(step=>step.status!=='applied'))return [];
  const creations=report.steps.filter(step=>step.kind==='table');
  if(creations.length!==chosen.length)return [];
  const result:SchemaPair[]=[];
  for(const [i,entry] of chosen.entries()) {
    const step=creations[i];
    const pair=pairs.find(p=>p.source.table===entry.sourceTable && p.target.table===entry.targetTable);
    if(entry.mode!=='create'||pair?.mode!=='create'||step.status!=='applied'||step.kind!=='table'||
        step.targetTable!==pair.target.table) return [];
    result.push(pair);
  }
  return result;
}

export async function createdTableDrafts(pairs:SchemaPair[],current:()=>boolean):Promise<TransferDraft[]> {
  const columns=async(table:DiffTable)=>{
    const {connectionId,database,schema}=table;
    const info=await getApi().sql.getTableStructure(connectionId,database,table.table,schema);
    return validateStructure(table,info).columns;
  };
  const drafts:TransferDraft[]=[];
  for(const {source,target} of pairs) {
    if(!current())throw Error();
    const [from,to]=await Promise.all([columns(source),columns(target)]);
    if(!current())throw Error();
    if(from.length!==to.length || !from.every((c,i)=>c.name===to[i].name && c.type===to[i].type &&
        c.nullable===to[i].nullable && c.primaryKey===to[i].primaryKey && !!c.autoIncrement===!!to[i].autoIncrement &&
        c.defaultValue===to[i].defaultValue)) throw Error();
    const {mapping}=inspectMapping('append',from,to,matchingFields(from,to));
    if(!mapping || mapping.some(m=>m.source!==m.target))throw Error();
    drafts.push({item:{source,target,mapping,mode:'append'},columns:from,targets:to});
  }
  return drafts;
}
