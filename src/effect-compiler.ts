import type { VideoIR } from "./ir";
import type { EffectAnalysis, EffectTrack } from "./effects";

type Key={frame:number;value:number};
type TrackKey={frame:number;x:number;y:number;w:number;h:number;opacity:number};
export function simplifyKeys(values:Key[],tolerance:number):Key[]{
  if(values.length<=2)return values;
  const keep=new Set([0,values.length-1]),stack=[[0,values.length-1]];
  while(stack.length){
    const [a,b]=stack.pop()!;if(b-a<2)continue;
    let max=0,idx=-1;
    for(let i=a+1;i<b;i++){
      const p=values[i],x=values[a],y=values[b],f=(p.frame-x.frame)/(y.frame-x.frame);
      const err=Math.abs(p.value-(x.value+(y.value-x.value)*f));
      if(err>max){max=err;idx=i;}
    }
    if(idx>=0&&max>tolerance){keep.add(idx);stack.push([a,idx],[idx,b]);}
  }
  return [...keep].sort((a,b)=>a-b).map(i=>values[i]);
}
const validNumber=(v:any)=>typeof v==="number"&&Number.isFinite(v);
const safeColor=(s:any)=>typeof s==="string"&&/^#[a-f0-9]{6}$/i.test(s);
const bounded=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));

