import { useEffect,useRef,useState } from 'react';
import { Button } from 'antd';
import { RefreshCw } from 'lucide-react';
import { api,withQueryParams } from '../../api/client';
/** Announce new archive arrivals without replacing a page the operator is reading. */
export function ConversationUpdates(props:{runtimeBindingId:string;chatId:string;refreshIntervalMs:number;onRefresh:()=>void}) {
  const [changed,setChanged]=useState(false);
  const latest=useRef<string|undefined>(undefined);
  useEffect(()=>{
    latest.current=undefined;setChanged(false);
    const controller=new AbortController();
    const check=async()=>{
      try {
        const data=await api<{items:Array<{waMsgId:string}>}>(withQueryParams('/api/v1/chat/archive/messages',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,pageSize:1}),{signal:controller.signal});
        if(controller.signal.aborted)return;
        const id=data.items[0]?.waMsgId ?? '';
        if(latest.current !== undefined && latest.current !== id)setChanged(true);
        latest.current=id;
      } catch {/* Existing archive error surfaces handle authorization and availability. */}
    };
    void check();const interval=props.refreshIntervalMs > 0 ? window.setInterval(()=>{if(document.visibilityState==='visible')void check();},props.refreshIntervalMs) : undefined;
    return ()=>{controller.abort();window.clearInterval(interval);};
  },[props.runtimeBindingId,props.chatId,props.refreshIntervalMs]);
  return changed ? <Button type="primary" icon={<RefreshCw size={16}/>} onClick={()=>{setChanged(false);props.onRefresh();}}>New messages · show latest</Button> : null;
}
