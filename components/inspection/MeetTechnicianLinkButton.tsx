"use client";

import {useState} from "react";
import toast from "react-hot-toast";
import {clientPortalPrimaryButton} from "@/lib/portal/client-portal-theme";

export function MeetTechnicianLinkButton({inspectionId}:{inspectionId:string}){
 const [link,setLink]=useState<{url:string;expiresAt:string}|null>(null);
 const [busy,setBusy]=useState(false);
 async function change(method:"POST"|"DELETE"){
 setBusy(true);
 try{
 const res=await fetch("/api/inspections/"+encodeURIComponent(inspectionId)+"/meet-technician-link",{method});
 if(!res.ok) throw new Error();
 const {data}=await res.json();
 setLink(method==="POST"?data:null);
 if(method==="DELETE")toast.success("Links turned off for this job.");
 }catch{toast.error("Could not update links. Please try again.")}
 finally{setBusy(false)}
 }
 async function copy(){
 if(!link)return;
 try{await navigator.clipboard.writeText(link.url);toast.success("Link copied.")}
 catch{toast.error("Select the link and copy it.")}
 }
 return <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-sm sm:p-6 dark:border-white/10 dark:bg-slate-900 dark:text-slate-100">
 <button type="button" disabled={busy} className={clientPortalPrimaryButton} onClick={()=>change("POST")}>Get &apos;Meet your technician&apos; link</button>
 {link && <div className="space-y-2">
 <div className="flex gap-2">
 <input className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-slate-50 p-2 text-sm text-slate-900 dark:border-white/10 dark:bg-slate-950 dark:text-slate-100" aria-label="Meet your technician link" readOnly value={link.url} onFocus={e=>e.target.select()}/>
 <button type="button" className={clientPortalPrimaryButton} onClick={copy}>Copy</button>
 </div>
 <p role="status" className="text-sm">Works until {new Date(link.expiresAt).toLocaleString("en-AU",{dateStyle:"long",timeStyle:"short",timeZone:"Australia/Sydney"})} (Sydney time)</p>
 </div>}
 <button type="button" className="block min-h-11 text-sm underline" disabled={busy} onClick={()=>change("DELETE")}>Turn off links for this job</button>
 </section>
}
