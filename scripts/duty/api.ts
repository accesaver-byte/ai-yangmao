export class DutyHttpError extends Error {
 constructor(readonly status:number){super('HTTP '+status);}
}
export function dutyApi(base:string,token:string){
 const root=new URL('/api/duty/',base);
 return async function request<T>(path:string,body?:unknown,parent?:AbortSignal):Promise<T>{
  const url=new URL(path.replace(/^\//,''),root);
  if(!url.href.startsWith(root.href))throw new Error('invalid_path');
  const get=body===undefined,signal=AbortSignal.any([AbortSignal.timeout(60000),...(parent?[parent]:[])]);
  for(let attempt=0;;attempt++){
   try{
    const response=await fetch(url,{method:get?'GET':'POST',redirect:'error',signal,
     headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!response.ok)throw new DutyHttpError(response.status);
    return await response.json() as T;
   }catch(error){
    if(!get||attempt||signal.aborted||error instanceof DutyHttpError||error instanceof SyntaxError)throw error;
   }
  }
 };
}
