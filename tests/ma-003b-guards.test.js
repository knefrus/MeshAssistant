/** MA-003B1: fail-closed read guards. No real network or browser automation. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.resolve(__dirname, "..", "app");
const source = fs.readFileSync(path.join(root,"background.js"),"utf8");
const cacheStart = source.indexOf("function createSmartPickCache()");
const cacheEnd = source.indexOf("async function injectContentScripts",cacheStart);
const start = source.indexOf("async function getSmartPickCookie(");
const end = source.indexOf("\nwithRunStateLock(async () =>",start);
assert.ok(cacheStart >= 0 && cacheEnd > cacheStart && start >= 0 && end > start);
const calls = [];
let response = [];
const env = vm.createContext({
    MOS_SCHOOL_ORIGIN:"https://school.mos.ru", MOS_LIB_ORIGIN:"https://uchebnik.mos.ru",
    isSplitPrivateContext: () => false,
    URL,
    chrome:{cookies:{get:({name},cb)=>cb({value:{aid:"15",aupd_token:"synthetic",profile_id:"901"}[name]||""})}},
    fetch:async (url,options)=>{calls.push({url,options});return {ok:true,json:async()=>response};}
});
vm.runInContext(fs.readFileSync(path.join(root,"js/subject-context.js"),"utf8"),env);
vm.runInContext(source.slice(cacheStart,cacheEnd)+source.slice(start,end),env);
const base={academicYearId:15,subjectId:701,groupId:801};
async function main(){
    const a=env.createSmartPickCache(),b=env.createSmartPickCache();
    a.materialsByUuid.set("synthetic",{id:1});
    a.plansByGroup.set("synthetic",[]);
    a.libSearch.set("synthetic",[]);
    assert.equal(b.materialsByUuid.size+b.plansByGroup.size+b.libSearch.size,0);
    console.log("PASS: caches isolated per request");
    assert.equal((await env.pickScenarioForLesson({...base,subjectId:null})).reason,"SUBJECT_CONTEXT_MISSING");
    assert.equal((await env.pickScenarioForLesson({...base,academicYearId:null})).reason,"ACADEMIC_YEAR_MISSING");
    assert.equal((await env.pickScenarioForLesson({...base,academicYearId:16})).reason,"ACADEMIC_YEAR_SOURCE_MISMATCH");
    assert.equal(calls.length,0);
    console.log("PASS: missing or mismatched context blocks requests");
    response=[{id:1,subject_id:702},{id:2,subject_id:701}];
    assert.equal((await env.pickScenarioForLesson(base)).reason,"SUBJECT_PLAN_UNVERIFIED");
    response=[{id:1}];
    assert.equal((await env.pickScenarioForLesson(base)).reason,"SUBJECT_PLAN_UNVERIFIED");
    response=[{id:1,subject_id:701},{id:2,subject_id:701}];
    assert.equal((await env.pickScenarioForLesson(base)).reason,"SUBJECT_PLAN_AMBIGUOUS");
    console.log("PASS: mixed, ambiguous or unverifiable plans fail closed");
    response=[];
    assert.equal((await env.pickScenarioForLesson({...base,lessonName:"Synthetic"})).reason,"SUBJECT_PROGRAMS_UNAVAILABLE");
    assert.equal((await env.pickScenarioForLesson({...base,lessonName:"Synthetic",programStatus:"empty",subjectProgramIds:[]})).reason,"SUBJECT_PROGRAMS_MISSING");
    assert.ok(calls.every(c=>c.url.includes("lesson_plans")));
    await assert.rejects(()=>env.queryLibraryCatalog({subjectProgramIds:[],smartPickCache:env.createSmartPickCache()}),e=>e.code==="SUBJECT_PROGRAMS_UNAVAILABLE");
    console.log("PASS: unknown and empty program lists never query catalog");
    response={unexpected:true};
    const cache=env.createSmartPickCache();
    const headers=await env.getSmartPickSchoolHeaders();
    await assert.rejects(()=>env.fetchKtpLessonPlans("801","15",cache,headers),/INVALID_KTP_RESPONSE/);
    assert.equal(cache.plansByGroup.size,0);
    console.log("PASS: malformed response not cached as empty");
    console.log("ALL 5 MA-003B1 GUARD TESTS PASSED");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
