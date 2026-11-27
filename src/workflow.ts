import {cpSync,existsSync} from "node:fs";
import {join,relative,resolve} from "node:path";
import {ROOT,createDir,findPython,hashFile,json,now,pathInside,run,withLock,writeJson} from "./common";
import {buildJob,loadJob,verifyAnalysis,verifySource} from "./job";
import {loadIR} from "./ir";
import {analyzeEffects,loadEffects} from "./effects";
import {analyzeAdvanced,loadAdvanced,type AdvancedMode} from "./advanced";
import {buildGraph,draftBasis,nativeShotIds,exportGraph,verifyGraph,type AdvancedResult} from "./effect-graph";
import {parseYoutubeUrl,downloadOptions,type DownloadOptions} from "./youtube";

export type ReconstructConfig={job?:string;video?:string;url?:string;download?:DownloadOptions;profile:"fast"|"full";quality:"fast"|"high";workers:number;fps?:number;font?:string;bridge?:string;extractAssets:boolean;planOnly:boolean;render:boolean;autoRefine:boolean;maxShots:number};
type Stage={attempt:number;status:"running"|"failed"|"complete";dir:string;files?:Record<string,string>;result?:any;error?:string;updatedAt:string};
type Workflow={schema:"omv.reconstruct-workflow.v1";engine:"0.5.0";config:ReconstructConfig;createdAt:string;updatedAt:string;status:string;stages:Record<string,Stage>;error?:string;result?:any};
type StageOutput={result:any;files:string[]};
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
const short=(e:unknown)=>message(e).slice(0,3000);
export function workflowStatus(out:string){
  const root=resolve(out),s=json(join(root,"workflow.json")) as Workflow;
  if(s.schema!=="omv.reconstruct-workflow.v1")throw new Error("Invalid reconstruction workflow");
  return {workflow:root,status:s.status,locked:existsSync(join(root,".lock")),createdAt:s.createdAt,updatedAt:s.updatedAt,
    stages:Object.fromEntries(Object.entries(s.stages).map(([k,v])=>[k,{status:v.status,attempt:v.attempt,dir:v.dir,...(v.error?{error:v.error}:{})}])),
    ...(s.error?{error:s.error}:{}),...(s.result?{result:s.result}:{})};
}
export function normalizeConfig(c:ReconstructConfig):ReconstructConfig{
  if([c.job,c.video,c.url].filter(Boolean).length!==1)throw new Error("Choose exactly one of --job, --video or --url");
  if(c.autoRefine&&(!c.render||c.planOnly))throw new Error("--auto-refine requires rendering");
  if(c.url){c={...c,url:parseYoutubeUrl(c.url).url,download:downloadOptions(c.download)};}
  return {...c,...(c.job?{job:resolve(c.job)}:{}),...(c.video?{video:resolve(c.video)}:{}),
    bridge:resolve(c.bridge||process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge"))};
}
export async function reconstruct(out:string,config?:ReconstructConfig,resume=false){
  const root=resolve(out),statePath=join(root,"workflow.json");
  if(resume){
    if(config)throw new Error("Resume uses the saved immutable configuration");
    if(!existsSync(statePath))throw new Error("No reconstruct workflow at --out");
  }else{
    if(!config)throw new Error("New reconstruction requires an input");
    config=normalizeConfig(config);createDir(root);
    writeJson(statePath,{schema:"omv.reconstruct-workflow.v1",engine:"0.5.0",config,createdAt:now(),updatedAt:now(),status:"pending",stages:{}} satisfies Workflow);
  }
  return withLock(root,async()=>{
    const state=json(statePath) as Workflow;
    if(state.schema!=="omv.reconstruct-workflow.v1"||state.engine!=="0.5.0")throw new Error("Unsupported workflow version; use a new output");
    const c=normalizeConfig(state.config);
    const save=()=>{state.updatedAt=now();writeJson(statePath,state);};
    async function stage(name:string,fn:(dir:string)=>Promise<StageOutput>){
      const old=state.stages[name];
      if(old?.status==="complete"){
        for(const [p,h] of Object.entries(old.files||{}))if(await hashFile(pathInside(root,p))!==h)throw new Error("Checkpoint artifact changed: "+p+"; use a new workflow");
        return old.result;
      }
      const attempt=(old?.attempt||0)+1,dir=createDir(join(root,"stages",name+"-"+attempt));
      const current:Stage={attempt,status:"running",dir:relative(root,dir),updatedAt:now()};
      state.stages[name]=current;save();
      console.error("[reconstruct] "+name+" attempt "+attempt);
      try{
        const output=await fn(dir),files:Record<string,string>={};
        for(const p of output.files){
          const rel=relative(root,p);files[rel]=await hashFile(pathInside(root,rel));
        }
        Object.assign(current,{status:"complete",result:output.result,files,updatedAt:now()});save();return output.result;
      }catch(e){Object.assign(current,{status:"failed",error:short(e),updatedAt:now()});save();throw e;}
    }
    try{
      state.status="running";delete state.error;delete state.result;save();
      const input=await stage("input",async(dir)=>{
        const job=c.job||join(dir,"job");
        if(!c.job)await buildJob({out:job,video:c.video,url:c.url,download:c.download,profile:c.profile,workers:c.workers});
        const j=loadJob(job);await verifySource(j);await verifyAnalysis(j);
        return {result:{job,sourceHash:j.sourceHash,analysisHash:j.analysisHash,irHash:await hashFile(join(job,"ir.json"))},files:[]};
      });
      const job:string=input.job,j=loadJob(job),ir=loadIR(job);
      await verifySource(j);await verifyAnalysis(j);
      if(j.sourceHash!==input.sourceHash||j.analysisHash!==input.analysisHash||await hashFile(join(job,"ir.json"))!==input.irHash)throw new Error("Input snapshot changed");
      const e=await stage("effects",async(dir)=>{
        const r=await analyzeEffects(job,join(dir,"analysis"),{rate:c.quality==="high"?24:12,maxSamples:c.quality==="high"?120:60});
        return {result:r.summary,files:[r.summary.path,join(dir,"analysis","summary.json")]};
      });
      const fx=await loadEffects(job,e.path),basis=draftBasis(ir,fx,c),native=nativeShotIds(basis),advanced:Record<string,AdvancedResult>={};
      // Conservative routing: native primitives first, then competing full-frame
      // advanced hypotheses only where primitive compilation didn't pass.
      if(c.quality==="high"){
        let used=0;
        for(const sc of basis.manifest.scenes){
          const s=ir.shots.find(x=>x.id===sc.id)!;
          if(native.has(s.id)||s.duration*ir.source.fps<8||sc.durationFrames/basis.manifest.composition.fps>60||used>=c.maxShots)continue;
          used++;
          advanced[s.id]=await stage("advanced-"+s.id,async(dir)=>{
            const result:AdvancedResult={},files:string[]=[];
            for(const mode of ["layers","particles","matte"] as const){
              // Do not attempt bounded procedural generation on >30-second scenes.
              if(mode!=="layers"&&sc.durationFrames/basis.manifest.composition.fps>30)continue;
              const p=join(dir,mode);
              await analyzeAdvanced(job,p,mode,{shot:s.id,rate:24,maxSamples:120,extract:mode==="layers"&&c.extractAssets});
              const a=await loadAdvanced(job,p,mode);
              result[mode]=p;files.push(join(p,"analysis.json"),join(p,"provenance.json"),...Object.keys(a.meta.assets||{}).map(n=>join(p,n)));
              if(a.meta.recipeHash)files.push(join(p,"recipe.json"));
            }
            return {result,files};
          });
        }
      }
      const graphResult=await stage("graph",async(dir)=>{
        const r=await buildGraph(job,e.path,advanced,join(dir,"graph"),c);
        const base=join(dir,"graph");
        return {result:r.summary,files:[r.summary.path,join(base,"summary.json"),...r.graph.nodes.filter(n=>n.asset).map(n=>join(base,n.asset!)),...r.graph.scenes.filter(s=>s.recipe).map(s=>join(base,s.recipe!))]};
      });
      const graphPath:string=graphResult.path,g=await verifyGraph(graphPath);
      if(g.sourceHash!==j.sourceHash||g.irHash!==input.irHash)throw new Error("Graph identity mismatch");
      let result:any={job,graph:graphPath,graphSummary:graphResult,project:null,video:null,qa:null,refinement:null};
      if(!c.planOnly){
        const p=await stage("export",async(dir)=>{
          const pd=join(dir,"project"),r=await exportGraph(graphPath,pd,{bridge:c.bridge,render:c.render});
          return {result:r,files:[r.project,join(pd,"project-report.json"),join(pd,"effect-graph.json"),join(pd,"timeline.otio"),join(pd,"reopened-sequence.json"),
            ...(r.video?[r.video]:[]),...g.nodes.filter(n=>n.asset).map(n=>join(pd,n.asset!)),...g.scenes.filter(s=>s.recipe).map(s=>join(pd,s.recipe!))]};
        });
        result.project=p.project;result.video=p.video;result.export={counts:p.counts,nativeKeyframes:p.nativeKeyframes,reopened:p.reopened,frames:p.frames};
        if(c.render&&c.autoRefine){
          const refineResult=await stage("refine",async(dir)=>{
            const pfx={...fx,shots:fx.shots.filter(s=>g.scenes.some(x=>x.id===s.id&&x.route==="native-primitives"))};
            if(!pfx.shots.length)return {result:{status:"unsupported-no-native-primitives",accepted:false},files:[]};
            const file=join(dir,"primitive-effects.json");writeJson(file,pfx);
            const before=join(dir,"before.json"),after=join(dir,"after.json");
            const measure=async(video:string,path:string)=>{
              await run(findPython(),[join(ROOT,"scripts/effect_qa.py"),j.source,video,file,path,"--split","holdout"],{timeout:600000});
              return json(path);
            };
            const valid=(q:any)=>q.measured_shots===q.total_shots&&q.measured_shots>0&&q.shots.every((s:any)=>s.sample_coverage===1)&&Number.isFinite(q.foreground_iou)&&Number.isFinite(q.foreground_mae);
            const initial=await measure(p.video,before);
            if(!valid(initial)||initial.foreground_iou>=.90)return {result:{status:valid(initial)?"already-above-threshold":"unsupported-holdout",accepted:false,initialIoU:initial.foreground_iou},files:[file,before]};
            const corrections=join(dir,"corrections.json");
            await run(findPython(),[join(ROOT,"scripts/calibrate.py"),j.source,p.video,file,corrections],{timeout:600000,log:join(dir,"calibrate.log")});
            const corrected=structuredClone(g);let changed=0;
            const clamp=(x:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,x));
            for(const x of json(corrections).corrections){
              const node=corrected.nodes.find(n=>n.id===x.layer&&n.role==="primitive"&&n.kind==="graphic"),l=node?.graphic;
              if(!l||!Array.isArray(l.size)||!/^#[0-9a-f]{6}$/i.test(l.color)||!Number.isFinite(x.sizeMultiplier)||!Array.isArray(x.deltaRgb)||x.deltaRgb.length!==3||!x.deltaRgb.every(Number.isFinite))continue;
              l.size=l.size.map((v:number)=>Math.max(.5,v*clamp(x.sizeMultiplier,.76,1.18)));
              l.color="#"+[1,3,5].map((n,k)=>clamp(Math.round(parseInt(l.color.slice(n,n+2),16)+clamp(x.deltaRgb[k],-18,18)),0,255).toString(16).padStart(2,"0")).join("");
              changed++;
            }
            if(!changed)return {result:{status:"no-supported-corrections",accepted:false,initialIoU:initial.foreground_iou},files:[file,before,corrections]};
            const gd=createDir(join(dir,"candidate-graph"));cpSync(resolve(graphPath,"..","assets"),join(gd,"assets"),{recursive:true});cpSync(resolve(graphPath,"..","recipes"),join(gd,"recipes"),{recursive:true});
            const gp=join(gd,"effect-graph.json");writeJson(gp,corrected);await verifyGraph(gp);
            const pd=join(dir,"candidate-project"),candidate=await exportGraph(gp,pd,{bridge:c.bridge,render:true}),q=await measure(candidate.video,after);
            const accepted=valid(q)&&q.foreground_iou>initial.foreground_iou+.001&&q.foreground_mae<=initial.foreground_mae+.002;
            return {result:{status:accepted?"accepted":"rejected",accepted,changed,initialIoU:initial.foreground_iou,candidateIoU:q.foreground_iou,initialMAE:initial.foreground_mae,candidateMAE:q.foreground_mae,
              graph:gp,project:candidate.project,video:candidate.video},files:[file,before,after,corrections,gp,candidate.project,candidate.video,join(pd,"project-report.json"),...corrected.nodes.filter(n=>n.asset).flatMap(n=>[join(gd,n.asset!),join(pd,n.asset!)]),...corrected.scenes.filter(s=>s.recipe).flatMap(s=>[join(gd,s.recipe!),join(pd,s.recipe!)])]};
          });
          result.refinement=refineResult;
          if(refineResult.accepted){result.graph=refineResult.graph;result.project=refineResult.project;result.video=refineResult.video;}
        }
        if(c.render){
          result.qa=await stage("qa",async(dir)=>{
            const path=join(dir,"qa.json");
            await run(findPython(),[join(ROOT,"scripts/graph_qa.py"),j.source,result.video,result.graph,join(job,"ir.json"),e.path,path],{timeout:20*60_000,log:join(dir,"qa.log")});
            const q=json(path);return {result:{path,...q.summary},files:[path]};
          });
        }
      }
      result.status=c.planOnly?"planned":!c.render?"saved":graphResult.routes.placeholder>0||graphResult.routes.matte>0||graphResult.routes.glow>0||!!ir.source.has_audio||ir.shots.length!==graphResult.scenes||!result.qa?.pixelGate||result.qa.routeMeasured!==result.qa.routeTotal?"partial-reconstruction":"rendered-candidate";
      result.workflow=root;result.note="A measured approximation, not the original editor project. A saved/rendered result is not proof of complete fidelity.";
      state.status=result.status;state.result=result;save();
      writeJson(join(root,"result.json"),result);
      return result;
    }catch(e){state.status="failed";state.error=short(e);save();throw e;}
  });
}
