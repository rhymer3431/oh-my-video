import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, clamp, createDir, findPython, json, now, run, writeJson } from "./common";
import { loadIR, type VideoIR } from "./ir";
import { loadEffects } from "./effects";
import { enrichManifest } from "./effect-compiler";

const color=(v:any,fallback:string)=>typeof v==="string"&&/^#[0-9a-f]{6}$/i.test(v)?v:fallback;
const numeric=(v:any,defaultValue:number)=>typeof v==="number"&&Number.isFinite(v)?v:defaultValue;
function transform(x:number,y:number,opacity=1){return {position:[x,y],scale:[1,1],rotation:0,opacity,anchor:[0,0]};}

export function buildManifest(ir:VideoIR,options:{fps?:number;font?:string}={}){
  // Bridge currently accepts integer FPS. Use time-based conversion, not source-frame copying.
  const fps=options.fps||Math.round(ir.source.fps), w=Math.round(ir.source.width),h=Math.round(ir.source.height);
  if(!Number.isInteger(fps)||fps<1||fps>120||w<1||w>8192||h<1||h>8192)throw new Error("Unsupported bridge dimensions/FPS");
  const total=Math.max(1,Math.round(ir.source.duration*fps));
  const warnings:string[]=["Source footage, generated imagery, audio, particle systems, arbitrary transitions, outlines and exact font matching are not reconstructed. Background rectangles are placeholders."];
  if(fps!==ir.source.fps)warnings.push("Bridge uses integer FPS; all timestamps rounded to nearest frame (source FPS "+ir.source.fps+").");
  const scenes:any[]=[], layers:any[]=[], skipped:any[]=[], trackEnds=new Map<number,number>();
  const frame=(t:number)=>clamp(Math.round(t*fps),0,total);
  let cursor=0;
  for(let i=0;i<ir.shots.length;i++){
    const s=ir.shots[i];
    const end=i===ir.shots.length-1?total:frame(ir.shots[i+1].start);
    if(end<=cursor){skipped.push({id:s.id,reason:"Sub-frame shot collapsed in bridge FPS"});continue;}
    const dur=end-cursor;
    scenes.push({id:s.id,startFrame:cursor,durationFrames:dur});
    layers.push({id:"bg_"+s.id,type:"rectangle",sceneId:s.id,startFrame:cursor,durationFrames:dur,z:0,parentId:null,
      transform:transform(w/2,h/2),animations:[],size:[w,h],color:color(s.graphics.palette?.background,"#121212")});
    cursor=end;
  }
  if(!scenes.length)throw new Error("No valid scene");
  for(const [i,cue] of [...ir.text].sort((a,b)=>a.t0-b.t0).entries()){
    const id=String(cue.id||"cue_"+i);
    const bbox=cue.bbox, start=frame(numeric(cue.t0,-1)),end=frame(numeric(cue.t1,-1));
    if(!Array.isArray(bbox)||bbox.length!==4||bbox.some(v=>typeof v!=="number"||!Number.isFinite(v))||bbox[2]<=0||bbox[3]<=0||end<=start||typeof cue.text!=="string"||!cue.text.trim()){
      skipped.push({id,reason:"Missing usable OCR text/bbox/timing"});continue;
    }
    const z=Array.from({length:63},(_,i)=>i+1).find(z=>(trackEnds.get(z)||0)<=start);
    if(z===undefined){skipped.push({id,reason:"Bridge 64-track limit"});continue;}
    trackEnds.set(z,end);
    const fontSize=clamp(numeric(cue.line_h,bbox[3]/Math.max(1,numeric(cue.n_lines,1)))*h*.86,1,2000);
    const x=clamp((bbox[0]+bbox[2]/2)*w,0,w),y=clamp((bbox[1]+bbox[3]*.78)*h,0,h);
    const layer:any={id:"text_"+i,type:"text",startFrame:start,durationFrames:end-start,z,parentId:null,
      transform:transform(x,y),animations:[],text:cue.text,font:options.font||"Apple SD Gothic Neo",fontStyle:numeric(cue.style?.weight,0)>.2?"Bold":"Regular",
      fontSize,align:"center",color:color(cue.style?.fill,"#FFFFFF")};
    // Only represent measured fade duration when a usable numeric duration is available.
    const fade=(anim:any)=>{const d=anim?.duration??anim?.dur;return typeof d==="number"&&Number.isFinite(d)&&d>0?Math.round(d*fps):0;};
    const inFrames=cue.anim_in?.kind==="fade_in"||cue.anim_in?.kind==="fade"?fade(cue.anim_in):0;
    const outFrames=cue.anim_out?.kind==="fade_out"||cue.anim_out?.kind==="fade"?fade(cue.anim_out):0;
    const last=end-start-1;
    if(last>=1&&inFrames+outFrames<last&&(inFrames>0||outFrames>0)){
      const keys=new Map<number,number>([[0,inFrames>0?0:1],[last,outFrames>0?0:1]]);
      if(inFrames>0)keys.set(inFrames,1);
      if(outFrames>0)keys.set(last-outFrames,1);
      layer.animations.push({property:"opacity",interpolation:"linear",keyframes:[...keys].sort((a,b)=>a[0]-b[0]).map(([frame,value])=>({frame,value}))});
    }
    layers.push(layer);
  }
  const manifest={schemaVersion:1,composition:{id:"OMV-Editable-Draft",width:w,height:h,fps,durationFrames:total},
    coordinateSystem:"canvas-pixels-top-left; text-baseline; shapes-center",scenes,layers,
    history:[{tool:"oh-my-video",version:"0.1.0",note:"Approximate editable overlay draft; not original source project"}]};
  const report={schema:"omv.reconstruction.v1",type:"editable-overlay-draft",source:ir.source.filename,
    scenes:scenes.length,editableText:layers.filter(l=>l.type==="text").length,placeholderBackgrounds:scenes.length,
    omittedPictureText:ir.pictureText.length,omittedStickers:ir.stickers.length,omittedSfx:ir.sfx.length,skipped,warnings,
    unsupportedShots:ir.shots.map(s=>({id:s.id,base:s.label,transition:s.transition,requiresBaseAsset:true,observedEffects:s.graphics.events.length}))};
  return {manifest,report};
}

