import {NextRequest,NextResponse} from "next/server";
import {getServerSession} from "next-auth";
import {authOptions} from "@/lib/auth";
import {uploadImage} from "@/lib/cloudinary";
import {prisma} from "@/lib/prisma";
import {apiError} from "@/lib/api-errors";
import {applyRateLimit} from "@/lib/rate-limiter";
import {photoSelect} from "@/lib/meet-technician/photo-approval";
import {PHOTO_FOLDER,queuePhotoDeletion,deletePhotos,discardUnsavedPhoto,photoPublicId} from "@/lib/meet-technician/photo-storage";
import {withStaff,invalid} from "@/lib/meet-technician/staff";

function matches(type:string,b:Buffer){
 switch(type){
 case "image/jpeg":case "image/jpg": return b.subarray(0,3).toString("hex")==="ffd8ff";
 case "image/png":return b.subarray(0,8).toString("hex")==="89504e470d0a1a0a";
 case "image/gif":return /^GIF8[79]a$/.test(b.toString("latin1",0,6));
 case "image/webp":return b.toString("latin1",0,4)==="RIFF" && b.toString("latin1",8,12)==="WEBP";
 default:return false;
 }
}

export function POST(request:NextRequest){
 return withStaff(request,()=>getServerSession(authOptions),async userId=>{
 const limited=await applyRateLimit(request,{maxRequests:10,windowMs:15*60*1000,prefix:"technician-photo",key:userId,failClosedOnUpstashError:true});
 if(limited) return limited;
 const file=(await request.formData().catch(()=>null))?.get("file");
 if(!file || typeof file==="string" || file.size>5*1024*1024) return invalid(request,"Choose a photo up to 5 MB.");
 const bytes=Buffer.from(await file.arrayBuffer());
 if(!matches(file.type,bytes)) return invalid(request,"Choose a JPEG, PNG, GIF or WebP photo.");
 const {secure_url:photoPendingUrl,public_id:publicId}=await uploadImage("data:"+file.type+";base64,"+bytes.toString("base64"),PHOTO_FOLDER,{
 transformation:[{width:600,height:600,crop:"fill",gravity:"auto"},{quality:"auto"}]
 });
 let replaced:string[]|null;
 try{
 // Only the URL is stored, so it must lead back to this file or the photo could never be deleted.
 if(photoPublicId(photoPendingUrl)!==publicId) throw new Error("Stored photo URL does not match its file");
 replaced=await prisma.$transaction(async tx=>{
 const {photoPendingUrl:previous}=await tx.technicianPublicProfile.upsert({where:{userId},create:{userId},update:{},select:{photoPendingUrl:true}});
 const {count}=await tx.technicianPublicProfile.updateMany({where:{userId,photoPendingUrl:previous},data:{photoPendingUrl}});
 return count?queuePhotoDeletion(tx,[previous],"photo_replaced"):null;
 });
 }catch(error){await discardUnsavedPhoto(publicId);throw error;}
 if(!replaced){
 await discardUnsavedPhoto(publicId);
 return apiError(request,{status:409,code:"CONFLICT",message:"Your photo changed while this one was uploading. Please try again."});
 }
 await deletePhotos(replaced);
 return NextResponse.json({data:{photoPendingUrl}});
 });
}

export function DELETE(request:NextRequest){
 return withStaff(request,()=>getServerSession(authOptions),async userId=>{
 const profile=await prisma.technicianPublicProfile.findUnique({where:{userId},select:photoSelect});
 if(profile){
 const deleted=await prisma.$transaction(async tx=>{
 const {count}=await tx.technicianPublicProfile.updateMany({where:{userId,...profile},data:{photoPendingUrl:null,photoApprovedUrl:null,photoApprovedAt:null,photoApprovedById:null,photoApprovedOrganizationId:null}});
 return count?queuePhotoDeletion(tx,[profile.photoPendingUrl,profile.photoApprovedUrl],"photo_withdrawn"):null;
 });
 if(!deleted) return apiError(request,{status:409,code:"CONFLICT",message:"Your photo changed just now. Please try again."});
 await deletePhotos(deleted);
 }
 return NextResponse.json({data:{photoPendingUrl:null,photoApprovedUrl:null}});
 });
}
