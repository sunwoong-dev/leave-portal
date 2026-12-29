const {test} = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function(name,...args) {
  return resolve.call(this,name.startsWith("@/") ? path.resolve(__dirname,"..",name.slice(2)) : name,...args);
};
require.extensions[".ts"] = (m,file) => m._compile(ts.transpileModule(fs.readFileSync(file,"utf8"),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,file);
const ledger = require("../lib/grantLedger.ts");
const auth = require("../lib/serverAuth.ts");
const join="2025-08-20";
const grant={userId:"u",id:"g",days:1,grantedAt:"2026-02-28T15:00:00.000Z"};
function request(startDate,endDate=startDate,type="annual") {
  const workDates=ledger.workDates(startDate,endDate);
  return {startDate,endDate,userId:"u",status:"approved",type,workDates,days:workDates.length*(type.startsWith("half")?.5:1)};
}
test("anniversary splits monthly, grant and annual across three days",()=>{
  const r=request("2026-08-19","2026-08-21");
  r.grantDeductions=ledger.allocate(r,[],[grant],join);
  assert.deepEqual(r.grantDeductions,[{date:"2026-08-20",grantId:"g",days:1}]);
  assert.deepEqual(ledger.simulateBaseConsumption([r],"u",join,"2026-01-01",new Date("2026-09-01T12:00:00")),
    {monthlyUsed:1,annualUsedThisYear:1});
  assert.equal(ledger.calcUsedLeave([r],"u",join,"2026-01-01",new Date("2026-09-01T12:00:00")),1);
});
test("grant eligibility uses Korean day, inclusive start and exclusive anniversary",()=>{
  const plan = time=>ledger.planGrantConsumption([grant],"u",1,new Date(time)).length;
  assert.equal(plan("2026-02-28T14:59:59Z"),0);
  assert.equal(plan("2026-02-28T15:00:00Z"),1);
  assert.equal(plan("2027-02-28T14:59:59Z"),1);
  assert.equal(plan("2027-02-28T15:00:00Z"),0);
  for (const d of ["2026-02-27","2027-03-02"]) assert.deepEqual(ledger.allocate(request(d),[],[grant],"2020-01-01"),[]);
});
test("weekends, holidays, grant expiration and half days",()=>{
  const r=request("2027-02-26","2027-03-02","half-am");
  assert.deepEqual(r.workDates,["2027-02-26","2027-03-02"]);
  assert.deepEqual(ledger.allocate(r,[],[grant],join),[{date:"2027-02-26",grantId:"g",days:.5}]);
  assert.deepEqual(ledger.workDates("2026-08-19","2026-08-21",{"2026-08-20":"holiday"}),["2026-08-19","2026-08-21"]);
});
test("FIFO, no duplicate consumption, no charge for sick or reservist",()=>{
  const other={...grant,id:"later",grantedAt:"2026-04-01"};
  const r=request("2026-08-20","2026-08-21");
  assert.deepEqual(ledger.allocate(r,[],[other,grant],join).map(d=>d.grantId),["g","later"]);
  for(const type of ["sick","reservist"]) assert.deepEqual(ledger.allocate({...r,type},[],[grant],join),[]);
});
test("split fiscal years and preserve legacy deduction totals",()=>{
  const r=request("2026-12-31","2027-01-04");
  for(const year of [2026,2027]) assert.equal(ledger.calcUsedLeave([r],"u",join,year+"-01-01",new Date(year,11,31)),1);
  const legacy={...request("2026-09-01"),workDates:undefined,grantDeductions:[{days:1,grantId:"g"}]};
  assert.equal(ledger.calcUsedLeave([legacy],"u",join,"2026-01-01",new Date(2026,11,31)),0);
});
test("legacy SHA and salted credentials",async()=>{
  const value="test-only-123!",a=await auth.hashPassword(value),b=await auth.hashPassword(value);
  assert.notEqual(a,b);
  assert.ok(await auth.matches(value,auth.digest(value)));
  assert.ok(await auth.matches(value,a));
  assert.equal(await auth.matches("invalid",a),false);
});
test("unauthenticated API mutations blocked without DB access",async()=>{
  for (const route of ["notify","staff","leave","auth/delete-account","auth/reset-password"]) {
    const {POST}=require("../app/api/"+route+"/route.ts");
    const res=await POST(new Request("http://localhost/",{method:"POST",body:"{}"}));
    assert.equal(res.status,403);
  }
});
test("employee cannot grant, review, import, or issue reset codes",async t=>{
  t.mock.method(auth,"actor",async()=>({uid:"u",manager:false,db:{collection:()=>({})}}));
  for(const action of ["grant","approved","rejected","reopen","revoke","bulk","import","resign","code","list","reinstate"]) {
    const route=["code","list","reinstate"].includes(action)?"staff":"leave";
    const res=await require("../app/api/"+route+"/route.ts").POST({json:async()=>({action})});
    assert.equal(res.status,403,action);
  }
});

test("approval, double approval, reversal and owner cancellation are consistent", async t => {
  const {POST}=require("../app/api/leave/route.ts");
  const notify=require("../lib/notify.ts");
  t.mock.method(notify,"notify",async()=>{});
  const data=new Map();
  let counter=0;
  function collection(name) {
    return {
      doc:(id="auto"+(++counter))=>({id,key:name+"/"+id}),
      where:(field,op,value)=>({name,field,value}),name
    };
  }
  function snapshot(key) {
    return {id:key.split("/")[1],data:()=>data.get(key),get:field=>data.get(key)?.[field]};
  }
  const tx={
    async get(ref) {
      if(ref.key) return snapshot(ref.key);
      return {docs:[...data.keys()].filter(k=>k.startsWith(ref.name+"/") &&
        (!ref.field || data.get(k)[ref.field]===ref.value)).map(snapshot)};
    },
    update:(ref,fields)=>data.set(ref.key,{...data.get(ref.key),...fields}),
    set:(ref,row)=>data.set(ref.key,row),create:(ref,row)=>data.set(ref.key,row),
    delete:ref=>data.delete(ref.key)
  };
  const db={collection,doc:key=>({key}),runTransaction:fn=>fn(tx)};
  let uid="manager";
  t.mock.method(auth,"actor",async()=>({db,uid,ref:collection("leave_portal_users").doc(uid),manager:uid==="manager",name:uid}));
  for (const id of ["manager","u","other"]) data.set("leave_portal_users/"+id,{name:id,isManager:id==="manager",joinDate:join});
  const date="2099-04-15";
  const key="leave_portal_requests/r", g="leave_portal_grants/g";
  const pending={...request(date),status:"pending"};
  assert.equal(pending.days,1);
  data.set(key,pending);
  data.set(g,{...grant,grantedAt:"2099-04-01"});
  const run=async action=>(await POST({json:async()=>({action,id:"r",reason:"test",request:pending})})).status;
  uid="other";
  assert.equal(await run("edit"),403);
  assert.equal(await run("cancel"),403);
  uid="manager";
  assert.equal(await run("approved"),200);
  assert.equal(data.get(g).remainingDays,0);
  assert.equal(await run("approved"),403);
  assert.equal(await run("revoke"),200);
  assert.equal(data.get(g).remainingDays,1);
  assert.equal(await run("reopen"),200);
  assert.equal(await run("approved"),200);
  uid="u";
  assert.equal(await run("cancel"),200);
  assert.equal(data.get(g).remainingDays,1);
  assert.equal(data.has(key),false);
  assert.equal(await run("cancel"),403);
});
test("personal information alone cannot reset a password", async()=>{
  const {POST}=require("../app/api/auth/reset-password/route.ts");
  const res=await POST({json:async()=>({username:"someone",name:"name",joinDate:join,newPassword:"Password1!"})});
  assert.equal(res.status,403);
});

test("profile API never serializes credential, reset code hash or FCM token", async t=>{
  const {POST}=require("../app/api/staff/route.ts");
  const data={name:"employee",password:"secret",resetHash:"secret",fcmToken:"secret"};
  t.mock.method(auth,"actor",async()=>({data,db:{collection:()=>({})}}));
  assert.deepEqual(await (await POST({json:async()=>({action:"self"})})).json(),{name:"employee"});
});
test("same-day half days, advance leave and later monthly accruals",()=>{
  const r=request("2026-08-19","2026-08-19","half-pm");
  const prior=[{...r,days:10.5,workDates:["2026-08-18"],startDate:"2026-08-18"}];
  assert.deepEqual(ledger.allocate(r,prior,[grant],join),[]);
  assert.equal(ledger.allocate(r,[...prior,r],[grant],join)[0].days,.5);
  const advance=request("2025-08-21");
  assert.equal(ledger.calcUsedLeave([advance],"u",join,join,new Date(2025,9,1)),1);
});

test("manual debits count once in the posting year without changing grant allocation",()=>{
  const date=new Date("2026-12-11T12:00:00+09:00");
  const half=request("2026-12-09","2026-12-09","half-am");
  const debit={...grant,id:"minus",days:-1,remainingDays:-1,grantedAt:"2026-12-11"};
  const pool=[debit,{...debit,userId:"another"},{...debit,grantedAt:"2025-12-31"},{...debit,grantedAt:"2026-12-12"}];
  const balance=(grants,asOf=date)=>ledger.calcRemainingLeave([half],grants,"u","2023-08-20",asOf);
  assert.equal(balance([]),15.5);
  assert.equal(balance(pool),14.5);
  assert.equal(balance([...pool,grant]),15.5);
  assert.equal(balance([debit],new Date(2027,0,2)),balance([],new Date(2027,0,2)));
  assert.deepEqual(ledger.planGrantConsumption(pool,"u",1,date),[]);
});
test("Stitch PDF round trip excludes signatures, approvals, IDs and deductions",async()=>{
  const {leaveSubject,readSubject,parseLeavePDF}=require("../lib/pdfImport.ts");
  const fields={userName:"직원",type:"half-pm",startDate:"2026-12-17",endDate:"2026-12-17",
    reason:"검토 (기호) & 50%",projectName:"연구",progress:0,checkResearchNote:false};
  const subject=leaveSubject({...fields,signatureImage:"private",id:"secret",reviewedBy:"manager",grantDeductions:[grant]});
  assert.deepEqual(readSubject(subject),fields);
  assert.equal(subject.includes("private"),false);
  assert.equal(readSubject("ordinary PDF"),null);
  assert.throws(()=>readSubject(leaveSubject({...fields,startDate:"2026-02-30"})));
  assert.equal((await parseLeavePDF("오후 반차 2026.12.17")).type,"half-pm");
});
