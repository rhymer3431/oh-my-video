import { existsSync, mkdirSync, copyFileSync, realpathSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname, basename, isAbsolute } from "node:path";
import { createDir, filePath, findRea, hashFile, hashHead, json, now, pathInside, run, writeJson } from "./common";
import { normalize, loadIR, schedule } from "./ir";
import {downloadYoutube,parseYoutubeUrl,downloadOptions,type DownloadOptions,type YoutubeOrigin} from "./youtube";

export type Job = {schema:"omv.job.v1";source:string;sourceHash:string;analysis:string;analysisHash:string;createdAt:string;updatedAt:string;phase:string;profile:string;error?:string;sourceOrigin?:YoutubeOrigin};
export function loadJob(root:string):Job {
  const j=json(join(root,"job.json"));
  if(j.schema!=="omv.job.v1"||!j.sourceHash)throw new Error("Invalid or incomplete job");
  return j;
}
export function updateJob(root:string,change:Partial<Job>){
  const value={...loadJob(root),...change,updatedAt:now()};writeJson(join(root,"job.json"),value);return value;
}
export async function verifySource(j:Job){
  const p=filePath(j.source);
  if(await hashFile(p)!==j.sourceHash)throw new Error("Source video changed; create a new job");
  return p;
}
export async function verifyAnalysis(j:Job){
  if(await hashFile(join(j.analysis,"breakdown.json"))!==j.analysisHash)throw new Error("Analysis snapshot changed; create a new job");
}
export const reaArgs=(video:string,out:string,profile:string,workers:number,vlm=false)=>[
  "--lang","en","decompose",video,"-o",out,vlm?"--vlm":"--no-vlm","--workers",String(workers),
  ...(profile==="fast"?["--no-ocr","--no-asr","--no-speakers","--no-stems","--no-packaging","--no-survey","--no-moments"]:["--ocr-lang","ko"])
];
export async function buildJob(args:{out:string;video?:string;url?:string;download?:DownloadOptions;analysis?:string;profile?:string;workers?:number;vlm?:boolean}){
  if(args.url&&(args.video||args.analysis))throw new Error("YouTube URL cannot be combined with a local video or imported analysis");
  if(args.url){parseYoutubeUrl(args.url);downloadOptions(args.download);}
  const root=createDir(args.out);
  const profile=args.analysis?"import":args.profile||"fast";
  let analysis="",source="",sourceHash:string|undefined,sourceOrigin:YoutubeOrigin|undefined;
  let phase=args.url?"download":"analyze";
  try {
    if(args.analysis){
      const imported=realpathSync(resolve(args.analysis));
      const b=json(join(imported,"breakdown.json"));
      if(args.video)source=filePath(args.video);
      else {
        const candidates=[b.source?.path,b.source?.filename].filter((v:any)=>typeof v==="string");
        for(const c of candidates){
          const candidates2=isAbsolute(c)?[c]:[join(imported,c),join(dirname(imported),c),join(dirname(dirname(imported)),c),resolve(c)];
          const found=candidates2.find(p=>existsSync(p)&&statSync(p).isFile());
          if(found){source=filePath(found);break;}
        }
        if(!source)throw new Error("Source not found; provide --video");
      }
      if(b.source?.sha256_head&&hashHead(source)!==b.source.sha256_head)throw new Error("Source does not match imported breakdown");
      // Snapshot metadata and safe review assets. Never mutate existing rea-video output.
      analysis=join(root,"analysis");mkdirSync(analysis);
      for(const name of ["breakdown.json","review_tasks.json","VIDEO.md","report.html"]){
        if(existsSync(join(imported,name)))copyFileSync(pathInside(imported,name),join(analysis,name));
      }
      for(const name of ["shots","frames","packaging","video"]){
        const visit=(sub:string)=>{
          const p=pathInside(imported,sub);
          const st=statSync(p);
          if(st.isDirectory()){mkdirSync(join(analysis,sub),{recursive:true});for(const ent of readdirSync(p,{withFileTypes:true}))if(!ent.isSymbolicLink())visit(join(sub,ent.name));}
          else if(st.isFile()&&/\.(jpg|jpeg|png|webp|json|md|srt|ass)$/i.test(sub))copyFileSync(p,join(analysis,sub));
        };
        if(existsSync(join(imported,name)))visit(name);
      }
    }else{
      if(args.url){
        const acquired=await downloadYoutube(root,args.url,args.download);
        source=acquired.source;sourceHash=acquired.sourceHash;sourceOrigin=acquired.origin;
      }else{
        if(!args.video)throw new Error("--video or --url required");
        source=filePath(args.video);
      }
      phase="analyze";analysis=join(root,"analysis");
      await run(findRea(),reaArgs(source,analysis,profile,args.workers||2,args.vlm),{log:join(root,"logs","decompose.log")});
    }
    const breakdown=json(join(analysis,"breakdown.json"));
    const profilePath=join(root,"edit-style.json");
    await run(findRea(),["edit-style",analysis,"-o",profilePath],{log:join(root,"logs","edit-style.log")});
    const reviewTasks=existsSync(join(analysis,"review_tasks.json"))?json(join(analysis,"review_tasks.json")):{};
    const ir=normalize(breakdown,json(profilePath),reviewTasks,analysis);
    const actualHash=await hashFile(source);
    if(sourceHash&&sourceHash!==actualHash)throw new Error("Downloaded source changed during analysis");
    const j:Job={schema:"omv.job.v1",source,sourceHash:actualHash,analysis,analysisHash:await hashFile(join(analysis,"breakdown.json")),createdAt:now(),updatedAt:now(),phase:"analyzed",profile,...(sourceOrigin?{sourceOrigin}:{})};
    writeJson(join(root,"ir.json"),ir);writeJson(join(root,"schedule.json"),schedule(ir,new Set(),ir.shots.length));writeJson(join(root,"job.json"),j);
    return {root,shots:ir.shots.length,duration:ir.source.duration,profile,warnings:ir.warnings,...(sourceOrigin?{source,sourceOrigin}:{})};
  }catch(e){writeJson(join(root,"failure.json"),{phase,error:String(e),at:now(),...(source?{source}:{})});throw e;}
}
export function status(root:string){
  if(!existsSync(join(root,"job.json"))&&existsSync(join(root,"failure.json")))return {status:"failed",...json(join(root,"failure.json"))};
  const job=loadJob(root),ir=loadIR(root),reviews=existsSync(join(root,"reviews.json"))?json(join(root,"reviews.json")):{};
  return {phase:job.phase,source:job.source,profile:job.profile,shots:ir.shots.length,duration:ir.source.duration,reviewed:Object.keys(reviews).filter(k=>reviews[k].status==="accepted").length,warnings:ir.warnings,...(job.sourceOrigin?{sourceOrigin:job.sourceOrigin}:{})};
}

