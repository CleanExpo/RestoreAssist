import {NextRequest,NextResponse} from "next/server";
import {getServerSession} from "next-auth";
import {authOptions} from "@/lib/auth";
import {apiError} from "@/lib/api-errors";
import {prisma} from "@/lib/prisma";
import {firstNameOf} from "@/lib/meet-technician/first-name";
import {awaitingIn,awaitingPhoto,businessOf,businessSelect,photoSelect,photosFor,worksIn} from "@/lib/meet-technician/photo-approval";
import {queuePhotoDeletion,deletePhotos} from "@/lib/meet-technician/photo-storage";
import {withStaff,invalid} from "@/lib/meet-technician/staff";

function review(request:NextRequest,run:(caller:string,businessIds:string[])=>Promise<Response>){
 return withStaff(request,()=>getServerSession(authOptions),async caller=>{
 const user=await prisma.user.findUnique({where:{id:caller},select:{role:true,organizationId:true,ownedOrganizations:{select:{id:true},take:100}}});
 // An owner checks photos for each business they own, a manager for the one they work in.
 const businessIds=user?.role==="ADMIN"?user.ownedOrganizations.map(({id})=>id):user?.role==="MANAGER" && user.organizationId?[user.organizationId]:[];
 if(!businessIds.length) return apiError(request,{status:403,code:"FORBIDDEN",message:"Only an owner or manager can check photos."});
 return run(caller,businessIds);
 });
}

const PAGE=100;

export function GET(request:NextRequest){
 return review(request,async (_,businessIds)=>{
 const rows=await prisma.technicianPublicProfile.findMany({
 where:awaitingIn(businessIds),
 select:{userId:true,...photoSelect,user:{select:{name:true,...businessSelect}}},
 orderBy:{updatedAt:"asc"},take:PAGE+1
 });
 // Oldest first, so the rest move up as these are checked.
 return NextResponse.json({more:rows.length>PAGE,data:rows.slice(0,PAGE).map(({userId,user,...photos})=>({userId,firstName:firstNameOf(user.name),...photosFor(photos,businessOf(user))}))});
 });
}

export function POST(request:NextRequest){
 return review(request,async (caller,businessIds)=>{
 const {userId,action,photoPendingUrl}=await request.json().catch(()=>null) ?? {};
 if(typeof userId!=="string" || !userId || userId.length>128 || !["approve","reject"].includes(action)) return invalid(request,"Choose a photo and an action.");
 if(typeof photoPendingUrl!=="string" || !photoPendingUrl) return invalid(request,"Say which photo you checked.");
 const technician=await prisma.user.findUnique({where:{id:userId},select:{...businessSelect,technicianPublicProfile:{select:photoSelect}}});
 const business=technician && businessOf(technician);
 if(!business || !businessIds.includes(business)) return apiError(request,{status:404,code:"NOT_FOUND",message:"Photo not found."});
 const photos=technician.technicianPublicProfile;
 const awaiting=photos && awaitingPhoto(photos,business);
 const conflict=()=>apiError(request,{status:409,code:"CONFLICT",message:"This photo is no longer waiting for review."});
 if(!photos || !awaiting || awaiting!==photoPendingUrl) return conflict();
 const {photoPendingUrl:pending,photoApprovedUrl:live,photoApprovedOrganizationId}=photos;
 const approve=action==="approve";
 // With no new photo, the one being checked is the one another business approved.
 const carriedOver=!pending;
 const deleted=await prisma.$transaction(async tx=>{
 const result=await tx.technicianPublicProfile.updateMany({
 where:{userId,photoPendingUrl:pending,photoApprovedUrl:live,photoApprovedOrganizationId,user:worksIn(business)},
 data:approve?{photoApprovedUrl:awaiting,photoPendingUrl:null,photoApprovedAt:new Date(),photoApprovedById:caller,photoApprovedOrganizationId:business}
 :carriedOver?{photoApprovedUrl:null,photoApprovedAt:null,photoApprovedById:null,photoApprovedOrganizationId:null}:{photoPendingUrl:null}
 });
 if(!result.count) return null;
 return queuePhotoDeletion(tx,[approve?(carriedOver?null:live):awaiting],approve?"photo_replaced":"photo_rejected");
 });
 if(!deleted) return conflict();
 await deletePhotos(deleted);
 return NextResponse.json({data:{userId}});
 });
}
