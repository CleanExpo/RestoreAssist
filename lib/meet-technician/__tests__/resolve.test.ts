import {beforeEach,it,expect,vi} from "vitest";
import {loadMeetTechnicianPage} from "../resolve";
const {link,user,owner,organization}=vi.hoisted(()=>({link:vi.fn(),user:vi.fn(),owner:vi.fn(),organization:vi.fn()}));
vi.mock("@/lib/prisma",()=>({prisma:{meetTechnicianLink:{findUnique:link},user:{findUnique:user},organization:{findUnique:organization}}}));
vi.mock("@/lib/organization/tenant-organization",()=>({resolveJobOrganization:owner}));
const now=new Date(100);
const org={id:"org",ownerId:"owner",name:"Trade",aboutCopy:"Local team",logoUrl:null,phone:null};
const row={expiresAt:new Date(200),inspection:{userId:"creator",createdAt:new Date(1),technicianId:"tech"}};
const profile={bioApproved:"Live",photoApprovedUrl:"approved.jpg",photoApprovedOrganizationId:"org",bioDraft:"DRAFT TEXT",photoPendingUrl:"pending.jpg"};
const sam={organizationId:"org",name:" Sam Taylor ",technicianPublicProfile:profile};
beforeEach(()=>{owner.mockResolvedValue({id:"org"});organization.mockResolvedValue(org);link.mockResolvedValue(row);user.mockResolvedValue(sam)});
const load=()=>loadMeetTechnicianPage("token",now);
it.each([null,{...row,expiresAt:now},{...row,revokedAt:now}])("hides unknown, expired or revoked links %#",async value=>{
 link.mockResolvedValue(value);expect(await load()).toBeNull();
});
it("only sends the first name and approved fields",async()=>{
 const result=await load();
 expect(result?.technician).toEqual({firstName:"Sam",photoUrl:"approved.jpg",bio:"Live"});
 expect(JSON.stringify(result)).not.toMatch(/Taylor|DRAFT TEXT|pending.jpg/);
});
it("shows only the business for a different tenant",async()=>{
 user.mockResolvedValue({...sam,organizationId:"elsewhere"});
 expect(await load()).toMatchObject({business:{name:"Trade"},technician:null});
});
it("allows an owner override with no name",async()=>{
 link.mockResolvedValue({...row,technicianUserId:"owner"});
 user.mockResolvedValue({...sam,name:" ",organizationId:null});
 expect((await load())?.technician?.firstName).toBeNull();
});
it("hides both unsafe bios",async()=>{
 user.mockResolvedValue({...sam,technicianPublicProfile:{bioApproved:"ANSI"}});
 organization.mockResolvedValue({...org,aboutCopy:"S 520"});
 expect(await load()).toMatchObject({business:{bio:null},technician:{bio:null}});
});
it("asks which business owned the job when it was made, not where its creator works now",async()=>{
 await load();
 expect(owner).toHaveBeenCalledWith("creator",new Date(1));
 expect(organization.mock.calls.at(-1)?.[0].where).toEqual({id:"org"});
});
it("shows nothing when the job's business is not proven",async()=>{
 owner.mockResolvedValue(null);expect(await load()).toBeNull();
});
