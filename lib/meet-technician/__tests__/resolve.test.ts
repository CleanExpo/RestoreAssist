import {beforeEach,it,expect,vi} from "vitest";
import {loadMeetTechnicianPage} from "../resolve";
const {link,user}=vi.hoisted(()=>({link:vi.fn(),user:vi.fn()}));
vi.mock("@/lib/prisma",()=>({prisma:{meetTechnicianLink:{findUnique:link},user:{findUnique:user}}}));
const now=new Date(100);
const org={id:"org",ownerId:"owner",name:"Trade",aboutCopy:"Local team",logoUrl:null,phone:null};
const row={expiresAt:new Date(200),inspection:{technicianId:"tech",user:{organization:org}}};
const profile={bioApproved:"Live",photoApprovedUrl:"approved.jpg",bioDraft:"DRAFT TEXT",photoPendingUrl:"pending.jpg"};
const sam={organizationId:"org",name:" Sam Taylor ",technicianPublicProfile:profile};
beforeEach(()=>{link.mockResolvedValue(row);user.mockResolvedValue(sam)});
const load=()=>loadMeetTechnicianPage("token",now);
it.each([null,{...row,expiresAt:now},{...row,revokedAt:now},{...row,inspection:{user:{organization:null}}}])("hides unknown, expired, revoked or unowned links %#",async value=>{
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
 link.mockResolvedValue({...row,inspection:{...row.inspection,user:{organization:{...org,aboutCopy:"S 520"}}}});
 expect(await load()).toMatchObject({business:{bio:null},technician:{bio:null}});
});
