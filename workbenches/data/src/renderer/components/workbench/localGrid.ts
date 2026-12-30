import { canonical } from '@host/src/shared/utils/comparisonRows';
import { formatCellValue } from '@host/src/shared/utils/formatters';

export type LocalGridFilter = {query:string;field:string;value:string;sort:''|'asc'|'desc'};
type Row = Record<string,unknown>;
type Option = {key:string;label:string};
type Scalar = number|bigint|string;
type Cell = {kind:string;id:unknown;order:Scalar;text:string};
const read=(row:Row,field:string)=>Object.hasOwn(row,field)?row[field]:undefined;

// Avoid JSON.stringify on a whole binary column. Match the view's bytes only,
// never the unrelated bytes on either side of a Buffer or typed array slice.
function binary(bytes:Uint8Array,exact:boolean):Cell {
  const prefix=Array.from(bytes.subarray(0,12),v=>v.toString(16).padStart(2,'0')).join('');
  const text='二进制 '+bytes.length+' B'+(prefix?' · '+prefix+(bytes.length>12?'…':''):'');
  let key='';
  if (exact) for (let i=0;i<bytes.length;i+=8192) {
    key+=String.fromCharCode(...bytes.subarray(i,i+8192));
  }
  return {kind:'binary',id:key,order:key,text};
}

function cell(value:unknown,exact:boolean):Cell {
  if (value==null) return {kind:'null',id:value,order:'',text:value===null?'NULL':'未定义'};
  if (typeof value==='string') return {kind:'text',id:value,order:value,text:value};
  if (typeof value==='boolean') return {kind:'boolean',id:value,order:+value,text:String(value)};
  if (typeof value==='number' || typeof value==='bigint') {
    return {kind:Number.isNaN(value)?'nan':'number',id:value,order:value,text:String(value)};
  }
  if (value instanceof Date) {
    const time=value.getTime();
    return {kind:'date',id:time,order:Number.isNaN(time)?Infinity:time,
      text:Number.isNaN(time)?'无效日期':value.toISOString()};
  }
  if (ArrayBuffer.isView(value)) return binary(new Uint8Array(value.buffer,value.byteOffset,value.byteLength),exact);
  if (value instanceof ArrayBuffer) return binary(new Uint8Array(value),exact);
  try {
    const text=formatCellValue(value).text;
    const key=exact?JSON.stringify(canonical(value)):text;
    return {kind:'json',id:key,order:key,text};
  } catch {
    // Non-JSON values remain distinct instead of collapsing into "[object Object]".
    return {kind:'other',id:value,order:'',text:'无法显示的值'};
  }
}

function compare(a:Cell,b:Cell,descending:boolean) {
  if (a.kind==='null' || b.kind==='null') return Number(a.kind==='null')-Number(b.kind==='null');
  // A consistent type order keeps mixed pages transitive. Relational comparison
  // preserves bigint precision and never parses a numeric-looking text cell.
  const [x,y]=a.kind===b.kind?[a.order,b.order]:[a.kind,b.kind];
  const order=x<y?-1:x>y?1:0;
  return descending?-order:order;
}

function options(distinct:Cell[]):Option[] {
  const tokens=new Set(['全部值','NULL','空字符串']);
  const numbers=new Set(distinct.filter(c=>typeof c.id==='number').map(c=>c.text));
  for (const c of distinct) if (c.kind!=='text') tokens.add(c.text);
  const labels=distinct.map(({kind,id,text})=>{
    let label=text;
    if (kind==='text' && !text) label='空字符串';
    else if (kind==='text' && (tokens.has(text) || /^\s|\s$|^"|\p{Cc}/u.test(text))) label=JSON.stringify(text);
    else if (typeof id==='bigint' && numbers.has(text)) label+='（大整数）';
    return label.length<=112?label:
      label.slice(0,84).replace(/[\ud800-\udbff]$/u,'')+'…'+label.slice(-20).replace(/^[\udc00-\udfff]/u,'');
  });
  // Row-independent suffixes must not shadow a literal label already on the page.
  const taken=new Set(labels),seen=new Set<string>();
  return labels.map((base,i)=>{
    let label=base;
    if (seen.has(base)) {
      label+='（第 '+(i+1)+' 项）';
      while (taken.has(label)) label+='·';
    }
    seen.add(base);
    return {key:String(i),label};
  });
}

/** Project a single loaded page. Keys are local to this page and field. */
export function localGrid(rows:Row[],fields:string[],filter:LocalGridFilter):{indices:number[];values:Option[]} {
  const {field,value,sort}=filter;
  const query=filter.query.toLowerCase();
  const indices:number[]=[];
  if (!field) {
    rows.forEach((row,i)=>{
      if (!query || fields.some(f=>cell(read(row,f),false).text.toLowerCase().includes(query))) indices.push(i);
    });
    return {indices,values:[]};
  }
  if (!fields.includes(field)) return {indices,values:[]};

  const cells:Cell[]=[],distinct:Cell[]=[];
  const groups=new Map<string,Map<unknown,number>>();
  rows.forEach((row,i)=>{
    const c=cell(read(row,field),true);
    let group=groups.get(c.kind);
    if (!group) groups.set(c.kind,group=new Map());
    let index=group.get(c.id);
    if (index===undefined) {
      index=distinct.length;
      group.set(c.id,index);
      distinct.push(c);
    }
    if (sort) cells.push(distinct[index]);
    if ((!value || String(index)===value) && (!query || c.text.toLowerCase().includes(query))) indices.push(i);
  });
  if (sort) indices.sort((i,j)=>compare(cells[i],cells[j],sort==='desc') || i-j);
  return {indices,values:options(distinct)};
}
