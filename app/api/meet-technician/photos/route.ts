import {NextRequest,NextResponse} from "next/server";
import {getServerSession} from "next-auth";
import {authOptions} from "@/lib/auth";
import {apiError} from "@/lib/api-errors";
import {prisma} from "@/lib/prisma";
import {getOrganizationOwner} from "@/lib/organization-credits";
import {firstNameOf} from "@/lib/meet-technician/first-name";
import {queuePhotoDeletion,deletePhotos} from "@/lib/meet-technician/photo-storage";
import {withStaff,invalid} from "@/lib/meet-technician/staff";

function review(request:NextRequest,run:(caller:string,ownerId:string)=>Promise<Response>){
 return withStaff(request,()=>getServerSession(authOptions),async caller=>{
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
 select:{userId:true,photoPendingUrl:true,photoApprovedUrl:true,user:{select:{name:true}}},
 orderBy:{updatedAt:"asc"},take:100
 });
 return NextResponse.json({data:rows.map(({user,...photo})=>({...photo,firstName:firstNameOf(user.name)}))});
 });
}

export function POST(request:NextRequest){
 return review(request,async (caller,ownerId)=>{
 const {userId,action,photoPendingUrl}=await request.json().catch(()=>null) ?? {};
 if(typeof userId!=="string" || !userId || userId.length>128 || !["approve","reject"].includes(action)) return invalid(request,"Choose a photo and an action.");
 if(typeof photoPendingUrl!=="string" || !photoPendingUrl) return invalid(request,"Say which photo you checked.");
 if(await getOrganizationOwner(userId)!==ownerId) return apiError(request,{status:404,code:"NOT_FOUND",message:"Photo not found."});
 const profile=await prisma.technicianPublicProfile.findUnique({where:{userId},select:{photoPendingUrl:true,photoApprovedUrl:true}});
 const pending=profile?.photoPendingUrl;
 const conflict=()=>apiError(request,{status:409,code:"CONFLICT",message:"This photo is no longer waiting for review."});
 if(!pending || pending!==photoPendingUrl) return conflict();
 const live=profile.photoApprovedUrl;
 const deleted=await prisma.$transaction(async tx=>{
 const result=await tx.technicianPublicProfile.updateMany({
 where:{userId,photoPendingUrl:pending,photoApprovedUrl:live,...tenant(ownerId)},
 data:action==="approve"?{photoApprovedUrl:pending,photoPendingUrl:null,photoApprovedAt:new Date(),photoApprovedById:caller}:{photoPendingUrl:null}
 });
 if(!result.count) return null;
 return queuePhotoDeletion(tx,[action==="approve"?live:pending],action==="approve"?"photo_replaced":"photo_rejected");
 });
 if(!deleted) return conflict();
 await deletePhotos(deleted);
 return NextResponse.json({data:{userId}});
 });
}
