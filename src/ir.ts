import { existsSync } from "node:fs";
import { join } from "node:path";
import { clamp, finite, json, pathInside } from "./common";

export interface Shot {
  id:string; index:number; start:number; end:number; duration:number; transition:string;
  label:string; confidence:number|null; evidence:string[]; measured:Record<string,any>;
  graphics:Record<string,any>; assets:Record<string,string>; reviewPriority:string|null;
  reviewWhy:string[]; reconstruction:Record<string,any>; timelineIndex:number;
}
export interface VideoIR {
  schema:"omv.video-ir.v1"; source:{filename:string;duration:number;fps:number;width:number;height:number;sha256_head?:string;has_audio?:boolean};
  global:Record<string,any>; shots:Shot[]; text:any[]; pictureText:any[]; stickers:any[]; sfx:any[]; audio:Record<string,any>;
  coverage:Record<string,any>; warnings:string[];
}
export const pick=(row:any,keys:string[])=>Object.fromEntries(keys.filter(k=>row?.[k]!==undefined).map(k=>[k,row[k]]));
const list=(v:any)=>Array.isArray(v)?v:[];
const text=(v:any)=>typeof v==="string"?v:"";
export function normalize(b:any,style:any,tasks:any={},root?:string):VideoIR{
  if(!b||!Array.isArray(b.shots)||!b.source||!b.shots.length) throw new Error("Invalid rea-video breakdown");
  const s=b.source, duration=finite(s.duration,"duration"), fps=finite(s.fps,"fps"), width=finite(s.width,"width"),height=finite(s.height,"height");
  if(duration<=0||fps<=0||width<=0||height<=0)throw new Error("Invalid source dimensions/duration");
  const warnings:string[]=[];
  const lookup=new Map(list(tasks?.shots).map((r:any)=>[r.id,r]));
  const styleLookup=new Map(list(style?.shots).map((r:any)=>[r.index,r]));
  let last=0; const ids=new Set<string>();
  const shots:Shot[]=b.shots.map((row:any,i:number)=>{
    const id=text(row.id)||"shot_"+String(i+1).padStart(3,"0");
    if(!/^[a-zA-Z0-9_-]+$/.test(id)||ids.has(id))throw new Error("Invalid/duplicate shot id "+id);
    ids.add(id);
    const start=finite(row.start,"start"),end=finite(row.end,"end");
    if(start<0||end<=start||start<last-0.05||end>duration+Math.max(0.25,2/fps))throw new Error("Invalid timeline for "+id);
    if(Math.abs(start-last)>Math.max(0.08,2/fps))warnings.push("Timeline gap/overlap before "+id);
    last=end;
    const task:any=lookup.get(id)||{}, profile:any=styleLookup.get(row.index)||{};
    const assets:Record<string,string>={};
    for(const [key,value] of Object.entries({...row.assets,...task.images})){
      if(typeof value!=="string"||!root)continue;
      try{pathInside(root,value); assets[key]=value;}catch{/* missing/untrusted path omitted */}
    }
    const conf=row.base?.confidence??row.confidence;
    const features=pick(row.features,["camera","camera_traj","net_zoom_pct","zoom_per_s","pan_px_per_s","pan_dir_deg","rot_deg_per_s","rigid_inlier_ratio","rigid_residual","parallax_score","local_motion_ratio","flow_p90","pose_change","motion_regime","edge_density","flat_ratio","luma","contrast"]);
    return {id,index:Number.isInteger(row.index)?row.index:i+1,start,end,duration:end-start,transition:text(row.transition_in)||"unknown",
      label:text(row.base?.label||row.verdict)||"unknown",confidence:typeof conf==="number"&&Number.isFinite(conf)?clamp(conf,0,1):null,
      evidence:list(row.deterministic?.evidence||row.base?.evidence).filter((x:any)=>typeof x==="string").slice(0,16),
      measured:{features,transforms:list(row.transform_segments||profile.transform_segments),transition:row.transition||null,keyframes:list(row.keyframes),grade:profile.grade||{}},
      graphics:{events:list(row.motion?.events||profile.graphics?.events),static:list(row.motion?.static),palette:row.motion?.palette||profile.graphics?.palette||null,layers:list(row.layers)},
      assets,reviewPriority:task.priority||null,reviewWhy:list(task.why).filter((x:any)=>typeof x==="string"),
      reconstruction:pick(row.replication,["label","route","verify","note"]),timelineIndex:i};
  });
  if(Math.abs(last-duration)>Math.max(.25,2/fps))warnings.push("Last shot does not cover source duration");
  return {schema:"omv.video-ir.v1",source:{filename:text(s.filename),duration,fps,width,height,sha256_head:s.sha256_head,has_audio:s.has_audio},
    global:{...pick(b.summary,["verdict","production_mix","avg_shot_s","confidence","transitions","packaging"]),pacing:style?.pacing||{},captionStyle:style?.caption_style||{},videoContext:pick(b.video_context,["topic","genre","format","style","narrative"])},
    shots,text:list(style?.text),pictureText:list(style?.picture_text),stickers:list(style?.stickers),sfx:list(style?.sfx),audio:style?.audio||{},coverage:style?.coverage||{},warnings};
}
export function loadIR(root:string):VideoIR{
  const ir=json(join(root,"ir.json"));
  if(ir.schema!=="omv.video-ir.v1"||!Array.isArray(ir.shots))throw new Error("Invalid video IR");
  return ir;
}
export function getShot(ir:VideoIR,id:string){
  const s=ir.shots.find(s=>s.id===id);
  if(!s)throw new Error("Unknown shot: "+id);
  return s;
}
const overlaps=(c:any,s:Shot)=>typeof c.t0==="number"&&typeof c.t1==="number"&&c.t0<s.end&&c.t1>s.start;
export function context(ir:VideoIR, level:"global"|"timeline"|"shot"|"evidence", id?:string){
  const global={source:ir.source,global:ir.global,coverage:ir.coverage,warnings:ir.warnings,shotCount:ir.shots.length};
  if(level==="global")return global;
  if(level==="timeline")return {...global,shots:ir.shots.map(s=>pick(s,["id","start","end","transition","label","confidence"])),
    cueCount:ir.text.length,sfxCount:ir.sfx.length};
  const shot=getShot(ir,id||"");
  const selected={source:ir.source,global:pick(ir.global,["pacing","captionStyle"]),shot:pick(shot,["id","start","end","duration","transition","label","confidence","reviewWhy","reconstruction"]),
    neighbors:ir.shots.slice(Math.max(0,shot.timelineIndex-1),shot.timelineIndex+2).map(s=>pick(s,["id","start","end","transition"])),
    text:ir.text.filter(c=>overlaps(c,shot)).slice(0,40),stickers:ir.stickers.filter(c=>overlaps(c,shot)).slice(0,20),
    sfx:ir.sfx.filter(c=>c.t>=shot.start&&c.t<shot.end).slice(0,20)};
  if(level==="shot")return selected;
  return {...selected,evidence:shot.evidence,measured:shot.measured,graphics:shot.graphics,availableAssets:Object.keys(shot.assets)};
}
export function schedule(ir:VideoIR,done:Set<string>,limit:number){
  return ir.shots.filter(s=>!done.has(s.id)).map(s=>{
    const uncertain=1-(s.confidence??0.45);
    const complex=Math.min(1,(s.graphics.events.length+s.measured.transforms.length)/8);
    const motion=Math.min(1,Math.abs(s.measured.features.net_zoom_pct||0)/20+(s.measured.features.local_motion_ratio||0));
    const priority=2*uncertain+0.6*complex+0.5*motion+(s.reviewPriority==="high"?1:0)+(s.transition!=="cut"&&s.transition!=="start"?0.25:0)+Math.min(s.duration/10,.5);
    return {id:s.id,priority:Number(priority.toFixed(4)),route:(s.reviewPriority==="high"||uncertain>.3||complex>.4||motion>.5)?"vision":"primary"};
  }).sort((a,b)=>b.priority-a.priority||a.id.localeCompare(b.id)).slice(0,limit);
}

