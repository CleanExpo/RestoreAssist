import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {afterEach,beforeEach,expect,it} from "vitest";
import {filesNaming,walk} from "./source-scan";

/** A small committed repository. Every case is also checked against the plain file-by-file walk. */
let root="";
const put=(file:string,text:string)=>{mkdirSync(dirname(join(root,file)),{recursive:true});writeFileSync(join(root,file),text);};
const git=(...args:string[])=>execFileSync("git",["-c","user.name=t","-c","user.email=t@example.com","-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null",...args],
 {cwd:root,stdio:"pipe",env:Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("GIT_"))) as NodeJS.ProcessEnv});
const commit=()=>{git("add","-A");git("commit","-qm","x");};
function found(){
 const files=filesNaming(root,["app","lib"],"secretColumn");
 expect(files).toEqual(walk(root,["app","lib"],"secretColumn"));
 return files;
}

beforeEach(()=>{
 root=mkdtempSync(join(tmpdir(),"source-scan-"));
 git("init","-q");
 put(".gitignore","*.local.ts\n");
 put("lib/rule.ts","export const secretColumn=1;\n");
 put("lib/other.ts","export const other=1;\n");
 put("app/[id]/page.tsx","export default null;\n");
 commit();
});
afterEach(()=>rmSync(root,{recursive:true,force:true}));

it("finds the word in a clean, committed tree",()=>{
 expect(found()).toEqual(["lib/rule.ts"]);
});
it("finds an unexpected file that was committed",()=>{
 put("app/[id]/page.tsx","export default 'secretColumn';\n");commit();
 expect(found()).toEqual(["app/[id]/page.tsx","lib/rule.ts"]);
});
it("finds an edit that was not staged, and drops a word that was removed",()=>{
 put("lib/other.ts","export const secretColumn=2;\n");
 put("lib/rule.ts","export const gone=1;\n");
 expect(found()).toEqual(["lib/other.ts"]);
});
it("finds a new file git does not know, even an ignored one",()=>{
 put("lib/deep/new.ts","secretColumn\n");
 put("lib/mine.local.ts","secretColumn\n");
 expect(found()).toEqual(["lib/deep/new.ts","lib/mine.local.ts","lib/rule.ts"]);
});
it("finds an edit git was told to overlook",()=>{
 git("update-index","--assume-unchanged","lib/other.ts");
 put("lib/other.ts","secretColumn\n");
 expect(found()).toEqual(["lib/other.ts","lib/rule.ts"]);
});
it("leaves out test files, other file types and other folders",()=>{
 for(const file of ["lib/__tests__/fixture.ts","lib/rule.test.ts","lib/notes.md","scripts/x.ts"]) put(file,"secretColumn\n");
 expect(found()).toEqual(["lib/rule.ts"]);
});
it("says nothing was found when nothing was",()=>{
 expect(filesNaming(root,["app","lib"],"noSuchWord")).toEqual([]);
});
it("ignores a git hook's own settings",()=>{
 process.env.GIT_DIR="/nowhere";
 try{expect(found()).toEqual(["lib/rule.ts"]);}
 finally{delete process.env.GIT_DIR;}
});
it("reads the files itself when git is missing",()=>{
 expect(filesNaming(root,["app","lib"],"secretColumn","no-such-git")).toEqual(["lib/rule.ts"]);
});
it("works where there is no repository",()=>{
 rmSync(join(root,".git"),{recursive:true,force:true});
 put("lib/new.ts","secretColumn\n");
 expect(found()).toEqual(["lib/new.ts","lib/rule.ts"]);
});
