export interface DataNode {pointer:string;parent?:string;key:string;depth:number;value:unknown;size:number;container:boolean}
export interface StructuredData {value:unknown;nodes:DataNode[];table?:{rows:Record<string,unknown>[];columns:string[];pointer:string}}
type JsonParseFailure='size-limit'|'number-source-unavailable';
export type StructuredDataFailure=JsonParseFailure|'invalid-json'|'scalar'|'depth-limit'|'value-limit'|'parse-failed';
type StructuredDataReading={data:StructuredData;reason?:never}|{data?:never;reason:StructuredDataFailure};

class CapturedJsonError extends Error {
 readonly reason:JsonParseFailure;
 constructor(reason:JsonParseFailure,message:string){super(message);this.reason=reason;}
}

const numberSource=Symbol('captured JSON number');
interface NumberToken {[numberSource]:string}
const numberToken=(value:unknown):value is NumberToken=>!!value&&typeof value==='object'&&numberSource in value;
export const isDataRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)&&!numberToken(value);
const record=isDataRecord;
/** Serialize a selected captured value without rounding numeric literals or changing their type. */
export function dataText(value:unknown):string{
 if(numberToken(value))return value[numberSource];
 if(Array.isArray(value))return `[${value.map(dataText).join(',')}]`;
 if(record(value))return `{${Object.entries(value).map(([key,item])=>`${JSON.stringify(key)}:${dataText(item)}`).join(',')}}`;
 return JSON.stringify(value)??'Unavailable';
}
export const pointerKey=(key:string)=>key.replaceAll('~','~0').replaceAll('/','~1');
export function parseCapturedJson(text:string):unknown{
 if(text.length>262144||new TextEncoder().encode(text).byteLength>262144)throw new CapturedJsonError('size-limit','JSON exceeds limit');
 return JSON.parse(text,(_key,value,context?:{source?:string})=>{
  if(typeof value!=='number')return value;
  // Source-aware parsing keeps large ids, under/overflow and decimal spelling literal.
  // Older parsers must leave inspection unavailable rather than silently round evidence.
  if(typeof context?.source!=='string')throw new CapturedJsonError('number-source-unavailable','Lossless number source unavailable');
  return JSON.stringify(value)===context.source?value:{[numberSource]:context.source};
 });
}
export function structuredData(text:string):StructuredData|undefined{
 return inspectStructuredData(text).data;
}
export function inspectStructuredData(text:string):StructuredDataReading{
 let value:unknown;
 try{value=parseCapturedJson(text);}catch(error){
  if(error instanceof CapturedJsonError)return {reason:error.reason};
  if(error instanceof SyntaxError)return {reason:'invalid-json'};
  return {reason:'parse-failed'};
 }
 if(!record(value)&&!Array.isArray(value))return {reason:'scalar'};
 const nodes:DataNode[]=[],pending:Array<{value:unknown;pointer:string;key:string;depth:number;parent:string|undefined}>=[{value,pointer:'',key:'$',depth:0,parent:undefined}];
 while(pending.length){const item=pending.pop()!;
  if(nodes.length>=25000)return {reason:'value-limit'};
  if(item.depth>80)return {reason:'depth-limit'};
  const childCount=Array.isArray(item.value)?item.value.length:record(item.value)?Object.keys(item.value).length:0;
  if(nodes.length+pending.length+childCount>=25000)return {reason:'value-limit'};
  const keys=Array.isArray(item.value)?Array.from({length:item.value.length},(_,index)=>String(index)):record(item.value)?Object.keys(item.value):[];
  const container=Array.isArray(item.value)||record(item.value);nodes.push({...item,size:keys.length,container});
  for(let index=keys.length-1;index>=0;index--){const key=keys[index]!;pending.push({value:(item.value as Record<string,unknown>)[key],key:Array.isArray(item.value)?`[${key}]`:key,pointer:`${item.pointer}/${pointerKey(key)}`,parent:item.pointer,depth:item.depth+1});}
 }
 const rows=Array.isArray(value)?value:record(value)&&Array.isArray(value.items)?value.items:undefined;
 let table:StructuredData['table'];
 if(rows?.length&&rows.every(record)){const columns=[...new Set(rows.flatMap(row=>Object.keys(row)))];if(columns.length&&columns.length<=32)table={rows,columns,pointer:Array.isArray(value)?'':'/items'};}
 return {data:{value,nodes,table}};
}
export function visibleDataNodes(nodes:DataNode[],expanded:Set<string>,query=''):DataNode[]{
 const needle=query.trim().toLowerCase();
 if(needle)return nodes.filter(node=>`${node.pointer} ${node.key} ${node.container?'':dataLabel(node.value)}`.toLowerCase().includes(needle)).slice(0,500);
 const visible:DataNode[]=[];let hidden:number|undefined;
 for(const node of nodes){if(hidden!==undefined&&node.depth>hidden)continue;hidden=undefined;visible.push(node);if(node.container&&!expanded.has(node.pointer))hidden=node.depth;}
 return visible;
}
export function dataLabel(value:unknown):string{return value===null?'null':Array.isArray(value)?`Array · ${value.length}`:record(value)?`Object · ${Object.keys(value).length}`:typeof value==='string'?value:dataText(value);}
