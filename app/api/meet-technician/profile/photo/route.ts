import {NextRequest,NextResponse} from "next/server";
import {uploadImage} from "@/lib/cloudinary";
import {prisma} from "@/lib/prisma";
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
 return withStaff(request,async userId=>{
 const file=(await request.formData().catch(()=>null))?.get("file");
 if(!file || typeof file==="string" || file.size>5*1024*1024) return invalid(request,"Choose a photo up to 5 MB.");
 const bytes=Buffer.from(await file.arrayBuffer());
 if(!matches(file.type,bytes)) return invalid(request,"Choose a JPEG, PNG, GIF or WebP photo.");
 const {secure_url:photoPendingUrl}=await uploadImage("data:"+file.type+";base64,"+bytes.toString("base64"),"technician-photos",{
 transformation:[{width:600,height:600,crop:"fill",gravity:"auto"},{quality:"auto"}]
 });
 await prisma.technicianPublicProfile.upsert({where:{userId},create:{userId,photoPendingUrl},update:{photoPendingUrl}});
 return NextResponse.json({data:{photoPendingUrl}});
 });
}

export function DELETE(request:NextRequest){
 return withStaff(request,async userId=>{
 await prisma.technicianPublicProfile.updateMany({where:{userId},data:{photoPendingUrl:null,photoApprovedUrl:null,photoApprovedAt:null,photoApprovedById:null}});
 return NextResponse.json({data:{photoPendingUrl:null,photoApprovedUrl:null}});
 });
}
