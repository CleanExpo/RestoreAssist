import {expect,it,vi} from "vitest";
import {buildBioPrompt,draftTechnicianBio} from "../draft-bio";
const call=vi.hoisted(()=>vi.fn());
vi.mock("@/lib/services/ai/anthropic-gateway",()=>({callAnthropic:call}));
const facts={firstName:"Sam",yearsInTrade:4,certificationsText:"First aid",specialitiesText:"Mould"};
it("provides only typed facts and forbids invention",()=>{
 const prompt=buildBioPrompt({...facts});
 expect(JSON.parse(prompt.message)).toEqual(facts);
 expect(prompt.system).toMatch(/do not invent/i);
});
it("retries once then refuses unsafe drafts",async()=>{
 call.mockResolvedValue({ok:true,data:{content:[{type:"text",text:"Sam holds IICRC training."}]}});
 expect(await draftTechnicianBio({userId:"tech",apiKey:"test",facts})).toBeNull();
 expect(call).toHaveBeenCalledTimes(2);
 expect(call.mock.calls[0][0].userId).toBe("tech");
});
