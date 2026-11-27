import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import { join,resolve } from "node:path";
import { ROOT,findPython,findRea,run,withLock,json,createDir,filePath,writeJson } from "./common";
import { buildJob,loadJob,status,verifySource,verifyAnalysis } from "./job";
import { context,loadIR,schedule } from "./ir";
import { measure,validROI } from "./evidence";
import { evaluate,iterate,defaults,type EvalOptions } from "./evaluation";
import { draft } from "./reconstruction";
import { indexMemory,searchMemory } from "./memory";
import { analyzeEffects,loadEffects } from "./effects";
import { retarget } from "./retarget";
import { refine } from "./refine";
import { analyzeAdvanced,layerProject,renderParticles,particleQA,renderMatte,layerQA } from "./advanced";
import { YOUTUBE_DEFAULTS } from "./youtube";
import { reconstruct,workflowStatus } from "./workflow";

const HELP = `oh-my-video v0.5.0 | rea-video × OMP Agent Core
Usage: ./omv <command> [options]

  doctor
  analyze --video PATH|--url YOUTUBE_URL --out DIR [--profile fast|full] [--workers 2]
          [--effects] [--vlm --allow-remote]
          [--max-height 1080 --max-duration 3600 --max-size-mb 2048] (YouTube only)
  import --analysis DIR --out DIR [--video PATH]
  reconstruct --job DIR|--video PATH|--url YOUTUBE_URL --out DIR
              [--quality fast|high --profile fast|full --workers 2 --max-shots N]
              [--extract-assets --fps N --font NAME --bridge PATH --editor filmcraft]
              [--plan-only|--no-render] [--auto-refine]
              [--max-height 1080 --max-duration 3600 --max-size-mb 2048]
  reconstruct --out DIR --resume
  status --job DIR
  inspect --job DIR [--level global|timeline|shot|evidence] [--shot shot_001]
  schedule --job DIR [--max-shots 8]
  measure --job DIR --shot ID [--frames 5] [--roi x,y,w,h]
  effects --job DIR --out DIR [--shot ID] [--rate 24 --max-samples 120 --max-regions 5]
  effects-qa --job DIR --effects PATH --candidate PATH --out DIR [--max-samples 120 --threshold .85]
  retarget --job DIR --effects PATH --manifest PATH --shot ID --region ID --layer ID --out DIR
  refine --job DIR --effects PATH --draft DIR --out DIR [--rounds 2 --threshold .85]
  layers --job DIR --shot ID --out DIR [--rate 24 --max-samples 120 --extract-assets]
  layer-project --job DIR --analysis DIR --out DIR [--fps N --render]
  layers-qa --job DIR --analysis DIR --candidate PATH --out DIR [--threshold .85]
  particles --job DIR --shot ID --out DIR [--rate 24 --max-samples 120]
  particles-render --recipe PATH --out DIR [--width 640 --height 360 --fps 30 --duration 3]
                   [--project --render --blend normal|screen|add]
  particles-qa --job DIR --shot ID --candidate PATH --out DIR
  matte --job DIR --shot ID --out DIR [--rate 24 --max-samples 120]
  matte-render --recipe PATH --out DIR [--width 640 --height 360 --fps 30 --duration 3]
               [--background IMAGE --project --render]
  models --provider PROVIDER
  review --job DIR --provider PROVIDER --model MODEL [--vision-provider PROVIDER --vision-model MODEL]
         [--base-url URL --image] [--vision-base-url URL --vision-image]
         [--max-shots 8 --workers 2 --calls 5 --frames 5] [--retry] [--allow-remote]
  draft --job DIR --out DIR [--effects PATH --min-coverage .70] [--font NAME --fps N] [--bridge PATH] [--render]
  compare --job DIR --candidate PATH --out DIR [--mode pixel|style]
          [--threshold .92 --duration-tolerance .1 --samples 5 --timing-tolerance .15 --profile fast|full]
  iterate --job DIR --out DIR --renderer EXECUTABLE [--manifest PATH --rounds 3] [compare options]
  memory-index --job DIR --store PATH
  memory-search --store PATH --query TEXT [--limit 10]

All output directories must be new except reconstruct --resume; source videos/analyses are never overwritten.
Default analysis is offline/fast. Remote VLM or model review requires explicit --allow-remote.
YouTube URL acquisition requires network and yt-dlp in OMV_PYTHON. Only single authorized VODs.
The download limits are video height in pixels, duration in seconds, and media size in MiB.
For models set provider API-key env vars or OMV_API_KEY / OMV_VISION_API_KEY.
For local OpenAI-compatible model use --base-url http://127.0.0.1:8000/v1 --image.
REA_VIDEO_BIN, OMV_PYTHON, OMV_BRIDGE override sibling tools.
`;
const strings=(...keys:string[])=>Object.fromEntries(keys.map(k=>[k,{type:"string" as const}]));
const bools=(...keys:string[])=>Object.fromEntries(keys.map(k=>[k,{type:"boolean" as const}]));
const required=(v:any,k:string)=>{if(typeof v[k]!=="string"||!v[k])throw new Error("--"+k+" required");return v[k] as string;};
const num=(v:any,k:string,def:number,min:number,max:number,integer=false)=>{
  if(v[k]===undefined)return def;const n=Number(v[k]);
  if(!v[k].trim()||!Number.isFinite(n)||n<min||n>max||(integer&&!Number.isInteger(n)))throw new Error("--"+k+" must be "+min+".."+max+(integer?" (integer)":""));
  return n;
};
const choice=<T extends string>(v:any,k:string,def:T,values:readonly T[]):T=>{
  const x=v[k]??def;if(!values.includes(x))throw new Error("--"+k+" must be one of "+values.join(", "));return x;
};
const parse=(args:string[],options:any)=>parseArgs({args,options,strict:true,allowPositionals:false}).values as Record<string,any>;
const emit=(v:any)=>console.log(JSON.stringify(v,null,2));
const job=(v:any)=>resolve(required(v,"job"));
const profile=(v:any)=>choice(v,"profile","fast" as "fast"|"full",["fast","full"] as const);
const evalKeys=strings("mode","threshold","duration-tolerance","samples","timing-tolerance","profile","workers");
const evalOpts=(v:any):EvalOptions=>({
  mode:choice(v,"mode","pixel" as "pixel"|"style",["pixel","style"] as const),
  threshold:num(v,"threshold",defaults.threshold,0,1),durationTolerance:num(v,"duration-tolerance",defaults.durationTolerance,0,10),
  samples:num(v,"samples",defaults.samples,2,20,true),timingTolerance:num(v,"timing-tolerance",defaults.timingTolerance,0,5),
  profile:profile(v),workers:num(v,"workers",2,1,8,true)
});
async function doctor(){
  const checks:Record<string,any>={runtime:"Bun "+Bun.version,project:ROOT};
  for(const [name,cmd,args] of [
    ["rea-video",findRea(),["--lang","en","--help"]],
    ["python",findPython(),["-c","import cv2,numpy; print('OpenCV',cv2.__version__,'NumPy',numpy.__version__)"]],
    ["ffmpeg","ffmpeg",["-version"]],
    ["ffprobe","ffprobe",["-version"]]
  ] as [string,string,string[]][]){
    try{const r=await run(cmd,args,{timeout:15000});checks[name]={ok:true,command:cmd,info:r.stdout.split("\n")[0]};}
    catch(e){checks[name]={ok:false,command:cmd,error:String(e)};}
  }
  try{const omp=await import("./omp");checks.omp={ok:true,version:omp.RUNTIME};}
  catch(e){checks.omp={ok:false,error:String(e)};}
  try{const r=await run(findPython(),["-m","yt_dlp","--version"],{timeout:15000});checks.youtube={ok:true,optional:true,version:r.stdout.trim()};}
  catch(e){checks.youtube={ok:false,optional:true,error:"Install yt-dlp[default] in OMV_PYTHON to enable YouTube URLs"};}
  const bridge=process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge");
  checks.bridge={ok:existsSync(join(bridge,"node_modules/.bin/tsx")),path:bridge};
  emit(checks);
  if(Object.entries(checks).some(([k,v])=>k!=="bridge"&&!v?.optional&&v?.ok===false))process.exitCode=1;
}
async function main(){
  const [command,...args]=process.argv.slice(2);
  if(!command||["-h","--help","help"].includes(command)){console.log(HELP);return;}
  if(command==="doctor"){parse(args,{});await doctor();return;}
  if(command==="reconstruct"){
    const v=parse(args,{...strings("job","video","url","out","quality","profile","workers","max-shots","fps","font","bridge","editor","max-height","max-duration","max-size-mb"),...bools("extract-assets","plan-only","no-render","auto-refine","resume")});
    const out=required(v,"out");
    if(v.resume){
      if(Object.keys(v).some(k=>!["resume","out"].includes(k)))throw new Error("--resume uses saved options; pass only --out");
      emit(await reconstruct(out,undefined,true));return;
    }
    if([v.job,v.video,v.url].filter(x=>x!==undefined).length!==1||[v.job,v.video,v.url].some(x=>x!==undefined&&!x.trim()))throw new Error("Choose exactly one nonempty --job, --video or --url");
    const url=v.url||(typeof v.video==="string"&&/^https?:\/\//i.test(v.video.trim())?v.video:undefined);
    if(!url&&["max-height","max-duration","max-size-mb"].some(k=>v[k]!==undefined))throw new Error("Download limits are for YouTube URLs only");
    if(v["plan-only"]&&v["no-render"])throw new Error("Choose --plan-only or --no-render");
    choice(v,"editor","filmcraft",["filmcraft"] as const);
    const r=await reconstruct(out,{job:v.job,video:url?undefined:v.video,url,download:url?{maxHeight:num(v,"max-height",YOUTUBE_DEFAULTS.maxHeight,144,2160,true),
      maxDuration:num(v,"max-duration",YOUTUBE_DEFAULTS.maxDuration,1,14400,true),maxSizeMb:num(v,"max-size-mb",YOUTUBE_DEFAULTS.maxSizeMb,1,16384,true)}:undefined,
      profile:profile(v),quality:choice(v,"quality","high",["fast","high"] as const),workers:num(v,"workers",2,1,8,true),maxShots:num(v,"max-shots",10000,0,10000,true),
      fps:v.fps?num(v,"fps",30,1,60,true):undefined,font:v.font,bridge:v.bridge,extractAssets:!!v["extract-assets"],planOnly:!!v["plan-only"],
      render:!v["plan-only"]&&!v["no-render"],autoRefine:!!v["auto-refine"]});
    emit(r);return;
  }
  if(command==="analyze"||command==="import"){
    const v=parse(args,{...strings("video","url","out","analysis","profile","workers","max-height","max-duration","max-size-mb"),...bools("vlm","allow-remote","effects")});
    if(command==="analyze"&&v.analysis)throw new Error("Use import for existing analysis");
    if(command==="import")required(v,"analysis");
    if(v.vlm&&!v["allow-remote"])throw new Error("VLM may send video data to remote provider; pass --allow-remote explicitly");
    if(v.url!==undefined&&v.video!==undefined)throw new Error("Choose either --url or --video");
    if(v.url!==undefined&&!v.url.trim())throw new Error("--url cannot be empty");
    const url=v.url||(typeof v.video==="string"&&/^https?:\/\//i.test(v.video.trim())?v.video:undefined);
    if(command==="import"&&url)throw new Error("Use analyze for YouTube URLs");
    if(!url&&["max-height","max-duration","max-size-mb"].some(k=>v[k]!==undefined))throw new Error("Download limits are for YouTube URLs only");
    const out=required(v,"out");
    const built=await buildJob({out,video:url?undefined:v.video,url,
      download:url?{maxHeight:num(v,"max-height",YOUTUBE_DEFAULTS.maxHeight,144,2160,true),
      maxDuration:num(v,"max-duration",YOUTUBE_DEFAULTS.maxDuration,1,14400,true),
      maxSizeMb:num(v,"max-size-mb",YOUTUBE_DEFAULTS.maxSizeMb,1,16384,true)}:undefined,
      analysis:command==="import"?v.analysis:undefined,profile:profile(v),workers:num(v,"workers",2,1,8,true),vlm:v.vlm});
    if(v.effects){
      try{
        const r=await analyzeEffects(built.root,join(built.root,"effects"));
        emit({...built,effects:r.summary});if(r.summary.failed.length)process.exitCode=2;return;
      }catch(e){
        writeJson(join(built.root,"effects-failure.json"),{phase:"effects",error:String(e)});
        throw new Error("Base analysis saved at "+built.root+"; optional effects analysis failed: "+String(e));
      }
    }
    emit(built);return;
  }
  if(command==="status"){
    const v=parse(args,strings("job")),root=job(v);emit(existsSync(join(root,"workflow.json"))?workflowStatus(root):status(root));return;
  }
  if(command==="inspect"){
    const v=parse(args,strings("job","shot","level"));
    emit(context(loadIR(job(v)),choice(v,"level","global" as "global"|"timeline"|"shot"|"evidence",["global","timeline","shot","evidence"] as const),v.shot));return;
  }
  if(command==="schedule"){
    const v=parse(args,strings("job","max-shots"));const root=job(v),p=join(root,"reviews.json"),r=existsSync(p)?json(p):{};
    emit(schedule(loadIR(root),new Set(Object.keys(r).filter(k=>r[k].status==="accepted")),num(v,"max-shots",8,1,10000,true)));return;
  }
  if(command==="measure"){
    const v=parse(args,strings("job","shot","frames","roi"));const root=job(v);
    const roi=v.roi?validROI(v.roi.split(",").map(Number)):undefined;
    emit(await withLock(root,()=>measure(root,required(v,"shot"),num(v,"frames",5,1,8,true),false,undefined,roi)));return;
  }
  if(command==="models"){
    const v=parse(args,strings("provider"));const {modelList}=await import("./omp");emit(modelList(required(v,"provider")));return;
  }
  if(command==="effects"){
    const v=parse(args,strings("job","out","shot","rate","max-samples","max-regions"));
    const r=await analyzeEffects(job(v),required(v,"out"),{shot:v.shot,rate:num(v,"rate",24,2,60),maxSamples:num(v,"max-samples",120,8,240,true),maxRegions:num(v,"max-regions",5,1,8,true)});
    emit(r.summary);if(r.summary.failed.length)process.exitCode=2;return;
  }
  if(command==="layers"||command==="particles"||command==="matte"){
    const v=parse(args,{...strings("job","shot","out","rate","max-samples"),...bools("extract-assets")});
    const r=await analyzeAdvanced(job(v),required(v,"out"),command,{shot:required(v,"shot"),rate:num(v,"rate",24,2,60),maxSamples:num(v,"max-samples",120,8,180,true),extract:v["extract-assets"]});
    emit(r);return;
  }
  if(command==="layer-project"){
    const v=parse(args,{...strings("job","analysis","out","fps","bridge"),...bools("render")});
    emit(await layerProject(job(v),required(v,"analysis"),required(v,"out"),{fps:v.fps?num(v,"fps",30,1,60,true):undefined,render:v.render,bridge:v.bridge}));return;
  }
  if(command==="layers-qa"){
    const v=parse(args,strings("job","analysis","candidate","out","threshold"));
    const r=await layerQA(job(v),required(v,"analysis"),required(v,"candidate"),required(v,"out"),num(v,"threshold",.85,0,1));emit(r);if(!r.passed)process.exitCode=2;return;
  }
  if(command==="particles-render"){
    const v=parse(args,{...strings("recipe","out","width","height","fps","duration","bridge","blend"),...bools("project","render")});
    if(v.render&&!v.project)throw new Error("--render requires --project (procedural preview already generated)");
    if(v.blend&&!v.project)throw new Error("--blend applies to FilmCraft project only");
    emit(await renderParticles(required(v,"recipe"),required(v,"out"),{width:num(v,"width",640,64,1920,true),height:num(v,"height",360,64,1080,true),fps:num(v,"fps",30,1,60,true),duration:num(v,"duration",3,.1,30),project:v.project,render:v.render,bridge:v.bridge,blend:choice(v,"blend","normal",["normal","screen","add"] as const)}));return;
  }
  if(command==="particles-qa"){
    const v=parse(args,strings("job","shot","candidate","out"));
    const r=await particleQA(job(v),required(v,"shot"),required(v,"candidate"),required(v,"out"));emit(r);if(r.status!=="measured")process.exitCode=2;return;
  }
  if(command==="matte-render"){
    const v=parse(args,{...strings("recipe","out","width","height","fps","duration","bridge","background"),...bools("project","render")});
    if(v.render&&!v.project)throw new Error("--render requires --project");
    emit(await renderMatte(required(v,"recipe"),required(v,"out"),{width:num(v,"width",640,64,1920,true),height:num(v,"height",360,64,1080,true),fps:num(v,"fps",30,1,60,true),duration:num(v,"duration",3,.1,30),project:v.project,render:v.render,bridge:v.bridge,background:v.background}));return;
  }
  if(command==="effects-qa"){
    const v=parse(args,strings("job","effects","candidate","out","max-samples","threshold"));
    const root=job(v),j=loadJob(root),input=filePath(required(v,"effects")),candidate=filePath(required(v,"candidate"));
    await verifySource(j);await verifyAnalysis(j);await loadEffects(root,input);
    const dir=createDir(required(v,"out")),path=join(dir,"effects-qa.json");
    await run(findPython(),[join(ROOT,"scripts/effect_qa.py"),j.source,candidate,input,path,"--max-samples",String(num(v,"max-samples",120,8,240,true))],{log:join(dir,"qa.log"),timeout:15*60_000});
    const result=json(path),threshold=num(v,"threshold",.85,0,1);
    const pass=result.measured_shots===result.total_shots&&result.measured_shots>0&&result.shots.every((s:any)=>s.sample_coverage===1&&s.foreground_iou>=threshold);
    const summary={path,passed:pass,threshold,measuredShots:result.measured_shots,totalShots:result.total_shots,foregroundIoU:result.foreground_iou,foregroundMAE:result.foreground_mae,ssim:result.ssim};
    writeJson(join(dir,"summary.json"),summary);emit(summary);if(!pass)process.exitCode=2;return;
  }
  if(command==="retarget"){
    const v=parse(args,strings("job","effects","manifest","shot","region","layer","out","bridge"));
    emit(await retarget(job(v),{effects:required(v,"effects"),manifest:required(v,"manifest"),shot:required(v,"shot"),region:required(v,"region"),layer:required(v,"layer"),out:required(v,"out"),bridge:v.bridge}));return;
  }
  if(command==="refine"){
    const v=parse(args,strings("job","effects","draft","out","rounds","threshold","bridge"));
    const r=await refine(job(v),{effects:required(v,"effects"),draft:required(v,"draft"),out:required(v,"out"),rounds:num(v,"rounds",2,1,3,true),threshold:num(v,"threshold",.85,0,1),bridge:v.bridge});
    emit(r);if(r.status!=="passed")process.exitCode=2;return;
  }
  if(command==="review"){
    const v=parse(args,{...strings("job","provider","model","base-url","context-window","vision-provider","vision-model","vision-base-url","vision-context-window","max-shots","workers","calls","frames"),...bools("image","vision-image","retry","allow-remote")});
    const {runReview}=await import("./omp");
    const vision=v["vision-model"]?{provider:v["vision-provider"]||required(v,"provider"),model:v["vision-model"],baseUrl:v["vision-base-url"],image:v["vision-image"],contextWindow:num(v,"vision-context-window",32768,4096,1_000_000,true)}:undefined;
    if(!vision&&(v["vision-provider"]||v["vision-base-url"]||v["vision-image"]))throw new Error("--vision-model required for second model");
    emit(await runReview(job(v),{
      primary:{provider:required(v,"provider"),model:required(v,"model"),baseUrl:v["base-url"],image:v.image,contextWindow:num(v,"context-window",32768,4096,1_000_000,true)},vision,
      maxShots:num(v,"max-shots",8,1,10000,true),workers:num(v,"workers",2,1,8,true),calls:num(v,"calls",5,1,10,true),frames:num(v,"frames",5,1,8,true),
      retry:v.retry,allowRemote:!!v["allow-remote"]}));return;
  }
  if(command==="draft"){
    const v=parse(args,{...strings("job","out","bridge","font","fps","effects","min-coverage"),...bools("render")});const root=job(v);
    await verifyAnalysis(loadJob(root));
    emit(await draft(root,required(v,"out"),{bridge:v.bridge,font:v.font,fps:v.fps?num(v,"fps",30,1,120,true):undefined,render:v.render,effects:v.effects,minCoverage:num(v,"min-coverage",.70,0,1)}));return;
  }
  if(command==="compare"){
    const v=parse(args,{...strings("job","candidate","out"),...evalKeys});
    const r=await evaluate(job(v),required(v,"candidate"),required(v,"out"),evalOpts(v));emit(r);if(!r.passed)process.exitCode=2;return;
  }
  if(command==="iterate"){
    const v=parse(args,{...strings("job","out","renderer","manifest","rounds"),...evalKeys});
    const r=await iterate(job(v),required(v,"out"),{renderer:required(v,"renderer"),manifest:v.manifest,rounds:num(v,"rounds",3,1,5,true),eval:evalOpts(v)});
    emit(r);if(r.status!=="passed")process.exitCode=2;return;
  }
  if(command==="memory-index"){
    const v=parse(args,strings("job","store"));emit(await indexMemory(job(v),required(v,"store")));return;
  }
  if(command==="memory-search"){
    const v=parse(args,strings("store","query","limit"));emit(searchMemory(required(v,"store"),required(v,"query"),num(v,"limit",10,1,1000,true)));return;
  }
  throw new Error("Unknown command "+command+"; run ./omv help");
}
main().catch(e=>{console.error("oh-my-video: "+(e instanceof Error?e.message:String(e)));process.exitCode=1;});

