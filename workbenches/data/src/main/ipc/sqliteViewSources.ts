// Only inspect the SQL text stored by SQLite. Never prepare or execute the view.
// SQLite identifiers fold ASCII, not every character affected by JavaScript toLowerCase().
export const sqliteName=(value:string)=>value.replace(/[A-Z]/g,c=>c.toLowerCase());
type Token={word:string;name?:string;end?:number};
const unsupported=()=>{throw Error('无法完整分析 SQLite 视图定义。')};
function tokens(sql:string) {
  if(sql.length>65536 || sql.includes('\0'))unsupported();
  const out:Token[]=[],stack:number[]=[];
  for(let i=0;i<sql.length;) {
    const ch=sql[i];
    if(/\s/.test(ch)){i++;continue}
    if(sql.startsWith('--',i)){const end=sql.indexOf('\n',i+2);i=end<0?sql.length:end+1;continue}
    if(sql.startsWith('/*',i)){const end=sql.indexOf('*/',i+2);if(end<0)unsupported();i=end+2;continue}
    if(ch==="'" || ch==='"' || ch==='[' || ch.charCodeAt(0)===96) {
      const close=ch==='['?']':ch;
      let name='',closed=false;
      i++;
      while(i<sql.length) {
        const c=sql[i++];
        if(c!==close){name+=c;continue}
        if(close!==']' && sql[i]===close){name+=c;i++;continue}
        closed=true;break;
      }
      if(!closed)unsupported();
      out.push(ch==="'"?{word:'literal'}:{word:'quoted',name});
    } else if(/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      const start=i++;
      while(i<sql.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i]))i++;
      const name=sql.slice(start,i);
      out.push({word:sqliteName(name),name});
    } else {
      if(ch==='('){stack.push(out.length);if(stack.length>64)unsupported()}
      if(ch===')'){const index=stack.pop();if(index===undefined)return unsupported();out[index].end=out.length}
      out.push({word:ch});i++;
    }
  }
  if(stack.length)unsupported();
  return out;
}

export function sqliteSources(sql:string):string[] {
  const t=tokens(sql),sources=new Map<string,string>();
  const word=(i:number)=>t[i]?.word;
  const name=(i:number):string=>t[i]?.name || unsupported();
  const close=(i:number):number=>t[i]?.end ?? unsupported();
  if(word(0)!=='create' || word(1)!=='view')unsupported();
  const as=t.findIndex(token=>token.word==='as');
  if(as<3 || !['select','with','values'].includes(word(as+1)))unsupported();
  const stop=new Set(['where','group','having','limit','order','union','intersect','except','window','returning']);
  function walk(start:number,stopAt:number,outer:Set<string>) {
    const scope=new Set(outer);
    let i=start;
    // A WITH clause can reference a later CTE. Collect all names before walking the bodies.
    if(word(i)==='with') {
      i++;
      if(word(i)==='recursive')i++;
      const bodies:number[]=[];
      do {
        scope.add(sqliteName(name(i++)));
        if(word(i)==='(')i=close(i)+1;
        if(word(i++)!=='as')unsupported();
        if(word(i)==='not')i++;
        if(word(i)==='materialized')i++;
        bodies.push(i);i=close(i)+1;
        if(word(i)!==',')break;
        i++;
      } while(i<stopAt);
      for(const open of bodies)walk(open+1,close(open),scope);
    }
    let inFrom=false;
    while(i<stopAt) {
      const key=word(i++);
      if(key==='(') {
        const end=close(i-1);
        walk(i,end,scope);
        i=end+1;
      } else if(stop.has(key))inFrom=false;
      else if(key==='from' && word(i-2)==='distinct')continue; // IS [NOT] DISTINCT FROM is a comparison.
      else if(key==='from' || key==='join' || (key===',' && inFrom)) {
        inFrom=true;
        if(word(i)==='(') {
          if(!['select','with','values'].includes(word(i+1)))unsupported();
          continue;
        }
        let part=name(i++);
        const qualified=word(i)==='.';
        if(qualified) {
          if(sqliteName(part)!=='main')unsupported();
          part=name(i+1);i+=2;
        }
        if(word(i)==='(' || word(i)==='.')unsupported();
        const id=sqliteName(part);
        if(qualified || !scope.has(id))sources.set(id,part);
      }
    }
  }
  walk(as+1,t.length,new Set());
  return [...sources.values()];
}
