import {readFileSync,readdirSync} from "node:fs";
import {join,relative,resolve} from "node:path";
import {beforeEach,expect,it,vi} from "vitest";
import {NextRequest} from "next/server";
import {GET,POST} from "@/app/api/meet-technician/photos/route";
import {loadMeetTechnicianPage} from "../resolve";

/** The real review route and the real public page over one small in-memory store, so a move or a replacement is played out, not assumed. */
type Row=Record<string,unknown>;
const state=vi.hoisted(()=>({caller:"",jobBusiness:"",orgs:{} as Record<string,{id:string;ownerId:string;name:string}>,people:{} as Record<string,Row>,photos:{} as Record<string,Row>}));
const {deleteFile}=vi.hoisted(()=>({deleteFile:vi.fn()}));
vi.mock("next-auth",()=>({getServerSession:async()=>({user:{id:state.caller}})}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
vi.mock("@/lib/cloudinary",()=>({deleteFile}));
vi.mock("@/lib/organization/tenant-organization",()=>({resolveJobOrganization:async()=>({id:state.jobBusiness})}));
vi.mock("@/lib/prisma",()=>{
 const person=(id:string):Row|null=>{
 const p=state.people[id];
 return p?{...p,organization:state.orgs[p.organizationId as string] ?? null,ownedOrganizations:Object.values(state.orgs).filter(o=>o.ownerId===id),technicianPublicProfile:state.photos[id] ?? null}:null;
 };
 // Follows SQL: a comparison with NULL is never true unless NULL is asked for.
 const test=(value:unknown,want:unknown):boolean=>{
 if(want===null || typeof want!=="object") return value===want;
 const w=want as Row;
 if("not" in w) return w.not===null?value!==null:value!==null && value!==w.not;
 if("in" in w) return (w.in as unknown[]).includes(value);
 if("some" in w || "every" in w) return (!("some" in w) || (value as Row[]).some(v=>match(v,w.some as Row))) && (!("every" in w) || (value as Row[]).every(v=>match(v,w.every as Row)));
 return value!==null && match(value as Row,w);
 };
 const match=(row:Row,where:Row):boolean=>Object.entries(where).every(([k,v])=>v===undefined || (k==="OR"?(v as Row[]).some(w=>match(row,w)):test(row[k],v)));
 const rows=(where:Row)=>Object.values(state.photos).filter(p=>match({...p,user:person(p.userId as string)},where));
 const prisma={
 user:{findUnique:async({where}:{where:{id:string}})=>person(where.id)},
 organization:{findUnique:async({where}:{where:{id:string}})=>state.orgs[where.id]},
 meetTechnicianLink:{findUnique:async()=>({expiresAt:new Date(Date.now()+1e6),revokedAt:null,technicianUserId:"tech",inspection:{userId:"x",createdAt:new Date(),technicianId:null}})},
 technicianPublicProfile:{
 findUnique:async({where}:{where:Row})=>rows(where)[0] ?? null,
 findMany:async({where}:{where:Row})=>rows(where).map(p=>({...p,user:person(p.userId as string)})),
 updateMany:async({where,data}:{where:Row;data:Row})=>{const hit=rows(where);hit.forEach(p=>Object.assign(p,data));return {count:hit.length};}
 },
 mediaCleanupTask:{upsert:async()=>({}),update:async()=>({})},
 $transaction:(run:(tx:unknown)=>unknown)=>run(prisma)
 };
 return {prisma};
});

const photo=(name:string)=>"https://res.cloudinary.com/demo/image/upload/v1/technician-photos/"+name+".jpg";
const as=(caller:string)=>{state.caller=caller;};
async function waiting(){
 const response=await GET(new NextRequest("http://localhost/api/test"));
 return (await response.json()).data as {userId:string;photoPendingUrl:string;photoApprovedUrl:string|null}[];
}
const review=async(action:string,name:string,userId="tech")=>(await POST(new NextRequest("http://localhost/api/test",{method:"POST",body:JSON.stringify({userId,action,photoPendingUrl:photo(name)})}))).status;
async function shown(business:string){state.jobBusiness=business;return (await loadMeetTechnicianPage("token"))?.technician?.photoUrl ?? null;}
const move=(business:string|null)=>{state.people.tech.organizationId=business;};

beforeEach(()=>{
 vi.clearAllMocks();
 state.orgs={a:{id:"a",ownerId:"ownerA",name:"A"},b:{id:"b",ownerId:"ownerB",name:"B"}};
 const person=(id:string,role:string,organizationId:string|null)=>({id,role,organizationId,name:id});
 state.people={ownerA:person("ownerA","ADMIN","a"),ownerB:person("ownerB","ADMIN","b"),managerA:person("managerA","MANAGER","a"),managerB:person("managerB","MANAGER","b"),tech:person("tech","USER","a")};
 state.photos={tech:{userId:"tech",bioApproved:null,photoPendingUrl:photo("one"),photoApprovedUrl:null,photoApprovedAt:null,photoApprovedById:null,photoApprovedOrganizationId:null}};
});

it("shows a photo on the jobs of the business that approved it",async()=>{
 expect(await shown("a")).toBeNull();
 as("managerA");expect(await review("approve","one")).toBe(200);
 expect(await shown("a")).toBe(photo("one"));
 expect(await waiting()).toEqual([]);
});
it("hides the photo when the technician moves, until the new business approves it",async()=>{
 as("managerA");await review("approve","one");
 move("b");
 expect(await shown("b")).toBeNull();
 as("managerB");
 expect(await waiting()).toEqual([expect.objectContaining({userId:"tech",photoPendingUrl:photo("one"),photoApprovedUrl:null})]);
 expect(await review("approve","one")).toBe(200);
 expect(await shown("b")).toBe(photo("one"));
 expect(deleteFile).not.toHaveBeenCalled();
});
it("a photo the new business rejects is deleted and never shown",async()=>{
 as("managerA");await review("approve","one");
 move("b");as("managerB");
 expect(await review("reject","one")).toBe(200);
 expect(await shown("b")).toBeNull();
 expect(deleteFile.mock.calls).toEqual([["technician-photos/one","image"]]);
 move("a");expect(await shown("a")).toBeNull();
});
it("moving back does not show a photo replaced since",async()=>{
 as("managerA");await review("approve","one");
 move("b");state.photos.tech.photoPendingUrl=photo("two");
 as("managerB");await review("approve","two");
 expect(await shown("b")).toBe(photo("two"));
 move("a");
 expect(await shown("a")).toBeNull();
 as("managerA");expect((await waiting()).map(p=>p.photoPendingUrl)).toEqual([photo("two")]);
});
it("moving back shows the very photo that business approved, if nothing changed",async()=>{
 as("managerA");await review("approve","one");
 move("b");move("a");
 expect(await shown("a")).toBe(photo("one"));
});
it("an approval with no recorded business is not an approval",async()=>{
 Object.assign(state.photos.tech,{photoPendingUrl:null,photoApprovedUrl:photo("old"),photoApprovedOrganizationId:null});
 expect(await shown("a")).toBeNull();
 as("managerA");expect((await waiting()).map(p=>p.photoPendingUrl)).toEqual([photo("old")]);
});
it("a photo waits for the technician's own business only",async()=>{
 as("managerB");
 expect(await waiting()).toEqual([]);
 expect(await review("approve","one")).toBe(404);
 move(null);expect(await review("approve","one")).toBe(404);
});
it("an approval for one business does not count for the same owner's other business",async()=>{
 state.orgs.b.ownerId="ownerA";
 as("ownerA");await review("approve","one");
 move("b");
 expect(await shown("b")).toBeNull();
 expect((await waiting()).map(p=>p.photoPendingUrl)).toEqual([photo("one")]);
 as("managerA");expect(await review("approve","one")).toBe(404);
});
it("an owner can check their own photo",async()=>{
 state.people.ownerA.organizationId=null;
 state.photos={ownerA:{...state.photos.tech,userId:"ownerA"}};
 as("ownerA");
 expect((await waiting()).map(p=>p.userId)).toEqual(["ownerA"]);
 expect(await review("approve","one","ownerA")).toBe(200);
 expect(state.photos.ownerA.photoApprovedOrganizationId).toBe("a");
});
it("a list entry can always be acted on, even for an admin who works in another business",async()=>{
 state.people.tech.role="ADMIN";
 as("managerA");
 expect(await waiting()).toHaveLength(1);
 expect(await review("approve","one")).toBe(200);
});
it("the approved photo column is only named by the rule itself and the routes that write it",()=>{
 const root=resolve(__dirname,"../../..");
 const files=["app","lib","components"].flatMap(dir=>readdirSync(join(root,dir),{recursive:true,encoding:"utf8"}).map(file=>join(root,dir,file)));
 const naming=files.filter(file=>/\.tsx?$/.test(file) && !/__tests__|\.test\./.test(file) && readFileSync(file,"utf8").includes("photoApprovedUrl"));
 expect(naming.map(file=>relative(root,file).replaceAll("\\","/")).sort()).toEqual([
 "app/api/account/delete/route.ts",
 "app/api/meet-technician/photos/route.ts",
 "app/api/meet-technician/profile/photo/route.ts",
 "lib/meet-technician/photo-approval.ts"
 ]);
});
