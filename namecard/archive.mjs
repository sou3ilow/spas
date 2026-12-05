import {normalizeTags} from './fields.js';
const imageColumns={A:'表画像',B:'裏画像'};
const formulaPrefix=/^(?:'|\s*[=+@-]|[\t\r\n])/;

function csvCell(value){
  const text=String(value??'');
  // Escape spreadsheet formula prefixes and literal leading apostrophes reversibly.
  return '"'+((formulaPrefix.test(text)?"'":'')+text).replaceAll('"','""')+'"';
}

export async function exportArchive(labels,ids,getCard,getImage,progress){
  const zip=new JSZip(),lines=[],tagRows={};
  const addRow=values=>lines.push(values.map(csvCell).join(','));
  addRow(['ID',...Object.values(labels),...Object.values(imageColumns)]);
  for(const [index,id] of ids.entries()){
    progress(index+1,ids.length);
    const card=await getCard(id),paths={};
    for(const {side} of card.sides){
      const path='images/'+card.scan_id+'-'+side+'.jpg';
      zip.file(path,await getImage(id,side));paths[side]=path;
    }
    if(card.tags?.length)tagRows[card.scan_id]=card.tags;
    addRow([card.scan_id,...Object.keys(labels).map(k=>card.fields[k]),paths.A,paths.B]);
  }
  if(Object.keys(tagRows).length)zip.file('tags.json',JSON.stringify(tagRows));
  zip.file('cards.csv','\uFEFF'+lines.join('\r\n')+'\r\n');
  return zip.generateAsync({type:'blob',compression:'STORE'});
}


function csvRows(text){
  const rows=[];let row=[],cell='',quoted=false;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(ch==='"'){
      if(quoted&&text[i+1]==='"'){cell+='"';i++;}else quoted=!quoted;
    }else if(!quoted&&ch===','){row.push(cell);cell='';}
    else if(!quoted&&(ch==='\n'||ch==='\r')){
      if(ch==='\r'&&text[i+1]==='\n')i++;
      row.push(cell);rows.push(row);row=[];cell='';
    }else cell+=ch;
  }
  if(quoted)throw Error('CSVの引用符が閉じていません');
  if(row.length||cell)rows.push([...row,cell]);
  return rows;
}
async function bytesOf(entry,limit){
  if(!entry||entry.dir||entry._data?.uncompressedSize>limit)throw Error('ZIPのファイルがないか、大きすぎます');
  const data=await entry.async('uint8array');
  if(data.byteLength>limit)throw Error('ZIPの展開サイズが大きすぎます');
  return data;
}
export async function readArchive(file,labels){
  const zip=await JSZip.loadAsync(file);
  if(Object.keys(zip.files).length>10002)throw Error('ZIPのファイル数が多すぎます');
  const rows=csvRows(new TextDecoder('utf-8',{fatal:true}).decode(await bytesOf(zip.file('cards.csv'),8*1024**2)));
  const header=rows.shift()||[],expected=['ID',...Object.values(labels),...Object.values(imageColumns)];
  if(header.length!==expected.length||!expected.every(h=>header.includes(h))||rows.length>5000)throw Error('名刺CSVの形式または件数が不正です');
  const tagFile=zip.file('tags.json');
  const tagRows=tagFile?JSON.parse(new TextDecoder().decode(await bytesOf(tagFile,8*1024**2))):{};
  if(!tagRows||typeof tagRows!=='object'||Array.isArray(tagRows))throw Error('タグの形式が不正です');
  const cards=[],seen=new Set();let total=0;
  for(const row of rows){
    if(row.length!==header.length)throw Error('名刺CSVの列数が不正です');
    const get=name=>row[header.indexOf(name)];
    const fields=Object.fromEntries(Object.entries(labels).map(([key,label])=>{
      const v=get(label);return [key,v.startsWith("'")&&formulaPrefix.test(v.slice(1))?v.slice(1):v];
    }));
    const sides=[];
    for(const [side,label] of Object.entries(imageColumns)){
      const path=get(label);if(!path)continue;
      if(!/^images\/[^/\\]+\.jpg$/.test(path)||seen.has(path))throw Error('画像参照が不正です');
      seen.add(path);const bytes=await bytesOf(zip.file(path),12*1024**2);
      total+=bytes.length;
      if(total>1024**3||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)throw Error('名刺JPEGのサイズまたは形式が不正です');
      sides.push({side,blob:new Blob([bytes],{type:'image/jpeg'})});
    }
    if(!sides.length)throw Error('名刺画像がありません');
    cards.push({fields,sides,tags:normalizeTags(Object.hasOwn(tagRows,get('ID'))?tagRows[get('ID')]:[])});
  }
  return cards;
}
