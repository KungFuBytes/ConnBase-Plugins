// InnoDB records file-system names. Refuse ambiguous spellings *before*
// creating any table rather than discovering an unverifiable ID after DDL.
function fileName(name:string) {
  if (!(/^[A-Za-z0-9_$\u3400-\u4dbf\u4e00-\u9fff]+$/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d|clock\$)$/i.test(name))) throw Error('无法核实 InnoDB 对象名称。');
  return name.replace(/[^A-Za-z0-9_]/g,c=>'@'+c.charCodeAt(0).toString(16).padStart(4,'0'));
}

export function innodbName(database:string,table:string) {
  return fileName(database)+'/'+fileName(table);
}
