import {join,resolve} from "node:path";
import {existsSync,mkdirSync} from "node:fs";
import {ROOT,createDir,filePath,findPython,json,run,writeJson,clamp} from "./common";
import {loadJob,verifySource,verifyAnalysis} from "./job";
import {loadEffects} from "./effects";

export async function refine(root:string,opts:{effects:string;draft:string;out:string;rounds:number;threshold:number;bridge?:string}){
  const j=loadJob(root);await verifySource(j);await verifyAnalysis(j);
  const effects=filePath(opts.effects);await loadEffects(root,effects);
  const original=resolve(opts.draft),sourceManifest=filePath(join(original,"manifest.json"));
  const initialVideo=filePath(join(original,"render","filmcraft-original.mp4"));
  let bestManifest=json(sourceManifest);
  if(bestManifest.layers.some((l:any)=>!["text","rectangle","ellipse"].includes(l.type))||!bestManifest.layers.some((l:any)=>l.id.startsWith("fx_")))
    throw new Error("Refine supports native primitive-only drafts with observed fx layers");
  const dir=createDir(opts.out),bridge=resolve(opts.bridge||process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge"));
  async function qa(candidate:string,target:string,split:"all"|"holdout"){
    await run(findPython(),[join(ROOT,"scripts/effect_qa.py"),j.source,candidate,effects,target,"--split",split],{timeout:10*60_000});
    const q=json(target);
    return {iou:q.foreground_iou,mae:q.foreground_mae,ssim:q.ssim,valid:q.measured_shots===q.total_shots&&q.measured_shots>0&&q.shots.every((s:any)=>s.sample_coverage===1),path:target};
  }
  const base=await qa(initialVideo,join(dir,"initial-holdout.json"),"holdout");
  if(!base.valid||typeof base.iou!=="number")throw new Error("No complete supported holdout evaluation");
  let best={round:0,video:initialVideo,manifest:sourceManifest,...base};
  const attempts:any[]=[];
  for(let i=1;i<=opts.rounds&&best.iou<opts.threshold;i++){
    const rdir=createDir(join(dir,"round-"+i)),corrPath=join(rdir,"corrections.json");
    await run(findPython(),[join(ROOT,"scripts/calibrate.py"),j.source,best.video,effects,corrPath],{log:join(rdir,"calibrate.log"),timeout:10*60_000});
    const corr=json(corrPath),candidate=structuredClone(bestManifest);let adjusted=0;
    for(const c of corr.corrections){
      const l=candidate.layers.find((l:any)=>l.id===c.layer&&l.id.startsWith("fx_")&&["rectangle","ellipse"].includes(l.type));
      if(!l||!Array.isArray(l.size)||!/^#[0-9a-f]{6}$/i.test(l.color))continue;
      if(typeof c.sizeMultiplier!=="number"||!Number.isFinite(c.sizeMultiplier)||!Array.isArray(c.deltaRgb)||c.deltaRgb.length!==3||c.deltaRgb.some((v:any)=>!Number.isFinite(v)))continue;
      l.size=l.size.map((v:number)=>Math.max(.5,v*clamp(c.sizeMultiplier,.76,1.18)));
      const rgb=[1,3,5].map((n,k)=>clamp(Math.round(parseInt(l.color.slice(n,n+2),16)+clamp(c.deltaRgb[k],-18,18)),0,255).toString(16).padStart(2,"0"));
      l.color="#"+rgb.join("");adjusted++;
    }
    if(!adjusted){attempts.push({round:i,status:"no-supported-corrections"});break;}
    candidate.history.push({tool:"oh-my-video",version:"0.2.0",note:"Bounded calibration from previous FilmCraft render, even samples only"});
    const mp=join(rdir,"manifest.json"),pd=join(rdir,"public");writeJson(mp,candidate);mkdirSync(pd);
    await run(findPython(),[join(bridge,"scripts/pipeline.py"),join(rdir,"render"),"--manifest",mp,"--public-dir",pd],{cwd:bridge,log:join(rdir,"render.log"),timeout:30*60_000});
    const video=filePath(join(rdir,"render","filmcraft-original.mp4")),q=await qa(video,join(rdir,"holdout.json"),"holdout");
    // Strict held-out improvement and non-regression in pixel error.
    const accepted=q.valid&&typeof q.iou==="number"&&q.iou>best.iou+.001&&q.mae<=best.mae+.002;
    attempts.push({round:i,adjusted,accepted,...q,video,manifest:mp});
    if(accepted){best={round:i,video,manifest:mp,...q};bestManifest=candidate;}
    else break;
    writeJson(join(dir,"progress.json"),{best,attempts});
  }
  const full=await qa(best.video,join(dir,"best-full-qa.json"),"all");
  const result={schema:"omv.refinement.v1",status:best.iou>=opts.threshold&&full.valid&&full.iou>=opts.threshold?"passed":"threshold-not-met",
    threshold:opts.threshold,initial:base,best,full,attempts,note:"Calibration fits even samples and selects on odd held-out sample times from the same clip; not a cross-video generalization test. Original draft untouched."};
  writeJson(join(dir,"refinement.json"),result);return result;
}

