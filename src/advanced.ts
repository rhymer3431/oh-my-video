import {existsSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {ROOT,createDir,filePath,pathInside,findPython,hashFile,json,run,writeJson} from "./common";
import {loadJob,verifySource,verifyAnalysis} from "./job";
import {loadIR,getShot} from "./ir";

export type AdvancedMode="layers"|"particles"|"matte";
export async function analyzeAdvanced(root:string,out:string,mode:AdvancedMode,opts:{shot:string;rate?:number;maxSamples?:number;extract?:boolean;signal?:AbortSignal}){
  const j=loadJob(root),s=getShot(loadIR(root),opts.shot);
  if(opts.extract&&mode!=="layers")throw new Error("Only layer analysis extracts source assets");
  await verifySource(j);await verifyAnalysis(j);
  const dir=createDir(out);
  await run(findPython(),[join(ROOT,mode==="matte"?"scripts/ink_matte.py":"scripts/layer_field.py"),mode==="matte"?"analyze":mode,j.source,String(s.start),String(s.end),dir,
    "--rate",String(opts.rate??24),"--max-samples",String(opts.maxSamples??120),...(opts.extract?["--extract-assets"]:[])],{log:join(dir,"analysis.log"),timeout:10*60_000,signal:opts.signal});
  const data=json(join(dir,"analysis.json")),assets:Record<string,string>={};
  if(mode==="layers"){
    for(const name of [data.plate_asset,...(data.tracks||[]).map((t:any)=>t.asset)].filter(Boolean)){
      assets[name]=await hashFile(pathInside(dir,name));
    }
  }
  const meta={schema:"omv.advanced.v1",mode,sourceHash:j.sourceHash,irHash:await hashFile(join(root,"ir.json")),
    shot:{id:s.id,start:s.start,end:s.end},analysisHash:await hashFile(join(dir,"analysis.json")),assets,
    sourceAssetExtraction:!!opts.extract,recipeHash:existsSync(join(dir,"recipe.json"))?await hashFile(join(dir,"recipe.json")):null};
  writeJson(join(dir,"provenance.json"),meta);
  return {path:dir,mode,shot:s.id,status:data.status,...(mode==="layers"?{
    tracks:data.tracks.length,staticPixelSupport:data.static_pixel_support,explainedFraction:data.foreground_explained_fraction??null,extractedAssets:Object.keys(assets).length
  }:mode==="particles"?{detectedCount:data.median_detected_count,velocityPairs:data.velocity_pairs,peakExplainedFraction:data.peak_explained_bright_fraction,recipe:data.recipe?join(dir,"recipe.json"):null}
  :{direction:data.direction,coverageChange:data.coverage_change,fieldFit:data.field_fit,recipe:data.recipe?join(dir,"recipe.json"):null})};
}
export async function loadAdvanced(root:string,dir:string,mode:AdvancedMode){
  const j=loadJob(root);await verifySource(j);await verifyAnalysis(j);
  const base=resolve(dir),m=json(join(base,"provenance.json")),path=join(base,"analysis.json");
  if(m.schema!=="omv.advanced.v1"||m.mode!==mode||m.sourceHash!==j.sourceHash||m.irHash!==await hashFile(join(root,"ir.json"))||m.analysisHash!==await hashFile(path))throw new Error("Analysis provenance mismatch");
  const shot=getShot(loadIR(root),m.shot.id);
  if(shot.start!==m.shot.start||shot.end!==m.shot.end)throw new Error("Analysis shot mismatch");
  const data=json(path);
  for(const [name,hash] of Object.entries(m.assets||{})){
    if(await hashFile(pathInside(base,name))!==hash)throw new Error("Modified extracted asset: "+name);
  }
  if(mode==="layers"&&data.plate_asset){
    const names=[data.plate_asset,...data.tracks.map((t:any)=>t.asset)].filter(Boolean);
    if(!m.sourceAssetExtraction||names.some((n:string)=>!Object.hasOwn(m.assets,n)))throw new Error("Unverified extracted asset");
  }
  return {base,meta:m,shot,data,job:j};
}
function bridgePath(path?:string){return resolve(path||process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge"))}
export async function layerProject(root:string,analysis:string,out:string,opts:{render?:boolean;bridge?:string;fps?:number}={}){
  const a=await loadAdvanced(root,analysis,"layers"),fps=opts.fps||Math.round(loadIR(root).source.fps);
  if(a.data.status!=="separated-candidate"||!a.meta.sourceAssetExtraction)throw new Error("Accepted extraction required; rerun layers with --extract-assets");
  const dir=createDir(out);
  await run(findPython(),[join(ROOT,"scripts/layer_project.py"),"sprites",a.base,dir,"--bridge",bridgePath(opts.bridge),"--fps",String(fps),
    "--start",String(a.shot.start),"--end",String(a.shot.end),...(opts.render?["--render"]:[])],{log:join(dir,"project.log"),timeout:20*60_000});
  return json(join(dir,"project-report.json"));
}
export async function renderParticles(recipe:string,out:string,opts:{width:number;height:number;fps:number;duration:number;project?:boolean;render?:boolean;bridge?:string;blend?:string}){
  const r=filePath(recipe),dir=createDir(out);
  await run(findPython(),[join(ROOT,"scripts/layer_field.py"),"render",r,dir,"--width",String(opts.width),"--height",String(opts.height),"--fps",String(opts.fps),"--duration",String(opts.duration)],
    {log:join(dir,"render.log"),timeout:20*60_000});
  const result=json(join(dir,"render.json"));writeJson(join(dir,"recipe.json"),json(r));
  if(!opts.project)return {...result,path:dir};
  const pd=createDir(join(dir,"filmcraft"));
  await run(findPython(),[join(ROOT,"scripts/layer_project.py"),"glow",dir,pd,"--bridge",bridgePath(opts.bridge),"--fps",String(opts.fps),"--end",String(opts.duration),
    "--width",String(opts.width),"--height",String(opts.height),"--recipe",join(dir,"recipe.json"),"--blend",opts.blend||"normal",...(opts.render?["--render"]:[])],{log:join(pd,"project.log"),timeout:20*60_000});
  return {...result,path:dir,project:json(join(pd,"project-report.json"))};
}
export async function particleQA(root:string,shotId:string,candidate:string,out:string){
  const j=loadJob(root),shot=getShot(loadIR(root),shotId);await verifySource(j);await verifyAnalysis(j);
  const file=filePath(candidate),dir=createDir(out),path=join(dir,"qa.json");
  await run(findPython(),[join(ROOT,"scripts/layer_field.py"),"particle-qa",j.source,file,String(shot.start),String(shot.end),path],{log:join(dir,"qa.log"),timeout:10*60_000});
  const q=json(path);return {path,status:q.status,...Object.fromEntries(Object.entries(q).filter(([k])=>!["reference","candidate","status"].includes(k)))};
}
export async function layerQA(root:string,analysis:string,candidate:string,out:string,threshold=.85){
  const a=await loadAdvanced(root,analysis,"layers");
  if(a.data.status!=="separated-candidate"||!a.data.plate_asset)throw new Error("Verified extracted plate required");
  const dir=createDir(out),path=join(dir,"qa.json");
  await run(findPython(),[join(ROOT,"scripts/layer_field.py"),"layer-qa",a.job.source,filePath(candidate),pathInside(a.base,a.data.plate_asset),String(a.shot.start),String(a.shot.end),path],{log:join(dir,"qa.log"),timeout:10*60_000});
  const q=json(path),passed=q.status==="measured"&&q.sample_coverage===1&&q.duration_error_s<=.1&&q.iou>=threshold;
  const summary={path,passed,threshold,...Object.fromEntries(Object.entries(q).filter(([k])=>k!=="frames"))};writeJson(join(dir,"summary.json"),summary);return summary;
}
export async function renderMatte(recipe:string,out:string,opts:{width:number;height:number;fps:number;duration:number;project?:boolean;render?:boolean;bridge?:string;background?:string}){
  const r=filePath(recipe),background=opts.background?filePath(opts.background):undefined,dir=createDir(out);
  await run(findPython(),[join(ROOT,"scripts/ink_matte.py"),"render",r,dir,"--width",String(opts.width),"--height",String(opts.height),"--fps",String(opts.fps),"--duration",String(opts.duration),...(background?["--background",background]:[])],
    {log:join(dir,"render.log"),timeout:20*60_000});
  const result=json(join(dir,"render.json"));writeJson(join(dir,"recipe.json"),json(r));
  const summary={path:dir,frames:result.frames,fps:result.fps,size:result.size,alpha_media:result.alpha_media,preview:result.preview,coverage_mae:result.coverage_mae,note:result.note};
  if(!opts.project)return summary;
  const pd=createDir(join(dir,"filmcraft"));
  await run(findPython(),[join(ROOT,"scripts/layer_project.py"),"matte",dir,pd,"--bridge",bridgePath(opts.bridge),"--fps",String(opts.fps),"--end",String(opts.duration),
    "--width",String(opts.width),"--height",String(opts.height),"--recipe",join(dir,"recipe.json"),...(opts.render?["--render"]:[])],{log:join(pd,"project.log"),timeout:20*60_000});
  return {...summary,project:json(join(pd,"project-report.json"))};
}

