import {expect,it} from "vitest";
import {computeMeetLinkExpiry,DAY,HOUR} from "../link-expiry";
const now=new Date("2026-12-10T00:00Z");
it.each([[2,5*DAY],[null,7*DAY],[-10,HOUR],[40,30*DAY]] as const)("sets expiry for visit offset %s",(days,expected)=>{
 const latestVisitAt=days===null?null:new Date(+now+days*DAY);
 expect(+computeMeetLinkExpiry({now,latestVisitAt})).toBe(+now+expected);
});
