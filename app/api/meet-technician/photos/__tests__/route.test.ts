import {beforeEach,it,expect,vi} from "vitest";
import {NextRequest} from "next/server";
vi.mock("next-auth",()=>({getServerSession:async()=>({user:{id:"caller"}})}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
const req=(body:unknown)=>new NextRequest("http://localhost/api/test",{method:"POST",body:JSON.stringify(body)});
import {GET,POST} from "../route";
const {person,updateMany,findMany,deleteFile,upsert,taskUpdate}=vi.hoisted(()=>({person:vi.fn(),updateMany:vi.fn(),findMany:vi.fn(),deleteFile:vi.fn(),upsert:vi.fn(),taskUpdate:vi.fn()}));
const photo=(name:string)=>"https://res.cloudinary.com/demo/image/upload/v1/technician-photos/"+name+".jpg";
vi.mock("@/lib/cloudinary",()=>({deleteFile}));
vi.mock("@/lib/prisma",()=>{
 const prisma={user:{findUnique:({where}:{where:{id:string}})=>person(where.id)},technicianPublicProfile:{updateMany,findMany},mediaCleanupTask:{upsert,update:taskUpdate},
 $transaction:(run:(tx:unknown)=>unknown)=>run(prisma)};
 return {prisma};
});
const photos={photoPendingUrl:photo("new"),photoApprovedUrl:photo("live"),photoApprovedOrganizationId:"org"};
function people(role="MANAGER",technicianBusiness="org"){
 person.mockImplementation(async(id:string)=>id==="caller"?{role,organizationId:"org",ownedOrganizations:[]}:{organizationId:technicianBusiness,ownedOrganizations:[],technicianPublicProfile:photos});
}
beforeEach(()=>{
 vi.clearAllMocks();upsert.mockResolvedValue({});taskUpdate.mockResolvedValue({});updateMany.mockResolvedValue({count:1});findMany.mockResolvedValue([]);
 people();
});
const review=(action:string,photoPendingUrl:string|undefined=photo("new"))=>POST(req({userId:"tech",action,photoPendingUrl}));
it("blocks a user",async()=>{people("USER");expect((await review("approve")).status).toBe(403)});
it("hides another team's photo",async()=>{people("MANAGER","elsewhere");expect((await review("approve")).status).toBe(404);expect(updateMany).not.toHaveBeenCalled()});
it("moves the reviewed photo to approved",async()=>{
 expect((await review("approve")).status).toBe(200);
 expect(updateMany.mock.calls[0][0]).toMatchObject({where:{userId:"tech",photoPendingUrl:photo("new"),photoApprovedUrl:photo("live")},data:{photoPendingUrl:null,photoApprovedUrl:photo("new"),photoApprovedById:"caller",photoApprovedOrganizationId:"org",photoApprovedAt:expect.any(Date)}});
});
it("rejects a stale review",async()=>{
 expect((await review("approve",photo("old"))).status).toBe(409);
 expect(updateMany).not.toHaveBeenCalled();
});
it.each(["approve","reject"])("refuses to %s without naming the photo the reviewer saw",async action=>{
 expect((await POST(req({userId:"tech",action}))).status).toBe(400);
 expect(updateMany).not.toHaveBeenCalled();
});
it("deletes a rejected photo from storage and leaves the live one",async()=>{
 expect((await review("reject")).status).toBe(200);
 expect(deleteFile.mock.calls).toEqual([["technician-photos/new","image"]]);
});
it("deletes the old live photo when a new one replaces it",async()=>{
 await review("approve");
 expect(deleteFile.mock.calls).toEqual([["technician-photos/live","image"]]);
});
it("keeps the delete on the clean-up list when storage fails",async()=>{
 deleteFile.mockRejectedValueOnce(new Error("down"));
 expect((await review("reject")).status).toBe(200);
 expect(upsert.mock.calls[0][0]).toMatchObject({where:{publicId:"technician-photos/new"},create:{status:"PENDING"}});
 expect(taskUpdate).toHaveBeenCalledTimes(1);
 expect(taskUpdate.mock.calls[0][0].data).not.toHaveProperty("status");
});
it("deletes nothing when the review lost a race",async()=>{
 updateMany.mockResolvedValue({count:0});
 expect((await review("reject")).status).toBe(409);
 expect(upsert).not.toHaveBeenCalled();expect(deleteFile).not.toHaveBeenCalled();
});
it("says when more photos are waiting than the list shows",async()=>{
 const list=async(waiting:number)=>{
 findMany.mockImplementation(async({take}:{take:number})=>Array.from({length:Math.min(waiting,take)},(_,i)=>({userId:"t"+i,...photos,user:{name:"Sam",organizationId:"org",ownedOrganizations:[]}})));
 return (await GET(new NextRequest("http://localhost/api/test"))).json();
 };
 const full=await list(101);
 expect(full.data).toHaveLength(100);expect(full.more).toBe(true);
 const exact=await list(100);
 expect(exact.data).toHaveLength(100);expect(exact.more).toBe(false);
});
