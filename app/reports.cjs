const fs=require('node:fs'),z=require('node:zlib'),path=require('node:path'),os=require('node:os')
const xml=s=>String(s??'').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
const decl='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
function zip(parts){
 const chunks=[],central=[]
 let offset=0
 for(const [name,value] of Object.entries(parts)){
 const raw=Buffer.from(value),def=name!=='mimetype',buf=def?z.deflateRawSync(raw):raw,n=Buffer.from(name)
 const l=Buffer.alloc(30),g=Buffer.alloc(46)
 l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(2048,6);l.writeUInt16LE(def?8:0,8);l.writeUInt16LE(33,12)
 l.writeUInt32LE(z.crc32(raw),14);l.writeUInt32LE(buf.length,18);l.writeUInt32LE(raw.length,22);l.writeUInt16LE(n.length,26)
 g.writeUInt32LE(0x02014b50);g.writeUInt16LE(20,4);l.copy(g,6,4);g.writeUInt32LE(offset,42)
 chunks.push(l,n,buf);central.push(g,n);offset+=l.length+n.length+buf.length
 }
 const directory=Buffer.concat(central),tail=Buffer.alloc(22)
 tail.writeUInt32LE(0x06054b50);tail.writeUInt16LE(central.length/2,8);tail.writeUInt16LE(central.length/2,10);tail.writeUInt32LE(directory.length,12);tail.writeUInt32LE(offset,16)
 return Buffer.concat([...chunks,directory,tail])
}
function hwpx({title,meta,cols,rows,detail}){
 const {parts,prefix,pr}=JSON.parse(fs.readFileSync('report-base.json','utf8'))
 parts['Contents/content.hpf']=parts['Contents/content.hpf'].replace('REPORT_TITLE',()=>xml(title))
 parts['settings.xml']=parts['settings.xml'].replace('paraIDRef="3"','paraIDRef="0"')
 const section=detail?pr:pr.replace('landscape="WIDELY"','landscape="NARROWLY"')
 let seq=0,tableId=0,out=prefix
 const preview=[title,meta]
 function para(body,align=0,br=false){
 return '<hp:p id="'+seq+++'" paraPrIDRef="'+align+'" styleIDRef="0" pageBreak="'+Number(br)+'" columnBreak="0" merged="0">'+body+'</hp:p>'
 }
 const run=(text,style)=>'<hp:run charPrIDRef="'+style+'"><hp:t>'+xml(text)+'</hp:t></hp:run>'
 out+=para('<hp:run charPrIDRef="0">'+section+'</hp:run>'+run(title,1))
 out+=para(run(meta,0))+para(run('',0))
 function table(data,weights){
 const width=detail?47400:72000,sum=weights.reduce((a,b)=>a+b,0)
 const widths=weights.map(w=>Math.floor(width*w/sum))
 widths[widths.length-1]+=width-widths.reduce((a,b)=>a+b,0)
 const id=++tableId
 const body=data.map((row,r)=>{
 if(preview.length<50)preview.push(row.join('\t'))
 return '<hp:tr>'+row.map((value,j)=>{
 const head=r===0,label=detail&&j===0,center=head||label||(!detail&&widths[j]<9000)
 const fill=head?5:label?6:r%2?4:7
 const text=(value||'—').split(/\r\n?|\n/).map(line=>para(run(line,head?3:label?4:5),center?1:2)).join('')
 return `<hp:tc name="" header="${head?1:0}" hasMargin="1" protect="0" editable="0" dirty="0" borderFillIDRef="${fill}"><hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="${head||label?'CENTER':'TOP'}" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">${text}</hp:subList><hp:cellAddr colAddr="${j}" rowAddr="${r}"/><hp:cellSpan colSpan="1" rowSpan="1"/><hp:cellSz width="${widths[j]}" height="2400"/><hp:cellMargin left="390" right="390" top="420" bottom="420"/></hp:tc>`
 }).join('')+'</hp:tr>'
 }).join('')
 const markup=`<hp:tbl id="${1500000000+id}" zOrder="${id}" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="1" rowCnt="${data.length}" colCnt="${widths.length}" cellSpacing="0" borderFillIDRef="4" noAdjust="0"><hp:sz width="${width}" widthRelTo="ABSOLUTE" height="${2400*data.length}" heightRelTo="ABSOLUTE" protect="0"/><hp:pos treatAsChar="0" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/><hp:outMargin left="0" right="0" top="0" bottom="150"/><hp:inMargin left="390" right="390" top="420" bottom="420"/>${body}</hp:tbl>`
 out+=para('<hp:run charPrIDRef="0">'+markup+'<hp:t/></hp:run>')
 }
 if(detail){
 rows.forEach((row,i)=>{
 out+=para(run((i+1)+'.  '+row[0],2),0,i>0)
 table([['항목','내용'],...cols.slice(1).map((col,j)=>[col,row[j+1]])],[21,79])
 })
 }else{
 const weights=cols.length===5?[16,16,15,10,43]:cols.length===7?[10,9,15,19,7,29,11]:cols[0]==='학생'?[10,22,8,11,9,22,8,10]:[9,12,11,10,11,27,9,11]
 table([cols,...rows],weights.length===cols.length?weights:cols.map(()=>1))
 }
 parts['Contents/section0.xml']=out+'</hs:sec>'
 parts['Preview/PrvText.txt']=preview.join('\r\n')
 return zip(parts)
}

