import {spawnSync} from "node:child_process";
import {readFileSync,readdirSync} from "node:fs";
import {join,relative} from "node:path";

const isTest=(file:string)=>/__tests__|\.test\./.test(file);

/** Opens each file in turn. Slow when the disk is busy, so only used where git is missing. */
export function walk(root:string,dirs:string[],word:string){
 return dirs.flatMap(dir=>readdirSync(join(root,dir),{recursive:true,encoding:"utf8"}).map(file=>join(root,dir,file)))
 .filter(file=>/\.tsx?$/.test(file) && !isTest(relative(root,file)) && readFileSync(file,"utf8").includes(word))
 .map(file=>relative(root,file).replaceAll("\\","/")).sort();
}

/**
 * The .ts and .tsx files, tests aside, that contain a word. `--no-index` reads the files on disk, many at once, so an
 * edited, new or ignored file counts too. Git's stored copy (`--cached`) misses those, and was slower on a busy disk.
 */
export function filesNaming(root:string,dirs:string[],word:string,git="git"){
 // A git hook's own settings would point this at another folder.
 const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("GIT_"))) as NodeJS.ProcessEnv;
 const scan=spawnSync(git,["grep","--no-index","--threads=32","-zlF","-e",word,"--",...dirs.flatMap(dir=>[dir+"/*.ts",dir+"/*.tsx"])],{cwd:root,env,encoding:"utf8"});
 // 1 means nothing was found. Anything else is a scan that did not finish.
 if(scan.error || scan.stderr || (scan.status!==0 && scan.status!==1)) return walk(root,dirs,word);
 return scan.stdout.split("\0").filter(file=>file && !isTest(file)).sort();
}
