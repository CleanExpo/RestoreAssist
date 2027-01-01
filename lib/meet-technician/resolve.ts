import {prisma} from "@/lib/prisma";
import {resolveJobOrganization} from "@/lib/organization/tenant-organization";
import {hashMeetToken} from "./link";
import {approvedPhoto,photoSelect} from "./photo-approval";
import {firstNameOf} from "./first-name";
import {containsBannedStandardNames} from "./banned-names";

export type MeetPageData = {
 business:{name:string; logoUrl:string|null; bio:string|null;phone:string|null};
 technician:{firstName:string|null;photoUrl:string|null;bio:string|null}|null;
 expiresAt:Date;
};

function publicText(value?:string|null) {
 return value?.trim() && !containsBannedStandardNames(value) ? value.trim() : null;
}

export async function loadMeetTechnicianPage(token:string, now=new Date()):Promise<MeetPageData|null>{
 if(!token) return null;
 const link=await prisma.meetTechnicianLink.findUnique({
 where:{tokenHash:hashMeetToken(token)},
 select:{expiresAt:true,revokedAt:true,technicianUserId:true,inspection:{select:{
 userId:true,createdAt:true,technicianId:true
 }}}
 });
 if(!link || link.revokedAt || link.expiresAt<=now) return null;
 const owner=await resolveJobOrganization(link.inspection.userId,link.inspection.createdAt);
 const org=owner && await prisma.organization.findUnique({where:{id:owner.id},select:{
 id:true,ownerId:true,name:true,tradingName:true,logoUrl:true,aboutCopy:true,phone:true
 }});
 if(!org) return null;
 const id=link.technicianUserId ?? link.inspection.technicianId;
 const user=id ? await prisma.user.findUnique({where:{id},select:{
 name:true,organizationId:true,technicianPublicProfile:{select:{bioApproved:true,...photoSelect}}
 }}) : null;
 const profile=user?.technicianPublicProfile;
 return {
 business:{name:publicText(org.tradingName ?? org.name) ?? "Our team",logoUrl:org.logoUrl,bio:publicText(org.aboutCopy),phone:publicText(org.phone)},
 technician:user && (user.organizationId===org.id || org.ownerId===id) ? {
 firstName:publicText(firstNameOf(user.name)),photoUrl:profile?approvedPhoto(profile,org.id):null,bio:publicText(profile?.bioApproved)
 } : null,
 expiresAt:link.expiresAt
 };
}