function xlsx({title,meta,cols,rows,widths}){
 const ns='http://schemas.openxmlformats.org/spreadsheetml/2006/main',rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships'
 const rels=items=>decl+'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+items.map(([type,target],i)=>'<Relationship Id="rId'+(i+1)+'" Type="'+rel+'/'+type+'" Target="'+target+'"/>').join('')+'</Relationships>'
 const parts={}
 parts['[Content_Types].xml']=decl+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'+[['workbook','sheet.main'],['styles','styles'],['worksheets/sheet1','worksheet']].map(([name,type])=>'<Override PartName="/xl/'+name+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.'+type+'+xml"/>').join('')+'</Types>'
 parts['_rels/.rels']=rels([['officeDocument','xl/workbook.xml']])
 parts['xl/workbook.xml']=decl+'<workbook xmlns="'+ns+'" xmlns:r="'+rel+'"><sheets><sheet name="결과" sheetId="1" r:id="rId1"/></sheets></workbook>'
 parts['xl/_rels/workbook.xml.rels']=rels([['worksheet','worksheets/sheet1.xml'],['styles','styles.xml']])
 const fonts=['<color rgb="FF21394C"/>','<b/><color rgb="FF204C71"/>','<b/><color rgb="FFFFFFFF"/>'].map((v,i)=>'<font><name val="맑은 고딕"/><sz val="'+(i===1?14:10)+'"/>'+v+'</font>').join('')
 const fills=['335F83','EDF4F9'].map(color=>'<fill><patternFill patternType="solid"><fgColor rgb="FF'+color+'"/><bgColor indexed="64"/></patternFill></fill>').join('')
 const styles=[[0,0],[1,0],[2,2],[0,3]].map(([f,b])=>'<xf numFmtId="0" fontId="'+f+'" fillId="'+b+'" borderId="0" xfId="0" applyAlignment="1" applyFill="1" applyFont="1"><alignment vertical="center" wrapText="1"/></xf>').join('')
 parts['xl/styles.xml']=decl+'<styleSheet xmlns="'+ns+'"><fonts count="3">'+fonts+'</fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'+fills+'</fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4">'+styles+'</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
 const letter=i=>String.fromCharCode(65+i),last=letter(cols.length-1)
 let sheet=decl+'<worksheet xmlns="'+ns+'"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0" showGridLines="0"><pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>'+widths.map((w,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+w+'" customWidth="1"/>').join('')+'</cols><sheetData>'
 let index=1
 function add(values,style,ht){
 sheet+='<row r="'+index+'" ht="'+ht+'" customHeight="1">'+values.map((v,j)=>'<c r="'+letter(j)+index+'" s="'+style+'" t="inlineStr"><is><t xml:space="preserve">'+xml(v)+'</t></is></c>').join('')+'</row>';index++
 }
 add([],0,7);add([title],1,28);add([meta],0,meta.length>65?55:26);add(cols,2,25)
 for(const row of rows){
 const blocks=row.map((v,j)=>{
 const lines=[],limit=Math.max(5,widths[j]-3)
 let str='',length=0
 for(const ch of v){const size=ch.charCodeAt(0)>127?2:1;if(ch==='\n'||length+size>limit){lines.push(str);str='';length=0;if(ch==='\n')continue}str+=ch;length+=size}
 lines.push(str);return lines
 })
 const n=Math.max(...blocks.map(x=>x.length))
 for(let start=0;start<n;start+=19){
 const values=blocks.map((x,j)=>x.length<=19?(start===0||j===0?row[j]:''):x.slice(start,start+19).join('\n'))
 add(values,index%2?0:3,Math.max(26,Math.min(19,n-start)*19+8))
 }
 }
 parts['xl/worksheets/sheet1.xml']=sheet+'</sheetData><autoFilter ref="A4:'+last+(index-1)+'"/><mergeCells count="2"><mergeCell ref="A2:'+last+'2"/><mergeCell ref="A3:'+last+'3"/></mergeCells><pageMargins left="0.25" right="0.25" top="0.4" bottom="0.4" header="0.2" footer="0.2"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>'
 return zip(parts)
}
function html({title,meta,cols,rows,detail}){
 const body=detail?rows.map((row,i)=>'<article><h2>'+(i+1)+'. '+xml(row[0])+'</h2>'+row.slice(1).map((v,j)=>'<div><b>'+xml(cols[j+1])+'</b><p>'+xml(v||'—')+'</p></div>').join('')+'</article>').join(''):'<table><thead><tr>'+cols.map(x=>'<th>'+xml(x)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+xml(x||'—')+'</td>').join('')+'</tr>').join('')+'</tbody></table>'
 return '<!doctype html><html lang="ko"><meta charset="UTF-8"><title>'+xml(title)+'</title><style>@page{size:A4 '+(detail?'portrait':'landscape')+';margin:15mm}*{box-sizing:border-box}body{margin:0;color:#1b3347;font:10pt/1.65 "Malgun Gothic",sans-serif;overflow-wrap:anywhere;print-color-adjust:exact}header{border-bottom:2px solid #28547b;padding-bottom:12px;margin-bottom:18px;color:#536c80;font-size:9pt}small{font-weight:bold;color:#376a90;letter-spacing:2px}h1{font-size:18pt;color:#183d5c;margin:4px 0}table{width:100%;border-collapse:collapse;font-size:9pt}th,td{border-bottom:1px solid #d8e4ed;padding:7px 8px;text-align:left;vertical-align:top;white-space:pre-wrap}th{background:#e9f1f7;color:#18466d;white-space:nowrap}td:first-child{font-weight:bold;min-width:55px}tr:nth-child(even){background:#f6f9fc}tr{break-inside:avoid}article{margin-bottom:24px}h2{font-size:13pt;background:#eaf1f7;padding:9px 12px;break-after:avoid}article div{border-bottom:1px solid #dce5ec;padding:8px}b{display:block;font-size:9pt;color:#35668d;break-after:avoid}p{white-space:pre-wrap;margin:3px 0;orphans:2;widows:2}@media screen{body{padding:24px}table{min-width:640px}}</style><header><small>배움기록</small><h1>'+xml(title)+'</h1>'+xml(meta)+'</header>'+body+'</html>'
}
async function pdf(doc){
 const exe=[process.env.PROGRAMFILES+'/Google/Chrome/Application/chrome.exe',process.env['ProgramFiles(x86)']+'/Microsoft/Edge/Application/msedge.exe'].find(f=>fs.existsSync(f))
 if(!exe)throw Error('browser')
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'baeum-pdf-'))
 try{
 const out=path.join(dir,'report.pdf'),input=path.join(dir,'print.html')
 fs.writeFileSync(input,html(doc))
 await require('node:util').promisify(require('node:child_process').execFile)(exe,['--headless=new','--disable-extensions','--no-first-run','--disable-background-networking','--no-pdf-header-footer','--user-data-dir='+path.join(dir,'profile'),'--print-to-pdf='+out,require('node:url').pathToFileURL(input).href],{windowsHide:true,timeout:60000})
 return fs.readFileSync(out)
 }finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150})}
}
module.exports=async function report({b,check,res}){
 const {title,meta,rows,cols,widths,format}=b
 check(['preview','pdf','xlsx','hwpx'].includes(format)&&typeof title==='string'&&typeof meta==='string'&&Array.isArray(cols)&&cols.length>=2&&cols.length<=20&&cols.every(x=>typeof x==='string')&&Array.isArray(rows)&&rows.length>0&&rows.every(row=>Array.isArray(row)&&row.length===cols.length&&row.every(x=>typeof x==='string'))&&Array.isArray(widths)&&widths.length===cols.length&&widths.every(x=>Number.isInteger(x)&&x>=5&&x<=100))
 const mime={preview:'text/html; charset=utf-8',pdf:'application/pdf',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',hwpx:'application/hwp+zip'}
 let out
 try{out=await ({preview:html,pdf,xlsx,hwpx})[format](b)}catch{check(false,format==='pdf'?'PDF 자동 저장 실패 · 인쇄 화면에서 PDF로 저장을 선택하세요.':'파일 생성에 실패했습니다.')}
 res.setHeader('Content-Type',mime[format])
 res.end(out)
}


