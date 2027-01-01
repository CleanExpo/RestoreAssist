import {expect,it} from "vitest";
import {containsBannedStandardNames as banned} from "../banned-names";
it.each(["iicrc","ANSI","S500","s 520","S599"])("blocks %s",name=>expect(banned("Has "+name+".")).toBe(true));
it("allows plain text",()=>expect(banned("Trained in mould removal")).toBe(false));
