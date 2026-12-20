/** Tab-local drafts are discarded when the authenticated session ends. */
const texts=new Map<string,string>();
const records=new Map<string,unknown>();
const composerMarks = new Map<string, { text: string; updatedAt: number }>();
let generation=0;
let revision = 0;
const listeners = new Set<() => void>();
function notify() {
  revision++;
  for (const listener of listeners) listener();
}
export const sessionDrafts={
  get:(key:string)=>texts.get(key) ?? '',
  set: (key: string, value: string) => {
    if ((texts.get(key) ?? '') === value) return;
    if (value) texts.set(key, value);
    else texts.delete(key);
    notify();
  },
  revision: () => revision,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  read:<T,>(key:string)=>records.get(key) as T|undefined,
  save:(key:string,value:unknown,expectedGeneration:number)=>{if(generation === expectedGeneration)records.set(key,value);},
  composerMark: (key: string) => composerMarks.get(key),
  markComposer: (key: string, text: string, updatedAt: number) => {
    composerMarks.set(key, { text, updatedAt });
    notify();
  },
  generation:()=>generation,
  clear:()=>{generation++;texts.clear();records.clear();composerMarks.clear();notify();}
};
