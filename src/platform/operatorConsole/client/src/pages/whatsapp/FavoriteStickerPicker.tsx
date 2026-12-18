import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Empty, LoadingIndicator } from '#ui';
import { Star } from '../../components/ActionSymbols';
import { api, errorMessage, withQueryParams } from '../../api/client';
interface StickerPage { items:Array<{id:string;mimeType:string}>;hasMore:boolean;nextOffset:number;total:number }
export function FavoriteStickerPicker({ runtimeBindingId,onPick }: { runtimeBindingId:string;onPick:(id:string)=>Promise<void> }) {
  const [page,setPage]=useState<StickerPage>();const [items,setItems]=useState<StickerPage['items']>([]);const [loading,setLoading]=useState(false);const [error,setError]=useState('');const [selecting,setSelecting]=useState('');
  const load=useCallback(async(offset=0)=>{setLoading(true);setError('');try{const result=await api<StickerPage>(withQueryParams('/api/v1/whatsapp/stickers/favorites',{runtimeBindingId,offset}));setPage(result);setItems(old=>offset?[...old,...result.items]:result.items);}catch(cause){setError(errorMessage(cause));}finally{setLoading(false);}},[runtimeBindingId]);
  useEffect(()=>{void load();},[load]);
  return <section className="favorite-sticker-picker" aria-label="Favourite stickers"><header><Star size={18}/><strong>Favourites</strong><Button variant="text" size="small" onClick={()=>void load()}>Refresh</Button></header>
    {error&&<Alert tone="error" title={error} action={<Button size="small" onClick={()=>void load()}>Retry</Button>}/>}
    {loading&&!items.length?<LoadingIndicator/>:!items.length&&!error?<Empty compact description="No favourite stickers on this account"/>:null}
    <div className="favorite-sticker-grid">{items.map((sticker,index)=><button type="button" aria-label={`Choose favourite sticker ${index+1}`} key={sticker.id} disabled={Boolean(selecting)} onClick={()=>{setSelecting(sticker.id);void onPick(sticker.id).catch(cause=>setError(errorMessage(cause))).finally(()=>setSelecting(''));}}><img loading="lazy" src={withQueryParams(`/api/v1/whatsapp/stickers/favorites/${sticker.id}/image`,{runtimeBindingId})} alt="Favourite sticker"/>{selecting===sticker.id&&<LoadingIndicator size="small"/>}</button>)}</div>
    {page?.hasMore&&<Button fullWidth busy={loading} onClick={()=>void load(page.nextOffset)}>Load more stickers</Button>}
  </section>;
}
