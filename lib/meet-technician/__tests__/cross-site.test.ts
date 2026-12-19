import {beforeEach,expect,it,vi} from "vitest";
import {NextRequest} from "next/server";
import * as profile from "@/app/api/meet-technician/profile/route";
import * as photo from "@/app/api/meet-technician/profile/photo/route";
import * as photos from "@/app/api/meet-technician/photos/route";
import * as link from "@/app/api/inspections/[id]/meet-technician-link/route";

/** A page on another site must not be able to act as the signed-in person. */
const {session,database}=vi.hoisted(()=>({session:vi.fn(),database:vi.fn()}));
vi.mock("next-auth",()=>({getServerSession:session}));
vi.mock("@/lib/auth",()=>({authOptions:{}}));
vi.mock("@/lib/prisma",()=>({prisma:new Proxy({},{get:()=>{database();throw new Error("reached the database");}})}));
beforeEach(()=>{vi.clearAllMocks();vi.spyOn(console,"warn").mockImplementation(()=>{});session.mockResolvedValue(null);});

const params={params:Promise.resolve({id:"job"})};
const writes:[string,(request:NextRequest)=>Promise<Response>][]=[
 ["PUT profile",request=>profile.PUT(request)],
 ["POST profile",request=>profile.POST(request)],
 ["POST photo",request=>photo.POST(request)],
 ["DELETE photo",request=>photo.DELETE(request)],
 ["POST photos",request=>photos.POST(request)],
 ["POST link",request=>link.POST(request,params)],
 ["DELETE link",request=>link.DELETE(request,params)]
];
const from=(name:string,origin:string)=>new NextRequest("http://localhost/api/test",{method:name.split(" ")[0],headers:{origin,host:"localhost"}});
it.each(writes)("%s refuses another site",async(name,run)=>{
 expect((await run(from(name,"https://elsewhere.example"))).status).toBe(403);
 expect(session).not.toHaveBeenCalled();expect(database).not.toHaveBeenCalled();
});
it.each(writes)("%s lets our own site through to the sign-in check",async(name,run)=>{
 expect((await run(from(name,"http://localhost"))).status).toBe(401);
});
