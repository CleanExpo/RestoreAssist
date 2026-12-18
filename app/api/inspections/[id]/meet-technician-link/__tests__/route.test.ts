import {it,expect,vi,beforeEach} from "vitest";
import {NextRequest} from "next/server";
import {getAppUrl} from "@/lib/app-url";
import {POST,DELETE} from "../route";
const {owner,check,create,updateMany}=vi.hoisted(()=>({owner:vi.fn(),check:vi.fn(),create:vi.fn(),updateMany:vi.fn()}));
vi.mock("next-auth",()=>({getServerSession:async()=>({user:{id:"caller"}})}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
vi.mock("@/lib/auth/assert-tenancy",()=>({assertInspectionTenancy:check,resolveInspectionWrite:check}));
vi.mock("@/lib/organization/tenant-organization",()=>({resolveJobOrganization:owner}));
vi.mock("@/lib/prisma",()=>({prisma:{
 inspection:{findUnique:async()=>({id:"job",userId:"creator",createdAt:new Date(1)})},
 jobAppointment:{aggregate:async()=>({_max:{startsAt:null}})},
 siteVisit:{aggregate:async()=>({_max:{arrivedAt:null}})},
 meetTechnicianLink:{create,updateMany}
}}));
const request=new NextRequest("http://localhost/api/test",{method:"POST"});
const params={params:Promise.resolve({id:"job"})};
beforeEach(()=>{vi.clearAllMocks();owner.mockResolvedValue({id:"org"});check.mockResolvedValue({ok:true,data:{}})});
it("does not mint a link for another business",async()=>{
 check.mockResolvedValue({ok:false,status:404});
 expect((await POST(request,params)).status).toBe(404);
 expect(create).not.toHaveBeenCalled();
});
it("returns the app URL once and stores its token hash",async()=>{
 const response=await POST(request,params);
 expect(response.status).toBe(201);
 const {data}=await response.json();
 const prefix=getAppUrl()+"/meet/";
 expect(data.url.startsWith(prefix)).toBe(true);
 const saved=create.mock.calls[0][0].data;
 expect(saved).toMatchObject({inspectionId:"job",createdByUserId:"caller",technicianUserId:null,tokenHash:expect.stringMatching(/^[a-f0-9]{64}$/)});
 expect(JSON.stringify(saved)).not.toContain(data.url.slice(prefix.length));
});
it("turns off all active links for this job",async()=>{
 updateMany.mockResolvedValue({count:2});
 expect((await DELETE(request,params)).status).toBe(200);
 expect(updateMany).toHaveBeenCalledWith({where:{inspectionId:"job",revokedAt:null},data:{revokedAt:expect.any(Date)}});
});
it("refuses a link that could only open the expired page",async()=>{
 owner.mockResolvedValue(null);
 expect((await POST(request,params)).status).toBe(409);
 expect(create).not.toHaveBeenCalled();
});
