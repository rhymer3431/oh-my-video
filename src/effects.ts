import { join, resolve } from "node:path";
import { ROOT, createDir, filePath, findPython, hashFile, json, run, writeJson } from "./common";
import { loadIR, getShot } from "./ir";
import { loadJob, verifySource, verifyAnalysis } from "./job";

export interface EffectSample {i:number;t:number;x:number;y:number;w:number;h:number;opacity:number}
export interface EffectTrack {id:string;kind:"rectangle"|"ellipse";color:string;samples:EffectSample[];coverage:number;median_size:number;median_speed:number;particle_candidate:boolean;color_residual_p90:number;opacity_basis:string}
export interface EffectShot {id:string;start:number;end:number;error?:string;sampling:any;regions:any[];motion_groups?:any[];global_motion:any;primitive_status:string;background:string|null;flat_background_support:number;foreground_pixel_coverage:number|null;tracks:EffectTrack[];particle_field:any;luma_events:any[];warnings:string[]}
export interface EffectAnalysis {schema:"omv.effects.v1";source_hash:string;ir_hash:string;config:any;shots:EffectShot[]}
export async function analyzeEffects(root:string,out:string,opts:{shot?:string;rate?:number;maxSamples?:number;maxRegions?:number;signal?:AbortSignal}={}){
  const j=loadJob(root),ir=loadIR(root);
  if(opts.shot)getShot(ir,opts.shot);
  await verifySource(j);await verifyAnalysis(j);
  const dir=createDir(out),path=join(dir,"effects.json"),irPath=join(root,"ir.json");
  const irHash=await hashFile(irPath);
  await run(findPython(),[join(ROOT,"scripts/effects.py"),j.source,irPath,path,"--source-hash",j.sourceHash,"--ir-hash",irHash,
    "--rate",String(opts.rate??24),"--max-samples",String(opts.maxSamples??120),"--max-regions",String(opts.maxRegions??5),...(opts.shot?["--shot",opts.shot]:[])],
    {log:join(dir,"analysis.log"),timeout:20*60_000,signal:opts.signal});
  const data=await loadEffects(root,path);
  const summary={path,shots:data.shots.length,analyzed:data.shots.filter(s=>!s.error).length,failed:data.shots.filter(s=>s.error).map(s=>({id:s.id,error:s.error})),
    regions:data.shots.reduce((n,s)=>n+(s.regions?.length||0),0),coherentRegions:data.shots.reduce((n,s)=>n+(s.regions||[]).filter(r=>r.status==="coherent-motion-candidate").length,0),
    motionGroups:data.shots.reduce((n,s)=>n+(s.motion_groups?.length||0),0),tracks:data.shots.reduce((n,s)=>n+(s.tracks?.length||0),0),particleFields:data.shots.filter(s=>s.particle_field).length};
  writeJson(join(dir,"summary.json"),summary);
  return {data,summary};
}
const finite=(v:any)=>typeof v==="number"&&Number.isFinite(v);
const normalized=(v:any)=>finite(v)&&v>=0&&v<=1;
export async function loadEffects(root:string,input:string):Promise<EffectAnalysis>{
  const data=json(filePath(input)),j=loadJob(root),ir=loadIR(root);
  if(data?.schema!=="omv.effects.v1"||data.source_hash!==j.sourceHash||data.ir_hash!==await hashFile(join(root,"ir.json"))||!Array.isArray(data.shots))throw new Error("Effects analysis does not match current job/source/IR");
  const ids=new Set<string>();
  for(const s of data.shots){
    const orig=getShot(ir,s.id);
    if(ids.has(s.id)||s.start!==orig.start||s.end!==orig.end)throw new Error("Invalid effect shot identity");
    ids.add(s.id);if(s.error)continue;
    if(!Array.isArray(s.tracks)||s.tracks.length>1024||!Array.isArray(s.regions)||s.regions.length>8||!s.sampling||!Array.isArray(s.sampling.frame_indices))throw new Error("Invalid effects structure");
    const ti=new Set<string>();
    for(const t of s.tracks){
      if(typeof t.id!=="string"||!/^[a-zA-Z0-9_-]+$/.test(t.id)||ti.has(t.id)||!["rectangle","ellipse"].includes(t.kind)||!/^#[0-9a-f]{6}$/i.test(t.color)||!Array.isArray(t.samples)||t.samples.length<3||t.samples.length>240)throw new Error("Invalid effect track");
      ti.add(t.id);let last=-Infinity;
      for(const p of t.samples){
        if(!finite(p.t)||p.t<=last||p.t<s.start-.002||p.t>=s.end+.002||![p.x,p.y,p.w,p.h,p.opacity].every(normalized)||p.w<=0||p.h<=0||
          p.x-p.w/2<-.003||p.x+p.w/2>1.003||p.y-p.h/2<-.003||p.y+p.h/2>1.003)throw new Error("Invalid effect sample");
        last=p.t;
      }
    }
  }
  return data;
}
export function compactEffects(s:EffectShot){
  return {id:s.id,global_motion:{status:s.global_motion?.status,net:s.global_motion?.net_affine},regions:s.regions.map(r=>({id:r.id,roi:r.roi,coverage:r.coverage,status:r.status,net:r.net_affine,curve:r.curve?.parameters})),
    motion_groups:(s.motion_groups||[]).map(r=>({id:r.id,members:r.members,roi:r.roi,coverage:r.coverage,status:r.status,net:r.net_affine,curve:r.curve?.parameters})),
    primitive_status:s.primitive_status,foreground_pixel_coverage:s.foreground_pixel_coverage,particle_field:s.particle_field,luma_events:s.luma_events.slice(0,20),
    tracks:s.tracks.slice(0,24).map(t=>({id:t.id,kind:t.kind,color:t.color,first:t.samples[0],last:t.samples.at(-1),samples:t.samples.length,median_speed:t.median_speed,particle_candidate:t.particle_candidate})),warnings:s.warnings};
}

