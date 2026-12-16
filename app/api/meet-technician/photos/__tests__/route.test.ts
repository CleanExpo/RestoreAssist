import {beforeEach,it,expect,vi} from "vitest";
import {NextRequest} from "next/server";
vi.mock("next-auth",()=>({getServerSession:async()=>({user:{id:"caller"}})}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
const req=(body:unknown)=>new NextRequest("http://localhost/api/test",{method:"POST",body:JSON.stringify(body)});
import {POST} from "../route";
const {role,owner,updateMany}=vi.hoisted(()=>({role:vi.fn(),owner:vi.fn(),updateMany:vi.fn()}));
vi.mock("@/lib/organization-credits",()=>({getOrganizationOwner:owner}));
vi.mock("@/lib/prisma",()=>({prisma:{user:{findUnique:role},technicianPublicProfile:{findUnique:async()=>({photoPendingUrl:"new.jpg"}),updateMany}}}));
beforeEach(()=>{vi.clearAllMocks();role.mockResolvedValue({role:"MANAGER"});owner.mockResolvedValue("owner");updateMany.mockResolvedValue({count:1})});
const approve=()=>POST(req({userId:"tech",action:"approve"}));
it("blocks a user",async()=>{role.mockResolvedValue({role:"USER"});expect((await approve()).status).toBe(403)});
it("hides another team's photo",async()=>{owner.mockResolvedValueOnce("other");expect((await approve()).status).toBe(404);expect(updateMany).not.toHaveBeenCalled()});
it("moves the reviewed photo to approved",async()=>{
 expect((await approve()).status).toBe(200);
 expect(updateMany.mock.calls[0][0]).toMatchObject({where:{userId:"tech",photoPendingUrl:"new.jpg"},data:{photoPendingUrl:null,photoApprovedUrl:"new.jpg",photoApprovedById:"caller",photoApprovedAt:expect.any(Date)}});
});
it("rejects a stale review",async()=>{
 expect((await POST(req({userId:"tech",action:"approve",photoPendingUrl:"old.jpg"}))).status).toBe(409);
 expect(updateMany).not.toHaveBeenCalled();
});
