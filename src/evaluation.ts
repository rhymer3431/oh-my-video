import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, createDir, filePath, findPython, findRea, hashFile, json, now, run, withLock, writeJson } from "./common";
import { loadJob, reaArgs, verifyAnalysis, verifySource } from "./job";
import { loadIR } from "./ir";
export interface EvalOptions{
  mode:"pixel"|"style";threshold:number;durationTolerance:number;samples:number;workers:number;timingTolerance:number;profile:"fast"|"full";
}
export const defaults:EvalOptions={mode:"pixel",threshold:.92,durationTolerance:.1,samples:5,workers:2,timingTolerance:.15,profile:"fast"};
function summarizeMetric(report:any,ir:any,opts:EvalOptions){
  if(opts.mode==="pixel"){
    const failures=report.shots.filter((s:any)=>s.coverage<1||s.mean_ssim===null||s.mean_ssim<opts.threshold)
      .sort((a:any,b:any)=>(a.mean_ssim??-1)-(b.mean_ssim??-1))
      .map((s:any)=>({id:s.id,start:s.start,end:s.end,score:s.mean_ssim,coverage:s.coverage,temporalChangeError:s.temporal_change_error,action:"Inspect mismatched frame timing, base assets and motion parameters; do not infer editable layers from pixel score."}));
    const score=report.mean_ssim===null?null:Math.max(0,report.mean_ssim)*report.coverage;
    const durationOK=report.duration_error_s<=opts.durationTolerance;
    return {score,passed:durationOK&&report.coverage===1&&failures.length===0,durationOK,failures,scope:"Sparse sampled same-content pixel similarity; no audio or semantic style certification"};
  }
  const metrics:any[]=[];
  const refCuts=Math.max(0,ir.shots.length-1);
  if(refCuts>0||report.cuts?.extra_s?.length>0){
    metrics.push({name:"cut_timing",value:report.cuts?.timing_f1??null,required:true});
  }
  // Even a single-shot reference must have comparable shot timing.
  metrics.push({name:"shot_timing",value:report.shots?.timing_f1??null,required:true});
  if(ir.text.some((c:any)=>c.kind==="subtitle")){
    metrics.push({name:"caption_timing",value:report.captions?.timing_f1??null,required:true});
  }
  if(ir.sfx.length){
    metrics.push({name:"sfx_timing",value:report.sfx?.timing_f1??null,required:true});
  }
  const fail=metrics.filter(m=>m.value===null||m.value<opts.threshold);
  const coverage=metrics.filter(m=>m.value!==null).length/metrics.length;
  const score=metrics.reduce((n,m)=>n+(m.value??0),0)/metrics.length;
  const durationOK=Math.abs(report.duration_delta_s)<=opts.durationTolerance;
  const failures=fail.map(m=>({metric:m.name,score:m.value,action:m.value===null?"Missing analysis coverage; analyze candidate with full profile before judging.":"Align event times to the reference timeline."}));
  const changed=report.shots?.matched?.filter((m:any)=>Object.keys(m.changes||{}).length).slice(0,100)||[];
  return {score,passed:durationOK&&!failures.length,durationOK,coverage,metrics,failures,changedShotEvents:changed,
    scope:"Editing-event timing only; not full style/semantic/audio quality certification"};
}
export async function evaluate(root:string,candidate:string,out:string,opts:Partial<EvalOptions>={},alreadyVerified=false){
  const config={...defaults,...opts},ir=loadIR(root),job=loadJob(root),input=filePath(candidate);
  if(!alreadyVerified){await verifySource(job);await verifyAnalysis(job);}
  const dir=createDir(out);
  if(config.mode==="pixel"){
    await run(findPython(),[join(ROOT,"scripts/vision.py"),"compare",job.source,input,join(root,"ir.json"),join(dir,"pixel.json"),"--samples",String(config.samples)],
      {log:join(dir,"compare.log"),timeout:15*60_000});
  }else{
    const analysis=join(dir,"candidate-analysis");
    await run(findRea(),reaArgs(input,analysis,config.profile,config.workers,false),{log:join(dir,"candidate-decompose.log")});
    await run(findRea(),["edit-style",join(root,"edit-style.json"),"--against",analysis,"--tolerance",String(config.timingTolerance),"-o",join(dir,"style.json")],{log:join(dir,"compare.log")});
  }
  const report=json(join(dir,config.mode==="pixel"?"pixel.json":"style.json"));
  const summary=summarizeMetric(report,ir,config);
  const result={schema:"omv.evaluation.v1",mode:config.mode,reference:job.source,candidate:input,candidateHash:await hashFile(input),at:now(),config,...summary};
  writeJson(join(dir,"evaluation.json"),result);return result;
}

export async function iterate(root:string,out:string,opts:{renderer:string;manifest?:string;rounds:number;eval:Partial<EvalOptions>}){
  return withLock(root,async()=>{
    const j=loadJob(root);await verifySource(j);await verifyAnalysis(j);
    const renderer=filePath(opts.renderer),manifest=opts.manifest?filePath(opts.manifest):null;
    const dir=createDir(out),rounds:any[]=[];let feedback:any={schema:"omv.feedback.v1",round:0,reference:loadIR(root).source,failures:[],note:"Create first candidate from the manifest and evidence; use only authorized assets."};
    let best:any=null;
    for(let i=1;i<=opts.rounds;i++){
      const rd=createDir(join(dir,"round-"+String(i).padStart(2,"0")));
      const feedbackPath=join(rd,"feedback.json"),candidate=join(rd,"candidate.mp4");
      writeJson(feedbackPath,feedback);
      // External renderer is explicitly user-selected, no shell or generated command.
      const args=["--job",resolve(root),"--feedback",feedbackPath,"--output",candidate,...(manifest?["--manifest",manifest]:[])];
      try{
        await run(renderer,args,{cwd:rd,log:join(rd,"renderer.log"),timeout:30*60_000});
        if(!existsSync(candidate)||!statSync(candidate).isFile())throw new Error("Renderer did not create candidate.mp4");
        const e=await evaluate(root,candidate,join(rd,"qa"),opts.eval,true);
        rounds.push({round:i,status:e.passed?"passed":"needs-revision",candidate,score:e.score,passed:e.passed,qa:join(rd,"qa","evaluation.json")});
        if(best===null||((e.score??-1)>(best.score??-1))||(e.passed&&!best.passed))best={round:i,candidate,score:e.score,passed:e.passed};
        feedback={schema:"omv.feedback.v1",round:i,reference:loadIR(root).source,previousCandidate:candidate,qa:join(rd,"qa","evaluation.json"),
          durationOK:e.durationOK,failures:e.failures,score:e.score,...("changedShotEvents" in e?{changedShotEvents:e.changedShotEvents}:{})};
        writeJson(join(dir,"iteration.json"),{schema:"omv.iteration.v1",status:e.passed?"passed":"in-progress",rounds,best});
        if(e.passed)break;
      }catch(err){
        rounds.push({round:i,status:"failed",error:String(err)});
        writeJson(join(dir,"iteration.json"),{schema:"omv.iteration.v1",status:"failed",rounds,best});throw err;
      }
    }
    const result={schema:"omv.iteration.v1",status:best?.passed?"passed":"budget-exhausted",rounds,best,
      note:"The harness executes and evaluates candidates and forwards measured repair feedback; renderer is responsible for editable reconstruction/refinement."};
    writeJson(join(dir,"iteration.json"),result);return result;
  });
}

