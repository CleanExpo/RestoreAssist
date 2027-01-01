import {beforeEach,it,expect,vi} from "vitest";
import {NextRequest,NextResponse} from "next/server";
vi.mock("next-auth",()=>({getServerSession:async()=>({user:{id:"caller"}})}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
const req=(body:unknown)=>new NextRequest("http://localhost/api/test",{method:"POST",body:JSON.stringify(body)});
import {GET,POST,PUT} from "../route";
const profile=vi.hoisted(()=>({findUnique:vi.fn(),updateMany:vi.fn(),upsert:vi.fn()}));
vi.mock("@/lib/prisma",()=>({prisma:{technicianPublicProfile:profile,user:{findUnique:async()=>({name:"Sam Taylor"})}}}));
const {subscription,key,draft}=vi.hoisted(()=>({subscription:vi.fn(),key:vi.fn(),draft:vi.fn()}));
vi.mock("@/lib/billing/subscription-gate",()=>({requireActiveSubscription:subscription}));
vi.mock("@/lib/ai/resolve-workspace-ai-key",()=>({resolveWorkspaceAiKey:key,NoWorkspaceKeyError:class extends Error{}}));
vi.mock("@/lib/rate-limiter",()=>({applyRateLimit:async()=>null}));
vi.mock("@/lib/meet-technician/draft-bio",()=>({draftTechnicianBio:draft}));
const business={user:{organizationId:"org",ownedOrganizations:[]}};
beforeEach(()=>{vi.clearAllMocks();profile.updateMany.mockResolvedValue({count:1});profile.upsert.mockResolvedValue(business);subscription.mockResolvedValue(null);key.mockResolvedValue({apiKey:"test",source:"byok"});draft.mockResolvedValue("Sam fixes wet floors.")});
function approve(bioDraft:string){
 profile.findUnique.mockResolvedValue({...business,bioDraft});
 return POST(req({action:"approveBio"}));
}
it("blocks banned names",async()=>{expect((await approve("Has IICRC training")).status).toBe(400);expect(profile.updateMany).not.toHaveBeenCalled()});
it("publishes only my current draft",async()=>{
 expect((await approve("Live")).status).toBe(200);
 expect(profile.updateMany).toHaveBeenCalledWith({where:{userId:"caller",bioDraft:"Live"},data:{bioApproved:"Live",bioApprovedAt:expect.any(Date)}});
});
it("saves a draft without changing the live bio",async()=>{
 expect((await PUT(req({bioDraft:"New"}))).status).toBe(200);
 expect(profile.upsert.mock.calls[0][0].update).toEqual({bioDraft:"New"});
});
it("refuses direct writes to published fields",async()=>{
 expect((await PUT(req({bioApproved:"New"}))).status).toBe(400);
 expect(profile.upsert).not.toHaveBeenCalled();
});
const askForDraft=()=>{profile.findUnique.mockResolvedValue({...business,yearsInTrade:4,updatedAt:new Date(1)});return POST(req({action:"draft"}))};
it("drafts for a paying business, naming the caller",async()=>{
 expect((await askForDraft()).status).toBe(200);
 expect(draft).toHaveBeenCalledWith(expect.objectContaining({userId:"caller",apiKey:"test"}));
});
it("does not call AI without a current subscription",async()=>{
 subscription.mockResolvedValue(NextResponse.json({},{status:402}));
 expect((await askForDraft()).status).toBe(402);
 expect(key).not.toHaveBeenCalled();expect(draft).not.toHaveBeenCalled();
});
it("does not call AI on a key that is not the business's own",async()=>{
 key.mockResolvedValue({apiKey:"platform"});
 expect((await askForDraft()).status).toBe(402);
 expect(draft).not.toHaveBeenCalled();
});
it("tells me a photo only my last business approved is waiting, not live",async()=>{
 const photos={photoPendingUrl:null,photoApprovedUrl:"one.jpg",photoApprovedAt:"2026-12-01"};
 const get=async()=>(await (await GET(new NextRequest("http://localhost/api/test"))).json()).data;
 profile.findUnique.mockResolvedValue({...business,...photos,photoApprovedOrganizationId:"org"});
 expect(await get()).toMatchObject(photos);
 profile.findUnique.mockResolvedValue({...business,...photos,photoApprovedOrganizationId:"last"});
 expect(await get()).toMatchObject({photoPendingUrl:"one.jpg",photoApprovedUrl:null,photoApprovedAt:null});
 expect(await get()).not.toHaveProperty("user");
});
it("says the draft changed when publishing it or saving an AI draft lost a race",async()=>{
 profile.updateMany.mockResolvedValue({count:0});
 expect((await approve("Live")).status).toBe(409);
 expect((await askForDraft()).status).toBe(409);
 expect(profile.updateMany.mock.calls[1][0]).toEqual({where:{userId:"caller",updatedAt:new Date(1)},data:{bioDraft:"Sam fixes wet floors."}});
});