export function compileTrack(t:EffectTrack,scene:any,composition:any,z:number,tag:string){
  const {width:w,height:h,fps}=composition;
  const lo=scene.startFrame,hi=lo+scene.durationFrames;
  const byFrame=new Map<number,TrackKey>();
  for(const p of t.samples){
    const frame=Math.round(p.t*fps);
    if(frame<lo||frame>=hi)continue;
    byFrame.set(frame,{frame,x:p.x*w,y:p.y*h,w:p.w*w,h:p.h*h,opacity:p.opacity});
  }
  const rows=[...byFrame.values()].sort((a,b)=>a.frame-b.frame);
  if(rows.length<3)return null;
  const first=rows[0],last=rows.at(-1)!;
  // Do not extend outside observed sample interval, apart from the last frame itself.
  const start=first.frame,duration=last.frame-start+1;
  if(duration<3||first.w<=0||first.h<=0)return null;
  const animations:any[]=[];
  let rawKeys=0,keptKeys=0;
  function channel(property:string,get:(k:TrackKey)=>number,tol:number){
    const keys=rows.map(p=>({frame:p.frame-start,value:get(p)}));
    rawKeys+=keys.length;
    if(keys.every(k=>Math.abs(k.value-keys[0].value)<=tol))return;
    const simple=simplifyKeys(keys,tol);keptKeys+=simple.length;
    animations.push({property,interpolation:"linear",keyframes:simple});
  }
  channel("position.x",p=>p.x,.6);channel("position.y",p=>p.y,.6);
  channel("scale.x",p=>p.w/first.w,Math.min(.012,.6/first.w));
  channel("scale.y",p=>p.h/first.h,Math.min(.012,.6/first.h));
  channel("opacity",p=>p.opacity,.025);
  return {layer:{id:"fx_"+tag+"_"+t.id,type:t.kind,sceneId:scene.id,startFrame:start,durationFrames:duration,z,parentId:null,
    transform:{position:[first.x,first.y],scale:[1,1],rotation:0,opacity:first.opacity,anchor:[0,0]},animations,size:[first.w,first.h],color:t.color},
    rawKeys,keptKeys};
}
function conflicts(layer:any,other:any){
  return layer.startFrame<other.startFrame+other.durationFrames&&other.startFrame<layer.startFrame+layer.durationFrames;
}
function overlapsText(t:EffectTrack,ir:VideoIR){
  // Avoid reconstructing tiny glyph components underneath known OCR overlays.
  let hits=0;
  for(const p of t.samples){
    if(ir.text.some(c=>Array.isArray(c.bbox)&&c.bbox.length===4&&p.t>=c.t0&&p.t<c.t1&&
      p.x>=c.bbox[0]&&p.x<=c.bbox[0]+c.bbox[2]&&p.y>=c.bbox[1]&&p.y<=c.bbox[1]+c.bbox[3]&&
      p.w<=c.bbox[2]*1.05&&p.h<=c.bbox[3]*1.1))hits++;
  }
  return hits/t.samples.length>=.6;
}
export function enrichManifest(manifest:any,report:any,ir:VideoIR,fx:EffectAnalysis,options:{minCoverage?:number}={}){
  const minCoverage=options.minCoverage??.70, layers=manifest.layers as any[];
  const base=layers.filter(l=>l.id.startsWith("bg_")),text=layers.filter(l=>!l.id.startsWith("bg_"));
  const native:any[]=[],skipped:any[]=[],perShot:any[]=[];
  let rawKeys=0,keptKeys=0,particles=0;
  for(const scene of manifest.scenes){
    const f=fx.shots.find(s=>s.id===scene.id);
    if(!f||f.error||f.primitive_status!=="primitive-candidates"||!safeColor(f.background)||
      !validNumber(f.foreground_pixel_coverage)||f.foreground_pixel_coverage!<minCoverage||f.flat_background_support<.55){
      perShot.push({id:scene.id,status:"unsupported-or-incomplete",coverage:f?.foreground_pixel_coverage??null,reason:f?.error||"Flat primitive coverage gate not met"});
      continue;
    }
    const bg=base.find(l=>l.sceneId===scene.id);if(bg)bg.color=f.background;
    let count=0;const shotLayers:any[]=[];
    for(const t of [...f.tracks].sort((a,b)=>Number(a.particle_candidate)-Number(b.particle_candidate)||b.samples.length-a.samples.length||a.id.localeCompare(b.id))){
      if(overlapsText(t,ir)){skipped.push({id:t.id,shot:scene.id,reason:"Overlaps OCR text; avoid duplicate graphics"});continue;}
      const r=compileTrack(t,scene,manifest.composition,1,scene.id);
      if(!r){skipped.push({id:t.id,shot:scene.id,reason:"Insufficient mapped samples"});continue;}
      const available=Array.from({length:55},(_,i)=>i+1).find(z=>!shotLayers.some(l=>l.z===z&&conflicts(l,r.layer)));
      if(available===undefined){skipped.push({id:t.id,shot:scene.id,reason:"Native layer/track budget"});continue;}
      r.layer.z=available;shotLayers.push(r.layer);native.push(r.layer);rawKeys+=r.rawKeys;keptKeys+=r.keptKeys;count++;
      if(t.particle_candidate)particles++;
    }
    perShot.push({id:scene.id,status:count?"native-primitive-approximation":"no-exportable-primitives",coverage:f.foreground_pixel_coverage,exported:count,observedTracks:f.tracks.length,particleField:f.particle_field});
  }
  // Allocate text above overlapping primitive tracks, preserve original relative order.
  const placed:any[]=[];
  for(const l of text.sort((a,b)=>a.z-b.z||a.startFrame-b.startFrame)){
    const floor=Math.max(0,...native.filter(x=>conflicts(x,l)).map(x=>x.z));
    const z=Array.from({length:63-floor},(_,i)=>floor+1+i).find(z=>!placed.some(x=>x.z===z&&conflicts(x,l)));
    if(z===undefined){skipped.push({id:l.id,reason:"Not enough tracks above primitives"});continue;}
    l.z=z;placed.push(l);
  }
  manifest.layers=[...base,...native,...placed];
  manifest.history.push({tool:"oh-my-video",version:"0.2.0",note:"Native primitives from measured geometry/relative opacity; unknown footage and effects not recovered"});
  report.type="editable-effects-draft";report.editableText=placed.filter(l=>l.type==="text").length;
  report.placeholderBackgrounds=perShot.filter(s=>s.status==="unsupported-or-incomplete").length;
  report.warnings[0]="Source footage, generated imagery, audio, arbitrary transitions, text outlines and original particle emitters are not reconstructed. Unsupported backgrounds remain placeholders.";
  report.effects={sourceHash:fx.source_hash,irHash:fx.ir_hash,nativePrimitiveLayers:native.length,particleTrackLayers:particles,rawSampleKeys:rawKeys,retainedKeys:keptKeys,
    minimumForegroundCoverage:minCoverage,shots:perShot,skipped,
    note:"Coverage is segmented foreground-pixel attribution, not visual fidelity. Particle layers approximate observed points, not a recovered emitter. Z-order and absolute opacity are not identifiable."};
  report.warnings.push("Native primitives are recreated only on stable flat backgrounds above the coverage gate; complex moving regions are measured but require supplied replacement assets.");
  return {manifest,report};
}

