import {NextRequest,NextResponse} from "next/server";
import {getServerSession} from "next-auth";
import {authOptions} from "@/lib/auth";
import type {Prisma} from "@prisma/client";
import {z} from "zod";
import {apiError} from "@/lib/api-errors";
import {prisma} from "@/lib/prisma";
import {approvedPhoto,businessOf,businessSelect,photoSelect,photosFor} from "@/lib/meet-technician/photo-approval";
import {withStaff,invalid} from "@/lib/meet-technician/staff";
import {firstNameOf} from "@/lib/meet-technician/first-name";
import {containsBannedStandardNames} from "@/lib/meet-technician/banned-names";
import {draftTechnicianBio} from "@/lib/meet-technician/draft-bio";
import {resolveWorkspaceAiKey,NoWorkspaceKeyError} from "@/lib/ai/resolve-workspace-ai-key";
import {requireActiveSubscription} from "@/lib/billing/subscription-gate";
import {applyRateLimit} from "@/lib/rate-limiter";

const fields=z.object({
 yearsInTrade:z.number().int().min(0).max(70).nullish(),
 certificationsText:z.string().max(500).nullish(),
 specialitiesText:z.string().max(500).nullish(),
 bioDraft:z.string().max(600).nullish()
}).strict();

const own={yearsInTrade:true,certificationsText:true,specialitiesText:true,bioDraft:true,bioApproved:true,bioApprovedAt:true,
 ...photoSelect,photoApprovedAt:true,updatedAt:true,user:{select:businessSelect}} as const;

/** What the technician sees: a photo only another business approved is waiting, not live. */
function view({user,photoApprovedOrganizationId,...profile}:Prisma.TechnicianPublicProfileGetPayload<{select:typeof own}>){
 const photos={...profile,photoApprovedOrganizationId};
 const business=businessOf(user);
 return {...profile,...photosFor(photos,business),photoApprovedAt:approvedPhoto(photos,business)?profile.photoApprovedAt:null};
}

/** Saves only if the profile is still as it was read, as the photo routes do. */
async function saveIfUnchanged(request:NextRequest,where:Prisma.TechnicianPublicProfileWhereInput & {userId:string},data:Prisma.TechnicianPublicProfileUpdateManyMutationInput){
 const {count}=await prisma.technicianPublicProfile.updateMany({where,data});
 const saved=count?await prisma.technicianPublicProfile.findUnique({where:{userId:where.userId},select:own}):null;
 if(!saved) return apiError(request,{status:409,code:"CONFLICT",message:"Your profile changed just now. Check it and try again."});
 return NextResponse.json({data:view(saved)});
}

async function firstName(userId:string){
 const user=await prisma.user.findUnique({where:{id:userId},select:{name:true}});
 return firstNameOf(user?.name);
}

export function GET(request:NextRequest){
 return withStaff(request,()=>getServerSession(authOptions),async userId=>{
 const profile=await prisma.technicianPublicProfile.findUnique({where:{userId},select:own});
 return NextResponse.json({data:{...(profile && view(profile)),firstName:await firstName(userId)}});
 });
}

export function PUT(request:NextRequest){
 return withStaff(request,()=>getServerSession(authOptions),async userId=>{
 const input=fields.safeParse(await request.json().catch(()=>null));
 if(!input.success) return invalid(request,"Use 0 to 70 years, up to 500 letters per field and up to 600 for your bio.");
 const data=await prisma.technicianPublicProfile.upsert({where:{userId},create:{userId,...input.data},update:input.data,select:own});
 return NextResponse.json({data:view(data)});
 });
}

export function POST(request:NextRequest){
 return withStaff(request,()=>getServerSession(authOptions),async userId=>{
 const body=await request.json().catch(()=>null);
 const profiles=prisma.technicianPublicProfile;
 const profile=await profiles.findUnique({where:{userId},select:own});
 if(body?.action==="withdrawBio"){
 await profiles.updateMany({where:{userId},data:{bioApproved:null,bioApprovedAt:null}});
 return NextResponse.json({data:{bioApproved:null}});
 }
 if(body?.action==="approveBio"){
 const bio=profile?.bioDraft;
 if(!bio?.trim() || bio.length>600) return invalid(request,"Write a bio of up to 600 characters first.");
 if(containsBannedStandardNames(bio)) return invalid(request,"Remove IICRC, ANSI and S500 or S520 names before you publish.");
 if(body.bioDraft!==undefined && body.bioDraft!==bio) return invalid(request,"Your draft has changed. Save it again first.");
 return saveIfUnchanged(request,{userId,bioDraft:bio},{bioApproved:bio,bioApprovedAt:new Date()});
 }
 if(body?.action!=="draft") return invalid(request,"Choose a bio action.");
 if(!profile || (profile.yearsInTrade==null && !profile.certificationsText?.trim() && !profile.specialitiesText?.trim())) return invalid(request,"Add at least one fact about your work first.");
 const limited=await applyRateLimit(request,{maxRequests:10,prefix:"meet-technician",key:userId,failClosedOnUpstashError:true});
 if(limited) return limited;
 const unpaid=await requireActiveSubscription(userId);
 if(unpaid) return unpaid;
 let apiKey:string;
 try{
 const key=await resolveWorkspaceAiKey(userId,"ANTHROPIC");
 if(key.source !== "byok") throw new NoWorkspaceKeyError("ANTHROPIC");
 apiKey=key.apiKey;
 }
 catch(error){
 if(error instanceof NoWorkspaceKeyError) return NextResponse.json({code:"AI_KEY_REQUIRED",error:"Add an AI key in Settings → AI providers, or write your bio yourself."},{status:402});
 throw error;
 }
 const {yearsInTrade,certificationsText,specialitiesText}=profile;
 const bioDraft=await draftTechnicianBio({userId,apiKey,facts:{firstName:await firstName(userId),yearsInTrade,certificationsText,specialitiesText}});
 if(!bioDraft) return invalid(request,"We could not write a bio. Please write it yourself.");
 return saveIfUnchanged(request,{userId,updatedAt:profile.updatedAt},{bioDraft});
 });
}
