import { existsSync } from "node:fs";
import { join,resolve } from "node:path";
import { ROOT,createDir,filePath,json,run,writeJson } from "./common";
import { loadEffects } from "./effects";
import { simplifyKeys } from "./effect-compiler";

export function applyRegion(manifest:any,region:any,shot:any,layerId:string){
  if(region.status!=="coherent-motion-candidate"||region.coverage<.9||!Array.isArray(region.curve?.trajectory)||region.curve.trajectory.length<5)
    throw new Error("Region does not have a contiguous reliable transform trajectory");
  const l=manifest.layers.find((x:any)=>x.id===layerId);
  if(!l||!["rectangle","ellipse","text"].includes(l.type)||l.parentId!==null)throw new Error("Target must be an unparented native graphic/text layer");
  if(l.animations.length)throw new Error("Target already animated; choose a fresh layer to avoid destructive replacement");
  const {width:w,height:h,fps}=manifest.composition, {position,scale,rotation}=l.transform;
  const targetEnd=l.startFrame+l.durationFrames;
  const shotStart=Math.round(shot.start*fps),shotEnd=Math.round(shot.end*fps);
  if(l.startFrame!==shotStart||targetEnd!==shotEnd)throw new Error("Target layer must span the selected shot exactly");
  const rows=new Map<number,any>();
  for(const p of region.curve.trajectory){
    const f=Math.round(p.t*fps)-l.startFrame;
    if(![p.t,p.scale,p.dx_canvas,p.dy_canvas,p.rotation_deg].every(x=>typeof x==="number"&&Number.isFinite(x))||p.scale<=0||p.scale>10)throw new Error("Invalid region trajectory");
    if(f>=0&&f<l.durationFrames)rows.set(f,p);
  }
  if(rows.size<5)throw new Error("Insufficient mapped samples");
  // Transfer translation relative to the observed region center, scale and rotation
  // about the replacement graphic center. Does not recover source anchor/geometry.
  const series=[...rows].sort((a,b)=>a[0]-b[0]), first=series[0][1];
  const channels:[string,(p:any)=>number,number][]=[
    ["position.x",p=>position[0]+(p.dx_canvas-first.dx_canvas)*w,.6],
    ["position.y",p=>position[1]+(p.dy_canvas-first.dy_canvas)*h,.6],
    ["scale.x",p=>scale[0]*p.scale/first.scale,.002],
    ["scale.y",p=>scale[1]*p.scale/first.scale,.002],
    ["rotation",p=>rotation+p.rotation_deg-first.rotation_deg,.12]
  ];
  for(const [property,fn,tol] of channels){
    const keys=series.map(([frame,p])=>({frame,value:fn(p)}));
    if(keys.every(k=>Math.abs(k.value-keys[0].value)<=tol))continue;
    l.animations.push({property,interpolation:"linear",keyframes:simplifyKeys(keys,tol)});
  }
  manifest.history.push({tool:"oh-my-video",version:"0.2.0",note:"Explicit motion retarget: "+shot.id+"/"+region.id+" -> "+layerId+"; relative center motion, not original anchor"});
  return {layerId,channels:l.animations.length,keys:l.animations.reduce((n:number,a:any)=>n+a.keyframes.length,0),region:region.id,note:"Relative geometric motion transferred to user-selected native layer; replacement content/anchor not inferred."};
}

export async function retarget(root:string,opts:{effects:string;manifest:string;shot:string;region:string;layer:string;out:string;bridge?:string}){
  const fx=await loadEffects(root,opts.effects),shot=fx.shots.find(s=>s.id===opts.shot);
  if(!shot||shot.error)throw new Error("Shot analysis unavailable");
  const region=[...shot.regions,...(shot.motion_groups||[])].find(r=>r.id===opts.region);
  if(!region)throw new Error("Unknown region/group");
  const manifest=json(filePath(opts.manifest)),report=applyRegion(manifest,region,shot,opts.layer);
  const dir=createDir(opts.out),path=join(dir,"manifest.json");writeJson(path,manifest);
  const bridge=resolve(opts.bridge||process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge"));
  const runner=join(bridge,"node_modules/.bin/tsx");
  if(!existsSync(runner))throw new Error("Native bridge validator missing");
  await run(runner,["-e","import {assertManifest} from './src/validate.ts'; import {readFileSync} from 'node:fs'; assertManifest(JSON.parse(readFileSync(process.argv[1],'utf8')))",path],{cwd:bridge,log:join(dir,"bridge-validate.log"),timeout:60000});
  const result={...report,manifest:path,bridgeValidated:true};writeJson(join(dir,"retarget-report.json"),result);return result;
}

