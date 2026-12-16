import {NextRequest,NextResponse} from "next/server";
import {apiError} from "@/lib/api-errors";
import {prisma} from "@/lib/prisma";
import {getOrganizationOwner} from "@/lib/organization-credits";
import {firstNameOf} from "@/lib/meet-technician/first-name";
import {withStaff,invalid} from "@/lib/meet-technician/staff";

function review(request:NextRequest,run:(caller:string,ownerId:string)=>Promise<Response>){
 return withStaff(request,async caller=>{
 const user=await prisma.user.findUnique({where:{id:caller},select:{role:true}});
 const ownerId=user?.role==="ADMIN" || user?.role==="MANAGER" ? await getOrganizationOwner(caller):null;
 if(!ownerId) return apiError(request,{status:403,code:"FORBIDDEN",message:"Only an owner or manager can check photos."});
 return run(caller,ownerId);
 });
}

function tenant(ownerId:string){
 return {OR:[{userId:ownerId},{user:{organization:{ownerId}}}]};
}

export function GET(request:NextRequest){
 return review(request,async (_,ownerId)=>{
 const rows=await prisma.technicianPublicProfile.findMany({
 where:{...tenant(ownerId),photoPendingUrl:{not:null}},
 select:{userId:true,photoPendingUrl:true,photoApprovedUrl:true,user:{select:{name:true}}}
 });
 return NextResponse.json({data:rows.map(({user,...photo})=>({...photo,firstName:firstNameOf(user.name)}))});
 });
}

export function POST(request:NextRequest){
 return review(request,async (caller,ownerId)=>{
 const {userId,action,photoPendingUrl}=await request.json().catch(()=>null) ?? {};
 if(typeof userId!=="string" || !userId || userId.length>128 || !["approve","reject"].includes(action)) return invalid(request,"Choose a photo and an action.");
 if(await getOrganizationOwner(userId)!==ownerId) return apiError(request,{status:404,code:"NOT_FOUND",message:"Photo not found."});
 const profile=await prisma.technicianPublicProfile.findUnique({where:{userId},select:{photoPendingUrl:true}});
 const pending=profile?.photoPendingUrl;
 const conflict=()=>apiError(request,{status:409,code:"CONFLICT",message:"This photo is no longer waiting for review."});
 if(!pending || (photoPendingUrl!==undefined && pending!==photoPendingUrl)) return conflict();
 const result=await prisma.technicianPublicProfile.updateMany({
 where:{userId,photoPendingUrl:pending,...tenant(ownerId)},
 data:action==="approve"?{photoApprovedUrl:pending,photoPendingUrl:null,photoApprovedAt:new Date(),photoApprovedById:caller}:{photoPendingUrl:null}
 });
 if(!result.count) return conflict();
 return NextResponse.json({data:{userId}});
 });
}
