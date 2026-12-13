/** MA-003B2: synthetic read-boundary safety checks. No real network. */
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const root=path.resolve(__dirname,"..", "app");
const source=fs.readFileSync(path.join(root,"background.js"),"utf8");
const cacheStart=source.indexOf("function createSmartPickCache()");
const cacheEnd=source.indexOf("async function injectContentScripts",cacheStart);
const start=source.indexOf("async function getSmartPickCookie(");
const end=source.indexOf("\nwithRunStateLock(async () =>",start);
assert.ok(cacheStart>=0 && cacheEnd>cacheStart && start>=0 && end>start);
const cookies={aid:"15",aupd_token:"synthetic-A",profile_id:"901"};
const calls=[];
let response={ok:true,data:[]},onRead=null;
const env=vm.createContext({
    MOS_SCHOOL_ORIGIN:"https://school.mos.ru",MOS_LIB_ORIGIN:"https://uchebnik.mos.ru",URL,
    isSplitPrivateContext: () => false,
    chrome:{cookies:{get:({name},cb)=>cb({value:cookies[name]||""})}},
    fetch:async(url,options)=>{
        calls.push({url,options});
        if(onRead)onRead();
        if(response.network)throw Error("synthetic network");
        return {ok:response.ok,json:async()=>{if(response.badJson)throw Error("bad json");return response.data;}};
    }
});
vm.runInContext(fs.readFileSync(path.join(root,"js/subject-context.js"),"utf8"),env);
vm.runInContext(source.slice(cacheStart,cacheEnd)+source.slice(start,end),env);
const base={academicYearId:15,subjectId:701,groupId:801};
const fails=(fn,code)=>assert.rejects(fn,e=>e.code===code);
async function main(){
    const headers=await env.getSmartPickSchoolHeaders();
    const cache=env.createSmartPickCache();
    const materials=()=>env.resolveKtpMaterialsByUuids(["synthetic-A","synthetic-B"],cache,headers);
    for(const result of [{ok:false},{network:true},{ok:true,badJson:true}]){
        response=result;
        await fails(materials,"MATERIALS_READ_FAILED");
        assert.equal(cache.materialsByUuid.size,0);
    }
    console.log("PASS: material HTTP/network/JSON errors are not empty results");
    for(const data of [{},[{uuid:"synthetic-A"},{uuid:"unexpected"}],[{uuid:"synthetic-A"},{uuid:"synthetic-A"}]]){
        response={ok:true,data};
        await fails(materials,"INVALID_MATERIALS_RESPONSE");
        assert.equal(cache.materialsByUuid.size,0);
    }
    response={ok:true,data:[{uuid:"synthetic-A"}]};
    await fails(materials,"MATERIALS_RESPONSE_INCOMPLETE");
    assert.equal(cache.materialsByUuid.size,0);
    console.log("PASS: malformed, duplicate and incomplete material batches are not cached");
    const catalog=()=>env.queryLibraryCatalog({subjectProgramIds:[701],smartPickCache:cache,schoolHeaders:headers});
    response={ok:false};await fails(catalog,"LIBRARY_READ_FAILED");
    response={ok:true,data:{}};await fails(catalog,"INVALID_LIBRARY_RESPONSE");
    assert.equal(cache.libSearch.size,0);
    response={ok:true,data:{data:[]}};assert.equal((await catalog()).length,0);
    assert.equal(cache.libSearch.size,1);
    console.log("PASS: catalog errors differ from a valid empty result");
    response={ok:true,data:[]};
    for(const [key,value] of [["profile_id","902"],["aid","16"],["aupd_token","synthetic-B"]]){
        const previous=cookies[key];onRead=()=>{cookies[key]=value;};
        const fresh=env.createSmartPickCache();
        await fails(()=>env.fetchKtpLessonPlans("801","15",fresh,headers),"PROFILE_CONTEXT_CHANGED");
        assert.equal(fresh.plansByGroup.size,0);
        cookies[key]=previous;onRead=null;
    }
    console.log("PASS: changed profile, year or token during read rejects the response");
    cookies.profile_id="902";const n=calls.length;
    await fails(catalog,"PROFILE_CONTEXT_CHANGED");assert.equal(calls.length,n);
    cookies.profile_id="901";
    console.log("PASS: changed profile blocks even cached data");
    response={ok:true,data:[]};
    await fails(()=>env.pickScenarioForLesson({...base,classLevel:7,lessonName:"Synthetic",subjectProgramIds:[701],programStatus:"known"}),"CLASS_LEVEL_ID_UNVERIFIED");
    assert.ok(!calls.some(c=>c.url.includes("/search/api/v3/materials")&&JSON.parse(c.options.body).query.search==="Synthetic"));
    console.log("PASS: human class number does not authorize catalog query");
    console.log("ALL 6 MA-003B2 SAFETY TESTS PASSED");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
