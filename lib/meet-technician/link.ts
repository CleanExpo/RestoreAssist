import {prisma} from "@/lib/prisma";
import {getAppUrl} from "@/lib/app-url";
import {generateCaptureToken, hashCaptureToken} from "@/lib/capture-token";
import {computeMeetLinkExpiry} from "./link-expiry";

export const generateMeetToken = generateCaptureToken;
export const hashMeetToken = hashCaptureToken;

/** For the 'On my way' SMS (PR #2873) to call later; it does no auth, so the caller must already have checked the caller may act on this job. */
export async function getMeetTechnicianLink(inspectionId:string, opts: {
 technicianUserId?:string|null; createdByUserId?:string|null; now?:Date
} = {}):Promise<{url:string; expiresAt:Date}> {
 const job = await prisma.inspection.findUnique({where:{id:inspectionId},select:{id:true,technicianId:true}});
 if(!job) throw new Error("Job not found");
 const [appointments, visits] = await Promise.all([
 prisma.jobAppointment.aggregate({where:{inspectionId,status:{not:"CANCELLED"}},_max:{startsAt:true}}),
 prisma.siteVisit.aggregate({where:{inspectionId},_max:{arrivedAt:true}})
 ]);
 const start = appointments._max.startsAt;
 const arrival = visits._max.arrivedAt;
 const latestVisitAt = start && (!arrival || start > arrival) ? start : arrival;
 const expiresAt = computeMeetLinkExpiry({now:opts.now ?? new Date(),latestVisitAt});
 const {token,tokenHash}=generateMeetToken();
 await prisma.meetTechnicianLink.create({data:{inspectionId,tokenHash,expiresAt,
 technicianUserId:opts.technicianUserId ?? null,createdByUserId:opts.createdByUserId ?? null}});
 return {url:getAppUrl()+"/meet/"+token,expiresAt};
}
