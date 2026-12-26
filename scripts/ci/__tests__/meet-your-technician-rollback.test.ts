import {expect,it,describe,beforeAll,afterAll} from "vitest";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {Client} from "pg";

const repoRoot=resolve(__dirname,"../../..");
const migration="20261217120000_meet_your_technician";
const dir=join(repoRoot,"prisma/migrations",migration);
const forward=readFileSync(join(dir,"migration.sql"),"utf8");
const down=readFileSync(join(dir,"down.sql"),"utf8").replace(/--[^\n]*/g,"").trim();
const ledger=`DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${migration}'`;
const statements=down.split(";").map(s=>s.trim()).filter(Boolean);

function addedObjects(){
 const run=spawnSync(process.platform==="win32"?"python":"python3",["scripts/ci/sql_list_added_objects.py",join(dir,"migration.sql")],{cwd:repoRoot,encoding:"utf8"});
 if(run.status!==0) throw new Error(run.stderr || run.error?.message);
 const objects=run.stdout.trim().split(/\r?\n/).map(line=>{
 const [kind,table,name]=line.split("\t");
 if(kind!=="index" && kind!=="constraint") throw new Error(line);
 return {kind,table,name};
 });
 for(const m of forward.matchAll(/CREATE TABLE "([^"]+)"/g)) objects.push({kind:"table",table:m[1],name:m[1]});
 return objects;
}

it("drops exactly the added keys, indexes and tables in one transaction",()=>{
 const objects=addedObjects();
 expect(objects).toHaveLength(13);
 const drops=objects.map(({kind,table,name})=>kind==="constraint"?
 `ALTER TABLE IF EXISTS "${table}" DROP CONSTRAINT IF EXISTS "${name}"`:
 `DROP ${kind.toUpperCase()} IF EXISTS "${name}"`);
 expect(statements.slice(0,2)).toEqual(["BEGIN","SET LOCAL lock_timeout = '5s'"]);
 expect(statements.slice(2,-2).sort()).toEqual(drops.sort());
 expect(statements.slice(-2)).toEqual([ledger,"COMMIT"]);
});

it("the approving-business migration only adds, and its down.sql removes exactly that",()=>{
 const name="20261219090000_technician_photo_approving_business";
 const sql=(file:string)=>readFileSync(join(repoRoot,"prisma/migrations",name,file),"utf8").replace(/--[^\n]*/g,"").split(";").map(s=>s.trim()).filter(Boolean);
 const table='"TechnicianPublicProfile"',column="photoApprovedOrganizationId";
 expect(sql("migration.sql")).toEqual([
 "SET lock_timeout = '5s'",
 `ALTER TABLE ${table} ADD COLUMN "${column}" TEXT`,
 `CREATE INDEX "TechnicianPublicProfile_${column}_idx" ON ${table}("${column}")`,
 `ALTER TABLE ${table} ADD CONSTRAINT "TechnicianPublicProfile_${column}_fkey" FOREIGN KEY ("${column}") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE`
 ]);
 expect(sql("down.sql")).toEqual([
 "BEGIN","SET LOCAL lock_timeout = '5s'",
 `ALTER TABLE IF EXISTS ${table} DROP CONSTRAINT IF EXISTS "TechnicianPublicProfile_${column}_fkey"`,
 `DROP INDEX IF EXISTS "TechnicianPublicProfile_${column}_idx"`,
 `ALTER TABLE IF EXISTS ${table} DROP COLUMN IF EXISTS "${column}"`,
 `DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${name}'`,"COMMIT"
 ]);
});

describe.skipIf(!process.env.DATABASE_URL)("down.sql on Postgres",()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 beforeAll(async()=>{await db.connect()});
 afterAll(async()=>{await db.end()});
 it("removes the objects and rolls back the test",async()=>{
 const objects=addedObjects();
 async function check(expected:boolean){
 for(const {name,kind} of objects){
 const sql=kind==="constraint"?"SELECT 1 FROM pg_constraint WHERE conname=$1":"SELECT 1 WHERE to_regclass(quote_ident($1)) IS NOT NULL";
 expect((await db.query(sql,[name])).rowCount,name).toBe(expected?1:0);
 }
 }
 await db.query("BEGIN");
 try{
 await check(true);
 // Never execute the file's transaction boundaries in this test.
 for(const statement of statements.slice(1,-1)){
 if(/\b(?:BEGIN|COMMIT|END|ROLLBACK)\b/i.test(statement)) throw new Error(statement);
 await db.query(statement);
 }
 await check(false);
 }finally{await db.query("ROLLBACK")}
 await check(true);
 });
});
