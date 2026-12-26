import type {Session} from "next-auth";
import {apiError,fromException} from "@/lib/api-errors";
import {validateCsrf} from "@/lib/csrf";
import type {NextRequest} from "next/server";

export async function withStaff(request:NextRequest,getSession:()=>Promise<Session|null>,run:(userId:string)=>Promise<Response>){
 try{
 const crossSite=validateCsrf(request);
 if(crossSite) return crossSite;
 const session=await getSession();
 if(!session?.user?.id) return apiError(request,{status:401,code:"UNAUTHORIZED",message:"Please sign in."});
 return await run(session.user.id);
 }catch(error){return fromException(request,error)}
}

export function invalid(request:NextRequest,message:string){
 return apiError(request,{status:400,code:"VALIDATION",message});
}
