import type {Metadata} from "next";
import {loadMeetTechnicianPage} from "@/lib/meet-technician/resolve";
import {initialsFor} from "@/lib/portal/technician-identity";

export const dynamic="force-dynamic";
export const metadata:Metadata={
 title:{absolute:"Meet your technician"},
 robots:{index:false,follow:false},referrer:"no-referrer"
};

export default async function MeetPage({params}:{params:Promise<{token:string}>}){
 const data=await loadMeetTechnicianPage((await params).token);
 const shell="min-h-screen bg-slate-50 px-4 py-8 text-slate-950 [color-scheme:light]";
 if(!data) return <main className={shell}>
 <div className="mx-auto max-w-md space-y-3 rounded-2xl bg-white p-6 shadow-sm">
 <h1 className="text-2xl font-semibold">This link has expired</h1>
 <p>Please contact the business that sent it.</p>
 </div></main>;

 const {business,technician,expiresAt}=data;
 const {name,phone}=business;
 return <main className={shell}>
 <article className="mx-auto max-w-md space-y-6 break-words rounded-2xl bg-white p-5 leading-relaxed shadow-sm sm:p-8">
 <header className="flex items-center gap-3 border-b border-slate-200 pb-4 font-semibold">
 {business.logoUrl && <img data-pv-allow="logo" src={business.logoUrl} alt="" className="max-h-14 max-w-28 object-contain"/>}
 <span className="min-w-0">{name}</span>
 </header>
 <h1 className="text-3xl font-semibold tracking-tight">Meet your technician</h1>
 {technician?<section className="space-y-3">
 {technician.photoUrl?<img src={technician.photoUrl} alt={"Photo of "+(technician.firstName || "your technician")} className="size-36 rounded-2xl object-cover"/>:
 <span aria-hidden className="grid size-20 place-items-center rounded-full bg-slate-100 text-3xl font-semibold">{initialsFor(technician.firstName??"")}</span>}
 <h2 className="text-xl font-semibold">{technician.firstName || "Your technician"} is coming to your home.</h2>
 {technician.bio && <p>{technician.bio}</p>}
 </section>:<p>Someone from {name} is coming to your home.</p>}
 {business.bio && <section><h2 className="mb-2 text-lg font-semibold">About {name}</h2><p>{business.bio}</p></section>}
 <aside role="note" className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-slate-950">
 <p className="font-semibold">If someone else comes to your door, don&apos;t open it.</p>
 {phone?<>Call us on <a className="inline-flex min-h-12 items-center font-bold text-sky-900 underline underline-offset-4" href={"tel:"+phone.replace(/\s/g,"")}>{phone}</a>.</>:<>Call {name} before you let anyone in.</>}
 </aside>
 <footer className="text-sm text-slate-600">This link stops working on {expiresAt.toLocaleDateString("en-AU",{dateStyle:"long",timeZone:"Australia/Sydney"})}.</footer>
 </article></main>
}
