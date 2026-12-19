import {beforeEach,it,expect,vi} from "vitest";
import {NextRequest,NextResponse} from "next/server";
import {POST,DELETE} from "../route";
const {session,limit,uploadImage,deleteFile,profile,task}=vi.hoisted(()=>({session:vi.fn(),limit:vi.fn(),uploadImage:vi.fn(),deleteFile:vi.fn(),
 profile:{upsert:vi.fn(),updateMany:vi.fn(),findUnique:vi.fn()},task:{upsert:vi.fn(),update:vi.fn()}}));
const photo=(name:string)=>"https://res.cloudinary.com/demo/image/upload/v1/technician-photos/"+name+".jpg";
vi.mock("next-auth",()=>({getServerSession:session}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
vi.mock("@/lib/rate-limiter",()=>({applyRateLimit:limit}));
vi.mock("@/lib/cloudinary",()=>({uploadImage,deleteFile}));
vi.mock("@/lib/prisma",()=>{
 const prisma={technicianPublicProfile:profile,mediaCleanupTask:task,$transaction:(run:(tx:unknown)=>unknown)=>run(prisma)};
 return {prisma};
});
function upload(){
 const form=new FormData();
 form.set("file",new File([new Uint8Array([0xff,0xd8,0xff,0xe0])],"me.jpg",{type:"image/jpeg"}));
 return POST(new NextRequest("http://localhost/api/test",{method:"POST",body:form}));
}
beforeEach(()=>{
 vi.clearAllMocks();task.upsert.mockResolvedValue({});task.update.mockResolvedValue({});session.mockResolvedValue({user:{id:"tech"}});limit.mockResolvedValue(null);
 uploadImage.mockResolvedValue({secure_url:photo("new"),public_id:"technician-photos/new"});
 profile.upsert.mockResolvedValue({photoPendingUrl:photo("old")});profile.updateMany.mockResolvedValue({count:1});
 profile.findUnique.mockResolvedValue({photoPendingUrl:photo("old"),photoApprovedUrl:photo("live")});
});
it("needs a signed-in user",async()=>{
 session.mockResolvedValue(null);
 expect((await upload()).status).toBe(401);expect(uploadImage).not.toHaveBeenCalled();
});
it("stops repeated uploads before storing anything",async()=>{
 limit.mockResolvedValue(NextResponse.json({},{status:429}));
 expect((await upload()).status).toBe(429);
 expect(limit.mock.calls[0][1]).toMatchObject({key:"tech"});
 expect(uploadImage).not.toHaveBeenCalled();
});
it("deletes the waiting photo that a new upload replaces",async()=>{
 expect((await upload()).status).toBe(200);
 expect(profile.updateMany).toHaveBeenCalledWith({where:{userId:"tech",photoPendingUrl:photo("old")},data:{photoPendingUrl:photo("new")}});
 expect(deleteFile.mock.calls).toEqual([["technician-photos/old","image"]]);
});
it("deletes the new file when another upload won",async()=>{
 profile.updateMany.mockResolvedValue({count:0});
 expect((await upload()).status).toBe(409);
 expect(deleteFile.mock.calls).toEqual([["technician-photos/new","image"]]);
});
it("deletes the new file when the profile cannot be saved",async()=>{
 vi.spyOn(console,"error").mockImplementation(()=>{});
 profile.upsert.mockRejectedValue(new Error("db down"));task.upsert.mockRejectedValue(new Error("db down"));
 expect((await upload()).status).toBe(500);
 expect(deleteFile.mock.calls).toEqual([["technician-photos/new","image"]]);
});
it("withdrawing deletes both the waiting and the live photo",async()=>{
 expect((await DELETE(new NextRequest("http://localhost/api/test",{method:"DELETE"}))).status).toBe(200);
 expect(deleteFile.mock.calls.map(c=>c[0]).sort()).toEqual(["technician-photos/live","technician-photos/old"]);
 expect(profile.updateMany.mock.calls[0][0].data).toMatchObject({photoApprovedUrl:null,photoApprovedOrganizationId:null});
});
it("refuses a stored file whose address could not be used to delete it later",async()=>{
 vi.spyOn(console,"error").mockImplementation(()=>{});
 uploadImage.mockResolvedValue({secure_url:"https://cdn.example.com/elsewhere.jpg",public_id:"technician-photos/new"});
 expect((await upload()).status).toBe(500);
 expect(profile.updateMany).not.toHaveBeenCalled();
 expect(deleteFile.mock.calls).toEqual([["technician-photos/new","image"]]);
});
