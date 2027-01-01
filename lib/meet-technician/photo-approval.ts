import type {Prisma} from "@prisma/client";

/**
 * The one place that decides whether a technician's photo is approved. An approval belongs to the
 * business that gave it and to that exact photo, so nothing has to be cleared when someone changes
 * business: the approval simply does not count there. With no recorded business it counts nowhere.
 */
export const photoSelect={photoPendingUrl:true,photoApprovedUrl:true,photoApprovedOrganizationId:true} as const satisfies Prisma.TechnicianPublicProfileSelect;
export type ProfilePhotos={photoPendingUrl:string|null;photoApprovedUrl:string|null;photoApprovedOrganizationId:string|null};

export const businessSelect={organizationId:true,ownedOrganizations:{select:{id:true},take:2}} as const satisfies Prisma.UserSelect;
type Member={organizationId:string|null;ownedOrganizations:{id:string}[]};

/** Where someone works. An owner who is not listed as a member works in the only business they own; with several, none is guessed. */
export function businessOf(user:Member):string|null{
 return user.organizationId ?? (user.ownedOrganizations.length===1?user.ownedOrganizations[0].id:null);
}

/** The same rule as businessOf, for a query. */
export function worksIn(businessId:string){
 return {OR:[{organizationId:businessId},{organizationId:null,ownedOrganizations:{some:{id:businessId},every:{id:businessId}}}]} satisfies Prisma.UserWhereInput;
}

/** The photo this business may show, or null. */
export function approvedPhoto(photos:ProfilePhotos,businessId:string|null):string|null{
 return businessId && photos.photoApprovedOrganizationId===businessId?photos.photoApprovedUrl:null;
}

/** The photo this business still has to check: a new one first, otherwise one that only another business approved. */
export function awaitingPhoto(photos:ProfilePhotos,businessId:string|null):string|null{
 return photos.photoPendingUrl ?? (approvedPhoto(photos,businessId)?null:photos.photoApprovedUrl);
}

/** Both at once, to show a business's staff: what is live for them and what still waits. */
export function photosFor(photos:ProfilePhotos,businessId:string|null){
 return {photoPendingUrl:awaitingPhoto(photos,businessId),photoApprovedUrl:approvedPhoto(photos,businessId)};
}

/** The same rule as awaitingPhoto, for a query over the businesses a reviewer may check. */
export function awaitingIn(businessIds:string[]){
 return {OR:businessIds.map(id=>({user:worksIn(id),OR:[
 {photoPendingUrl:{not:null}},
 {photoApprovedUrl:{not:null},photoApprovedOrganizationId:null},
 {photoApprovedUrl:{not:null},photoApprovedOrganizationId:{not:id}}
 ]}))} satisfies Prisma.TechnicianPublicProfileWhereInput;
}
