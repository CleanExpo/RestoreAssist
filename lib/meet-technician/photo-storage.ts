import type {Prisma} from "@prisma/client";
import {prisma} from "@/lib/prisma";
import {deleteFile} from "@/lib/cloudinary";
import {reportError} from "@/lib/observability";

export const PHOTO_FOLDER="technician-photos";

/** Only ever names a file in our own folder, so a stored URL can never delete anything else. */
export function photoPublicId(url:string):string|null{
 return url.match(/\/image\/upload\/(?:v\d+\/)?(technician-photos\/[\w-]+)\.\w+$/)?.[1] ?? null;
}

function queueFile(tx:Prisma.TransactionClient,publicId:string,reason:string){
 return tx.mediaCleanupTask.upsert({where:{publicId},create:{publicId,reason,status:"PENDING"},update:{reason,status:"PENDING"}});
}

/**
 * A photo that is no longer waiting or live must also stop being fetchable at its URL.
 * Call this inside the transaction that drops the photo, then deletePhotos after it commits:
 * if storage is down, the clean-up task stays on the list instead of the photo being forgotten.
 */
export async function queuePhotoDeletion(tx:Prisma.TransactionClient,urls:(string|null|undefined)[],reason:string):Promise<string[]>{
 const ids:string[]=[];
 for(const url of new Set(urls)){
 if(!url) continue;
 const publicId=photoPublicId(url);
 if(!publicId){reportError(new Error("Technician photo URL not recognised, so it was not deleted"),{stage:"meet-technician:"+reason});continue;}
 await queueFile(tx,publicId,reason);
 ids.push(publicId);
 }
 return ids;
}

/**
 * For a file that was uploaded but never saved to a profile. Storage goes first, because the
 * usual reason for being here is that the database is not answering. Never throws.
 */
export async function discardUnsavedPhoto(publicId:string):Promise<void>{
 try{await deleteFile(publicId,"image");}
 catch(error){
 reportError(error,{stage:"meet-technician:photo-delete"});
 try{await queueFile(prisma,publicId,"photo_not_saved");}
 catch(queueError){reportError(queueError,{stage:"meet-technician:photo-delete-queue"});}
 }
}

/** Never throws: the caller's change is already saved. */
export async function deletePhotos(publicIds:string[]):Promise<void>{
 for(const publicId of publicIds){
 try{
 await deleteFile(publicId,"image");
 await prisma.mediaCleanupTask.update({where:{publicId},data:{status:"COMPLETE",attemptCount:{increment:1},lastError:null}});
 }catch(error){
 reportError(error,{stage:"meet-technician:photo-delete"});
 await prisma.mediaCleanupTask.update({where:{publicId},data:{attemptCount:{increment:1},lastError:error instanceof Error?error.message.slice(0,500):"unknown"}}).catch(()=>{});
 }
 }
}
