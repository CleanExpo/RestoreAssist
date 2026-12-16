import {getServerSession} from "next-auth";
import {authOptions} from "@/lib/auth";
import {apiError,fromException} from "@/lib/api-errors";
import type {NextRequest} from "next/server";

export async function withStaff(request:NextRequest,run:(userId:string)=>Promise<Response>){
 try{
 const session=await getServerSession(authOptions);
 if(!session?.user?.id) return apiError(request,{status:401,code:"UNAUTHORIZED",message:"Please sign in."});
 return await run(session.user.id);
 }catch(error){return fromException(request,error)}
}

export function invalid(request:NextRequest,message:string){
 return apiError(request,{status:400,code:"VALIDATION",message});
}