export async function draft(root:string,out:string,opts:{bridge?:string;font?:string;fps?:number;render?:boolean;effects?:string;minCoverage?:number}={}){
  const ir=loadIR(root),fx=opts.effects?await loadEffects(root,opts.effects):undefined;
  const dir=createDir(out),built=buildManifest(ir,opts);
  const {manifest,report}=fx?enrichManifest(built.manifest,built.report,ir,fx,opts):built;
  const manifestPath=join(dir,"manifest.json");
  writeJson(manifestPath,manifest);writeJson(join(dir,"reconstruction-report.json"),report);
  const publicDir=join(dir,"public");mkdirSync(publicDir);
  const bridge=resolve(opts.bridge||process.env.OMV_BRIDGE||join(ROOT,"../remotion-filmcraft-bridge"));
  const validate=join(bridge,"src/validate.ts"),runner=join(bridge,"node_modules/.bin/tsx");
  if(!existsSync(validate)||!existsSync(runner)){
    if(opts.render)throw new Error("Bridge not installed: "+bridge);
    return {...report,manifest:manifestPath,bridgeValidated:false,bridgeWarning:"Bridge not installed; manifest not validated externally"};
  }
  // Use the existing bridge's actual schema and semantic validator, in its own runtime.
  await run(runner,["-e","import {assertManifest} from './src/validate.ts'; import {readFileSync} from 'node:fs'; assertManifest(JSON.parse(readFileSync(process.argv[1],'utf8'))); console.log('valid manifest')",manifestPath],{cwd:bridge,log:join(dir,"bridge-validate.log"),timeout:60000});
  writeJson(join(dir,"bridge-status.json"),{validated:true,at:now(),rendered:false});
  if(opts.render){
    await run(findPython(),[join(bridge,"scripts/pipeline.py"),join(dir,"render"),"--manifest",manifestPath,"--public-dir",publicDir],
      {cwd:bridge,log:join(dir,"bridge-render.log"),timeout:30*60_000});
    writeJson(join(dir,"bridge-status.json"),{validated:true,at:now(),rendered:true,filmcraft:join(dir,"render","autonomy.fcproj")});
  }
  return {...report,manifest:manifestPath,bridgeValidated:true,rendered:!!opts.render};
}

