/** Tab-local drafts are discarded when the authenticated session ends. */
const texts=new Map<string,string>();
const records=new Map<string,unknown>();
let generation=0;
export const sessionDrafts={
  get:(key:string)=>texts.get(key) ?? '',
  set:(key:string,value:string)=>{value ? texts.set(key,value) : texts.delete(key);},
  read:<T,>(key:string)=>records.get(key) as T|undefined,
  save:(key:string,value:unknown,expectedGeneration:number)=>{if(generation === expectedGeneration)records.set(key,value);},
  generation:()=>generation,
  clear:()=>{generation++;texts.clear();records.clear();}
};
