import {expect,it,vi} from "vitest";
vi.mock("@/lib/prisma",()=>({prisma:{}}));
vi.mock("@/lib/cloudinary",()=>({}));
import {photoPublicId} from "../photo-storage";
it("names the stored file",()=>{
 expect(photoPublicId("https://res.cloudinary.com/demo/image/upload/v17/technician-photos/a_b-1.jpg")).toBe("technician-photos/a_b-1");
});
it.each(["https://res.cloudinary.com/demo/image/upload/v17/business-logos/logo.png",
 "https://res.cloudinary.com/demo/image/upload/v17/technician-photos/../business-logos/logo.png","not a url"])("never names a file outside the photo folder: %s",url=>{
 expect(photoPublicId(url)).toBeNull();
});
